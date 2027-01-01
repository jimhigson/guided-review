import { render } from "preact";

// before anything sends a request: a token a server restart made stale is
// swapped for the new one, and the request sent again
import "./tokenRefresh.ts";

import { App } from "./components/App.tsx";
import { CommentsMenu } from "./components/CommentsMenu.tsx";
import { followCommentLink } from "./commentLink.ts";
import { Header } from "./components/Header.tsx";
import { loadStopSides } from "./stopSync.ts";
import { type StackState } from "./checkoutSync.ts";
import { act, liveStore, reviewArrived, startLive, watchReviews } from "./live.ts";
import { followReview, loadReview, rowsTaken } from "./followReview.ts";
import { repoTakenIn, startRepoSync } from "./repoSync.ts";
import "./selfUpdate.ts";
import { imageStatsStore, startImageStatsSweep } from "./imageDiff/imageStats.ts";
import { liveEditors } from "./liveEditors.ts";
import { followPageTheme } from "./monacoLoader.ts";
import { onNotesFromElsewhere } from "./notes.ts";
import { switchingStore } from "./loading.ts";
import {
  activeReview,
  askedReviewKey,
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

const mountApp = (root: HTMLElement): void => {
  document.title = meta.title;
  // the reading keyed by review: switching remounts it, so every component
  // in it re-reads payload.ts's live bindings. The header beside it is the
  // page's for its life - drawn again with what is in view, its nodes kept,
  // so its bars stay scrolled where they were
  render(
    <>
      <Header />
      <CommentsMenu />
      <App key={reviewId} />
    </>,
    root,
  );
};

const timeout = (ms: number): Promise<false> => new Promise((resolve) => setTimeout(() => resolve(false), ms));

const main = async (): Promise<void> => {
  // the page's one connection: the server's state, and every change to it
  startLive();
  startRepoSync();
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
      // the server's stack, as its state has it: a PR it no longer has has
      // lost its pill already
      const stackNow = liveStore.get()?.page.stack as StackState | undefined;
      const name = review === undefined ? key : /^\d+$/.test(review.label) ? `#${review.label}` : review.label;
      toast(
        stackNow === undefined ? `Couldn't open ${name}: the review server isn't answering.`
        : Object.values(stackNow.byKey).some((candidate) => candidate.reviewId === review?.reviewId) ? `Couldn't open ${name}: the review server had no page for it just now. Try it again in a moment.`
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
    followReview(true);
    imageStatsStore.set({});
    mountApp(root);
    switchingStore.set(undefined);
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
    // and the rows as the server has them, from the socket
    const rowsIn = new Promise<void>((resolve) => {
      const stop = liveStore.subscribe(() => rowsTaken() && (stop(), resolve()));
      if (rowsTaken()) {
        stop();
        resolve();
      }
    });
    // waited for, so the first paint is right: the rows and chapters as they
    // are now, and which reads are half. Only a server that doesn't answer
    // at all gets a page drawn from the build alone
    await Promise.all([
      Promise.race([Promise.all([repoTakenIn(), rowsIn]), timeout(10_000)]),
      reviewArrived(reviewId, rowsNeed, 10_000).then((arrived) => (arrived ? Promise.race([act("judge", {}), timeout(10_000)]) : false)),
    ]);
  }
  mountApp(root);

  // the %-of-pixels summaries fill in behind the first paint
  startImageStatsSweep();

  // the url asked for a review the page didn't hold (served, it holds the
  // one the server chose to open on): that one, now. A link to a comment
  // goes to it once its review is in view
  if (askedReviewKey !== activeReview.key) {
    void show(askedReviewKey).then(followCommentLink);
  } else {
    followCommentLink();
  }

};

main().catch((error: unknown) => {
  console.error("failed to start guided review", error);
});
