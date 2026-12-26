/* notices the page's world changing under it: the served checkout switching
   branch - a `gh stack checkout` or `git switch` in a terminal, the page's
   own switch - or the stack gaining, losing or reordering PRs, or a PR in
   it moving. Each is taken in where the reader is, the way any other change
   is: which review saves to disk, and what its rows read, change under the
   page, and nothing else does - the folds, the scroll, a note half typed,
   an edit not saved yet all stay. A stack that changed has its PRs' pills
   follow it: a PR that joined gets one, one that left loses it - unless it
   is the one being read, which stays in view, saying it left. Where HEAD
   is, the bars mark live */

import { liveEditors } from "./liveEditors.ts";
import { activeReview, activeReviewIsEditable, committedSides, server, shell, sides, stats } from "./payload.ts";
import { type EditIndex, type ShellReview, stackSignature } from "./ReviewPayload.ts";
import { resetHolds } from "./heldSync.ts";
import { rereadLiveFiles } from "./scopeSync.ts";
import { resetStops } from "./stopSync.ts";
import { loadStackSummary } from "./stackSummary.ts";
import { bumpPayloadVersion, makeStore, toast } from "./stores.ts";
import { markChangedSinceRead } from "./ticks.ts";

export type CheckoutNow = {
  branch: string | null;
  head: string | null;
  editableReviewId: string | null;
  /** why nothing here saves to disk, when nothing does */
  readOnlyReason?: string;
};

/** the branch and commit checked out, as the server last said - what the
    bars point at */
export const checkoutStore = makeStore<{ branch: string | null; head: string | null }>({
  branch: server?.checkedOut ?? null,
  head: null,
});

/** the stack as the page has it - its PRs, each at the commit built at - to
    see the server's stack is something else */
let stackHere = stackSignature(shell.reviews);

/** the stack bar draws from this: bumped when the stack is taken in again */
export const stackVersionStore = makeStore(0);

/** the page is reloading for something it did itself - switching the working copy, say - so
    a poll seeing the same change must not reload it a second time */
let reloading = false;

export const reloadForOwnChange = (): void => {
  reloading = true;
  window.location.reload();
};

/**
 * a switch, taken in where the reader is: which review saves to disk, and
 * what its rows read. A review that stops saving to disk reads its branch's
 * content again, as its build has it, and saves into the PR's held edits; one
 * that starts keeps what it shows until the next poll says what the disk
 * holds. Its stops and held edits are listed again by that poll too
 */
const takeCheckoutIn = async (now: CheckoutNow): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const was = activeReviewIsEditable();
  server.checkedOut = now.branch ?? undefined;
  server.editableReviewId = now.editableReviewId ?? undefined;
  if (now.readOnlyReason === undefined) {
    delete server.readOnlyReason;
  } else {
    server.readOnlyReason = now.readOnlyReason;
  }
  checkoutStore.set({ branch: now.branch, head: now.head });
  const editable = activeReviewIsEditable();
  if (was !== editable) {
    const committed = committedSides();
    for (const [key, side] of Object.entries(committed)) {
      const row = sides[key];
      if (!editable && row !== undefined) {
        sides[key] = { ...row, after: side.after, sha: side.sha };
        stats[key] = side.counts;
      }
      liveEditors.get(key)?.retarget(editable ? undefined : side);
    }
    for (const [key, editor] of liveEditors) {
      if (committed[key] === undefined) {
        editor.retarget(undefined);
      }
    }
    resetStops();
    resetHolds();
    await rereadLiveFiles();
    for (const key of Object.keys(sides)) {
      markChangedSinceRead(key);
    }
  }
  bumpPayloadVersion();
};

/**
 * the checkout moved by the page's own doing - a save from a commit's row
 * puts it on the PR's review edits, a switch from the stack bar - taken in
 * where the reader is
 */
export const adoptCheckout = (now: CheckoutNow | null | undefined): void => {
  if (server === undefined || now === null || now === undefined) {
    return;
  }
  void takeCheckoutIn(now);
};

let takingStack = false;

const labelOf = (review: ShellReview): string => (/^\d+$/.test(review.label) ? `#${review.label}` : review.label);

/**
 * the stack as the server has it now, taken in where the reader is: a PR
 * that joined gets its pill, one that left loses it, and one that moved is
 * fetched afresh when it is next opened. The PR being read stays as it is -
 * its own rebuild is rebuildSync's - and, if it left the stack, stays in
 * view, saying so, until another is picked
 */
const takeStackIn = async (): Promise<void> => {
  if (takingStack) {
    return;
  }
  takingStack = true;
  try {
    const response = await fetch("/shell").catch(() => undefined);
    if (response?.ok !== true) {
      return;
    }
    const fresh = (await response.json()) as { reviews: ShellReview[]; edits?: EditIndex };
    const same = (a: ShellReview, b: ShellReview): boolean => (a.reviewId ?? a.key) === (b.reviewId ?? b.key);
    const left = shell.reviews.filter((review) => review.leftStack !== true && !fresh.reviews.some((entry) => same(entry, review)));
    const joined = fresh.reviews.filter((entry) => !shell.reviews.some((review) => same(entry, review)));
    const next = fresh.reviews.map((entry) => {
      const was = shell.reviews.find((review) => same(entry, review));
      if (was === undefined) {
        return entry;
      }
      if (was === activeReview) {
        delete was.leftStack;
        return was;
      }
      // built again since the page had it: its payload is fetched afresh
      // when it is next opened, rather than the old one shown
      if ((was.headSha !== entry.headSha || was.baseSha !== entry.baseSha) && was.block !== undefined) {
        document.getElementById(was.block)?.remove();
      }
      return Object.assign(was, entry);
    });
    if (!next.includes(activeReview)) {
      activeReview.leftStack = true;
      next.push(activeReview);
    }
    shell.reviews.splice(0, shell.reviews.length, ...next);
    if (fresh.edits === undefined) {
      delete shell.edits;
    } else {
      shell.edits = fresh.edits;
    }
    stackHere = stackSignature(fresh.reviews);
    stackVersionStore.set(stackVersionStore.get() + 1);
    bumpPayloadVersion();
    // a served stack's pills are the server's summary; counting rows here
    // would count payloads this page doesn't hold
    void loadStackSummary();
    const news = [
      ...joined.map((review) => `${labelOf(review)} joined the stack`),
      ...left.map((review) => `${labelOf(review)} left the stack${review === activeReview ? " - it stays here until you pick another PR" : ""}`),
    ];
    if (news.length > 0) {
      console.info(news.join("; "));
    }
  } finally {
    takingStack = false;
  }
};

export const followCheckout = (now: CheckoutNow | null | undefined, stack: string | null | undefined): void => {
  if (server === undefined || reloading) {
    return;
  }
  if (now !== null && now !== undefined) {
    const was = checkoutStore.get();
    if (was.branch !== now.branch || was.head !== now.head) {
      checkoutStore.set({ branch: now.branch, head: now.head });
    }
  }
  const switched =
    now !== null && now !== undefined && `${now.branch} ${now.editableReviewId}` !== `${server.checkedOut ?? null} ${server.editableReviewId ?? null}`;
  // a switch is taken in where the reader is, an unsaved edit and all: it
  // saves where its row saves now, merged with whatever is there
  if (switched) {
    void takeCheckoutIn(now);
  }
  if (stack !== null && stack !== undefined && stack !== stackHere) {
    void takeStackIn();
  }
};
