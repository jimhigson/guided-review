/* the branches, the checkout and the review edits, as the server's state has
   them (serve.ts publishRepo), taken in as they change: whichever part a
   diff changed, and only that, in an order that lets each carry the reader's
   place - what was rewritten first, so the stop being read and its rows go
   on as what they became; then the stack, the checkout, the commit bar and
   the review edits; then the labels and pills. One pass at a time, each
   taking in the state as it is by then.

   The server says each the moment git does - a commit, an amend, a rebase,
   a checkout, made from the page or anywhere else - and nothing here asks
   it anything but the files a stop being read needs (stopSync.ts). */

import { followCheckout, type CheckoutNow, followStack, type StackState } from "./checkoutSync.ts";
import { followHolds, followStale, type HeldState } from "./heldSync.ts";
import { liveStore, movedLately, reviewPart } from "./live.ts";
import { readerBusy } from "./readerBusy.ts";
import { selectedCommit, server } from "./payload.ts";
import { followUnpushed } from "./pushState.ts";
import { type PushState } from "./ReviewPayload.ts";
import { takeRewrites } from "./rewrites.ts";
import { followPrs, type Summary } from "./stackSummary.ts";
import { carryReading, followStops, type StopsState } from "./stopSync.ts";
import { bumpPayloadVersion } from "./stores.ts";

type RepoState = {
  rewrites?: Record<string, string>;
  token?: string;
  stack?: StackState;
  checkout?: CheckoutNow;
  holds?: Record<string, HeldState>;
  stale?: string[];
  unpushed?: string[];
  pushes?: Record<string, PushState>;
  prs?: Summary;
};

const takeIn = async (): Promise<void> => {
  const view = liveStore.get();
  if (view === undefined || server === undefined) {
    return;
  }
  const page = view.page as RepoState;
  // a page open across a restart of the server writes with the new token
  if (typeof page.token === "string" && page.token !== "") {
    server.token = page.token;
  }
  // labels and pills move nothing
  followUnpushed(page.unpushed, page.pushes);
  followPrs(page.prs);
  // where an edit is saved - the stack, the checkout, commits remade, review
  // edits - is taken in at once: one typed now goes where it will be kept
  takeRewrites(page.rewrites, selectedCommit);
  followStack(page.stack);
  await followCheckout(page.checkout);
  // the commit bar's stops change the rows on screen: they wait while the
  // reader is using the page, unless the reader moved it themselves just
  // now, and are taken in once they pause
  if (readerBusy() && !movedLately(10_000) && firstTaken) {
    clearTimeout(retry);
    retry = setTimeout(follow, 1_000);
  } else {
    await followStops(reviewPart<StopsState | null>(view, "stops"));
  }
  // review edits gone - committed, amended, discarded - carry the stop being
  // read on to what they became
  // (the rows' editors move with it before anything draws: all of this up
  // to its first wait is one go)
  const reading = selectedCommit;
  followHolds(page.holds);
  if (reading !== undefined && selectedCommit !== undefined && selectedCommit !== reading) {
    await carryReading(reading, selectedCommit);
    bumpPayloadVersion();
  }
  followStale(page.stale);
  if (page.holds !== undefined && reviewPart(view, "stops") !== undefined) {
    firstTaken = true;
    tookFirst();
  }
};

let firstTaken = false;
let retry: ReturnType<typeof setTimeout> | undefined;

let tookFirst: () => void = () => {};
const first = new Promise<void>((resolve) => {
  tookFirst = resolve;
});

/** once the commit bar and the review edits are in for the first time -
    what the first paint waits on, for a moment */
export const repoTakenIn = (): Promise<void> => first;

let running: Promise<void> = Promise.resolve();
let queued = false;

/** another pass, after the one under way - it may have read the state from
    before what changed now */
const follow = (): void => {
  if (queued) {
    return;
  }
  queued = true;
  running = running
    .then(() => {
      queued = false;
      return takeIn();
    })
    .catch((error: unknown) => {
      console.error("taking the server's state in failed", error);
    });
};

/** the page's passes over the server's state as far as they have been
    asked for: once an action is answered, what it moved - sent before the
    answer - is on the page by the time this settles */
export const repoSettled = (): Promise<void> => running;

/** follows the server's state from now on */
export const startRepoSync = (): void => {
  liveStore.subscribe(follow);
  follow();
};
