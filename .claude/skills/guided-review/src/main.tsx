import { render } from "preact";

// before anything sends a request: a token a server restart made stale is
// swapped for the new one, and the request sent again
import "./tokenRefresh.ts";

import { App } from "./components/App.tsx";
import { followBuild, type ServerBuild } from "./rebuildSync.ts";
import { reconcileFiles, trackedPaths } from "./fileSync.ts";
import { followScope, type ScopeFile } from "./scopeSync.ts";
import { followStops, loadStopSides } from "./stopSync.ts";
import { followHolds } from "./heldSync.ts";
import { followUnpushed } from "./pushState.ts";
import { followRebuildProgress } from "./rebuildProgress.ts";
import { type CheckoutNow, followCheckout } from "./checkoutSync.ts";
import { act, reviewArrived, startLive, watchReviews } from "./live.ts";
import { readerBusy } from "./readerBusy.ts";
import "./selfUpdate.ts";
import { type HeldEdits, type PushState, type RebuildProgress, type ReviewStop, type ShellReview } from "./ReviewPayload.ts";
import { imageStatsStore, startImageStatsSweep } from "./imageDiff/imageStats.ts";
import { liveEditors } from "./liveEditors.ts";
import { followPageTheme } from "./monacoLoader.ts";
import { onNotesFromElsewhere } from "./notes.ts";
import { switchingStore } from "./loading.ts";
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
import { followTicks } from "./ticks.ts";
import "./page.css";

/* ---- the page follows the working tree ------------------------------------
   an agent acting on a note shows up here at once, in the note's own thread
   (its notes, ticks, PR comments and CI outputs come over the socket -
   live.ts), and in the diff within a couple of seconds */

/** the review's own state the page draws its rows with: in before it does */
const rowsNeed = ["ticks", "marks", "notes"] as const;

// a thread an agent answered draws again in an open editor
onNotesFromElsewhere(() => {
  for (const editor of liveEditors.values()) {
    editor.refreshNotes();
  }
});

type ServerState = {
  /** which page code the server serves now */
  client?: string;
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

let missedPolls = 0;

const reviewQuery = (): string => `?review=${encodeURIComponent(reviewId)}`;

const pollState = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  // file-content sync only applies to the review the served checkout can edit
  const paths = activeReviewIsEditable() ? trackedPaths() : [];
  const polledFor = reviewId;
  const response = await fetch(`/state${reviewQuery()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({ paths }),
  }).catch(() => undefined);

  if (response?.ok !== true) {
    missedPolls += 1;
    // the server can be restarted under an open tab; say so rather than going
    // quietly inert, which looks exactly like "nothing is happening"
    if (missedPolls === 3) {
      toast("The review server isn't answering. Edits and notes stay here and are saved as soon as it's back.", "warn");
    }
    return;
  }
  if (missedPolls >= 3) {
    // what couldn't be saved while it was away goes now - notes and ticks
    // go as the socket is back
    for (const editor of liveEditors.values()) {
      void editor.saveNow();
    }
  }
  missedPolls = 0;

  const state = (await response.json()) as ServerState;
  // the reader switched review while this was asked: its files are the
  // other review's
  if (reviewId !== polledFor) {
    return;
  }

  await reconcileFiles(state.files);
  followRebuildProgress(state.rebuild);
  // what moves the page waits while the reader is using it: the next poll
  // takes it in once they pause
  if (!readerBusy()) {
    await followBuild(state.build);
    await followScope(state.scope);
    await followStops(state.stops);
    await followHolds(state.holds, state.stale);
    followCheckout(state.checkout, state.stack);
  }
  followUnpushed(state.unpushed, state.pushes);
};

const mountApp = (root: HTMLElement): void => {
  document.title = meta.title;
  // keyed by review: switching remounts the whole tree, so every component
  // re-reads payload.ts's live bindings
  render(<App key={reviewId} />, root);
};

const timeout = (ms: number): Promise<false> => new Promise((resolve) => setTimeout(() => resolve(false), ms));

const main = async (): Promise<void> => {
  // the page's one connection: the server's state, and every change to it
  startLive();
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
    const [loaded] = await Promise.all([
      loadReview(key),
      // its ticks, which of them are half, and its notes, as the server
      // has them - watched alongside the review in view until it switches
      server === undefined || target === undefined ? undefined : reviewArrived(target, rowsNeed, 3_000),
    ]);
    if (attempt !== showing) {
      return false;
    }
    if (!loaded) {
      switchingStore.set(undefined);
      const review = shell.reviews.find((candidate) => candidate.key === key);
      // the server's stack, taken in now: a PR it no longer has loses its pill
      const shellNow = await fetch("/shell").then(async (response) => (response.ok ? ((await response.json()) as { reviews: ShellReview[] }) : undefined)).catch(() => undefined);
      const name = review === undefined ? key : /^\d+$/.test(review.label) ? `#${review.label}` : review.label;
      toast(
        shellNow === undefined ? `Couldn't open ${name}: the review server isn't answering.`
        : shellNow.reviews.some((candidate) => candidate.reviewId === review?.reviewId) ? `Couldn't open ${name}: the review server had no page for it just now. Try it again in a moment.`
        : `${name} isn't part of this stack any more, so there's nothing to open.`,
        "warn",
      );
      return false;
    }
    selectReview(key);
    // the socket sends this review's state now, and what the page draws
    // from it is this review's
    watchReviews([reviewId]);
    followTicks();
    imageStatsStore.set({});
    mountApp(root);
    switchingStore.set(undefined);
    // the stack bar, remounted with it, asks for the stack's summary
    startImageStatsSweep();
    return true;
  };

  const switchTo = async (key: string): Promise<boolean> => {
    // whatever is typed goes first, rather than a question about losing it
    const saved = await Promise.all([...liveEditors.values()].map((editor) => editor.saveNow()));
    if (saved.includes(false)) {
      // the one thing that holds a switch up: typing that would be lost
      toast("An edit here isn't saved yet (its file says why), so the page stays on this PR to keep it. Switch again once it's saved.", "warn");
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
      mountApp(root);
    });
  });

  followTicks();
  // the review's ticks, and which read files changed since they were read,
  // in before the first paint - judged by the server just now, against the
  // rows as they are now - and the first poll, with what moved since the
  // build: drawn without them, a chapter would show read and then, a moment
  // later, half read. Not waited on for long: a server slow to answer still
  // gets a page
  if (server !== undefined) {
    await Promise.all([
      Promise.race([pollState(), timeout(1_000)]),
      reviewArrived(reviewId, rowsNeed, 3_000).then((arrived) => (arrived ? Promise.race([act("judge", {}), timeout(3_000)]) : false)),
    ]);
  }
  mountApp(root);

  // the %-of-pixels summaries fill in behind the first paint
  startImageStatsSweep();

  // the url asked for a review the page didn't hold (served, it holds the
  // one the server chose to open on): that one, now
  if (askedReviewKey !== activeReview.key) {
    void show(askedReviewKey);
  }

  if (server !== undefined) {
    // each poll two seconds after the last one is done, never two at once
    const next = (): void => {
      setTimeout(() => void pollState().finally(next), 2_000);
    };
    next();
  }
};

main().catch((error: unknown) => {
  console.error("failed to start guided review", error);
});
