import { render } from "preact";

import { App } from "./components/App.tsx";
import { followBuild, type ServerBuild } from "./rebuildSync.ts";
import { reconcileFiles, trackedPaths } from "./fileSync.ts";
import { followScope, type ScopeFile } from "./scopeSync.ts";
import { followStops, loadStopSides } from "./stopSync.ts";
import { followHolds } from "./heldSync.ts";
import { followUnpushed } from "./pushState.ts";
import { followRebuildProgress } from "./rebuildProgress.ts";
import { type CheckoutNow, followCheckout } from "./checkoutSync.ts";
import { type HeldEdits, type PushState, type RebuildProgress, type ReviewStop } from "./ReviewPayload.ts";
import { imageStatsStore, startImageStatsSweep } from "./imageDiff/imageStats.ts";
import { liveEditors } from "./liveEditors.ts";
import { followPageTheme } from "./monacoLoader.ts";
import { fetchNotes, loadNotes, messagesOf, type Note, noteAt, type Notes, notesStore } from "./notes.ts";
import { githubStore, loadGithub } from "./github.ts";
import { actionsStore, loadActions, takeActions } from "./actionsStore.ts";
import { loadingStore, setLoading, switchingStore } from "./loading.ts";
import { type ActionOutputs } from "./actionTypes.ts";
import { type GithubReview } from "./githubTypes.ts";
import {
  activeReview,
  activeReviewIsEditable,
  askedReviewKey,
  loadReview,
  meta,
  reviewId,
  selectCommit,
  selectReview,
  server,
  shell,
} from "./payload.ts";
import { setCommitSwitcher, setReviewSwitcher } from "./reviewSwitch.ts";
import { toast } from "./stores.ts";
// applies the remembered theme as a side effect of import, ahead of the
// first render
import "./theme.ts";
import {
  adoptTicks,
  checkTickedFiles,
  currentTicks,
  fetchTicks,
  getLastFromServer,
  loadTicks,
  setCurrentTicks,
  setLastFromServer,
  takeEntries,
  type TickEntry,
  ticksAreInFlight,
  ticksSignature,
} from "./ticks.ts";
import "./page.css";

/* ---- the page follows the working tree ------------------------------------
   an agent acting on a note shows up here within a couple of seconds, in the
   diff and in the note's own thread */

type ServerState = {
  notes: Notes;
  ticked: TickEntry[];
  /** the PR's comments, when this review has a PR and prComments.ts has read it */
  github?: GithubReview | null;
  /** what the PR's CI said, where the repo's .guidedReview/config.json asks */
  actions?: ActionOutputs | null;
  /** path -> the sha its content currently hashes to on disk */
  files: Record<string, string>;
  /** what the page the server now serves was built at */
  build?: ServerBuild;
  /** the files the review's scope covers now - null where it isn't followed */
  scope?: ScopeFile[] | null;
  /** the commit bar's stops now - null where the review has none */
  stops?: ReviewStop[] | null;
  /** every PR's held edits, and the PRs left on an older head of the one below */
  holds?: HeldEdits[] | null;
  stale?: string[] | null;
  /** which branch is checked out now - null while git is mid-rebase */
  checkout?: CheckoutNow | null;
  /** the reviews the page carries now, as the server reads them */
  stack?: string | null;
  /** the branches of its PRs with commits not pushed yet */
  unpushed?: string[] | null;
  /** each of its PRs' branches against the remote's copy */
  pushes?: Record<string, PushState> | null;
  /** a rebuild under way, and how far it has got */
  rebuild?: RebuildProgress | null;
};

const agentSaid = (state: ServerState) =>
  Object.entries(state.notes).flatMap(([path, forPath]) =>
    forPath.flatMap((note: Note) => {
      const was = messagesOf(noteAt(path, note.line)).length;
      return messagesOf(note)
        .slice(was)
        .filter((message) => message.from === "agent")
        .map((message) => ({ path, line: note.line, message }));
    }),
  );

let missedPolls = 0;

/** the ticked files have been checked against the diffs they were ticked of */
let ticksChecked = false;

const reviewQuery = (): string => `?review=${encodeURIComponent(reviewId)}`;

const pollState = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  // file-content sync only applies to the review the served checkout can edit
  const paths = activeReviewIsEditable() ? trackedPaths() : [];
  const polledFor = reviewId;
  // what the page has of the PR's comments and CI outputs already: they
  // come back only when they are something else - they are big, and seldom
  // change
  const loading = loadingStore.get();
  const response = await fetch(`/state${reviewQuery()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({
      paths,
      ...(loading.github ? {} : { githubAt: githubStore.get()?.fetchedAt ?? null }),
      ...(loading.actions ? {} : { actionsAt: actionsStore.get()?.fetchedAt ?? null }),
    }),
  }).catch(() => undefined);

  if (response?.ok !== true) {
    missedPolls += 1;
    // the server can be restarted under an open tab; say so rather than going
    // quietly inert, which looks exactly like "nothing is happening"
    if (missedPolls === 3) {
      toast("lost the review server — saves and notes won't land. Reload this page", "warn");
    }
    return;
  }
  if (missedPolls >= 3) {
    toast("back in touch with the review server", "done");
  }
  missedPolls = 0;

  const state = (await response.json()) as ServerState;
  // the reader switched review while this was asked: its ticks and notes
  // are the other review's, and taken here they would be saved as this one's
  if (reviewId !== polledFor) {
    return;
  }

  // a tick made in another tab on this review; while this one has a write in
  // flight the file is the stale side, so leave it alone
  const incoming = ticksSignature(state.ticked ?? []);
  if (incoming !== getLastFromServer() && !ticksAreInFlight()) {
    setLastFromServer(incoming);
    adoptTicks.set(takeEntries(state.ticked ?? []));
  }

  if (JSON.stringify(state.notes) !== JSON.stringify(notesStore.get())) {
    for (const { path, line, message } of agentSaid(state)) {
      toast(`${message.asking === true ? "asked" : "agent"} on ${path}:${line} — ${message.text}`);
    }
    notesStore.set(state.notes);
    for (const editor of liveEditors.values()) {
      editor.refreshNotes();
    }
  }

  if ("github" in state && JSON.stringify(state.github ?? null) !== JSON.stringify(githubStore.get() ?? null)) {
    githubStore.set(state.github ?? undefined);
  }
  if ("actions" in state) {
    takeActions(state.actions);
  }
  // either, come with the poll, is in: nothing more to wait for
  if ("github" in state) {
    setLoading("github", false);
  }
  if ("actions" in state) {
    setLoading("actions", false);
  }

  await reconcileFiles(state.files);
  followRebuildProgress(state.rebuild);
  await followBuild(state.build);
  await followScope(state.scope);
  await followStops(state.stops);
  await followHolds(state.holds, state.stale);
  followCheckout(state.checkout, state.stack);
  followUnpushed(state.unpushed, state.pushes);
  // with the rows now as the disk has them, every ticked file is checked
  // against what it was ticked of - it may have changed while no page was
  // open on it. Not before: the build's copy of a file with uncommitted
  // work is no change at all
  if (!ticksChecked) {
    ticksChecked = true;
    checkTickedFiles();
  }
};


const mountApp = (root: HTMLElement, initialTicks: Set<string>): void => {
  document.title = meta.title;
  // keyed by review: switching remounts the whole tree, so every component
  // re-reads payload.ts's live bindings
  render(<App key={reviewId} initialTicks={initialTicks} />, root);
};

const main = async (): Promise<void> => {
  followPageTheme();

  const root = document.getElementById("app");
  if (root === null) {
    throw new Error("the page has no #app to render into");
  }

  /**
   * shows a review: as soon as its rows can be drawn - its payload, held or
   * fetched, and its ticks and notes, all on this machine - while its forge
   * comments and CI outputs, which needn't be there at all, fill in as they
   * come. A switch made while another is loading wins
   */
  let showing = 0;
  const show = async (key: string): Promise<boolean> => {
    const attempt = ++showing;
    switchingStore.set(key);
    // its payload, ticks and notes all in before the page switches: the
    // review in view meanwhile is still the last one, whole, and anything
    // done in it is that one's
    const target = shell.reviews.find((review) => review.key === key)?.reviewId;
    const [loaded, fetchedTicks, notes] = await Promise.all([
      loadReview(key),
      server === undefined || target === undefined ? undefined : fetchTicks(target),
      server === undefined || target === undefined ? undefined : fetchNotes(target),
    ]);
    if (attempt !== showing) {
      return false;
    }
    if (!loaded) {
      switchingStore.set(undefined);
      toast(`couldn't load that review from the server - is it still running?`, "warn");
      return false;
    }
    selectReview(key);
    ticksChecked = false;
    imageStatsStore.set({});
    if (notes !== undefined) {
      notesStore.set(notes);
    }
    // the last review's, until this one's come
    githubStore.set(undefined);
    actionsStore.set(undefined);
    void loadGithub();
    void loadActions();
    const ticks = await loadTicks(fetchedTicks);
    setCurrentTicks(ticks);
    setLastFromServer(ticksSignature(ticks));
    mountApp(root, ticks);
    switchingStore.set(undefined);
    // the stack bar, remounted with it, asks for the stack's summary
    startImageStatsSweep();
    return true;
  };

  const switchTo = async (key: string): Promise<boolean> => {
    const dirty = [...liveEditors.values()].some((editor) => editor.isDirty());
    if (
      dirty &&
      !window.confirm("This review has unsaved edits, lost on switching. Switch anyway?")
    ) {
      return false;
    }
    return show(key);
  };
  setReviewSwitcher(switchTo);

  // a commit switch changes which files are in view, not which review they
  // belong to: the notes and ticks are the same store, so only the app remounts
  setCommitSwitcher((sha) => {
    // a stop of a served review's bar has its files fetched first, the first
    // time it is read - its rows can't draw a diff without them
    void (sha === undefined ? Promise.resolve() : loadStopSides(sha)).then(() => {
      selectCommit(sha);
      mountApp(root, currentTicks());
    });
  });

  void loadGithub();
  void loadActions();
  const [initialTicks] = await Promise.all([loadTicks(), loadNotes()]);
  setCurrentTicks(initialTicks);
  setLastFromServer(ticksSignature(initialTicks));
  mountApp(root, initialTicks);

  // the %-of-pixels summaries fill in behind the first paint
  startImageStatsSweep();

  // the url asked for a review the page didn't hold (served, it holds the
  // one the server chose to open on): that one, now
  if (askedReviewKey !== activeReview.key) {
    void show(askedReviewKey);
  }

  if (server !== undefined) {
    // straight away as well: until the first poll the rows hold the build's
    // snapshot of each file, not the disk the reader is looking at
    void pollState();
    setInterval(pollState, 2_000);
  }
};

main().catch((error: unknown) => {
  console.error("failed to start guided review", error);
});
