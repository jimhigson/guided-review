/* takes the page's world changing under it in, as the server's state says
   it (repoSync.ts): the served checkout switching branch - a `gh stack
   checkout` or `git switch` in a terminal, the page's own switch - or the
   stack gaining, losing or reordering PRs, or a PR in it moving. Each is
   taken in where the reader is, the way any other change is: which review
   saves to disk, and what its rows read, change under the page, and nothing
   else does - the folds, the scroll, a note half typed, an edit not saved
   yet all stay. A stack that changed has its PRs' pills follow it, without
   a word: a PR that joined gets one, one that left loses it - unless it is
   the one being read, which stays in view, saying it left. Where HEAD is,
   the bars mark live */

import { liveEditors } from "./liveEditors.ts";
import { activeReview, activeReviewIsEditable, committedSides, server, shell, sides, stats } from "./payload.ts";
import { type EditIndex, type ShellReview, stackSignature } from "./ReviewPayload.ts";
import { resetHolds } from "./heldSync.ts";
import { rereadLiveFiles } from "./scopeSync.ts";
import { resetStops } from "./stopSync.ts";
import { bumpPayloadVersion, makeStore } from "./stores.ts";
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

/**
 * a switch, taken in where the reader is: which review saves to disk, and
 * what its rows read. A review that stops saving to disk reads its branch's
 * content again, as its build has it, and saves into the PR's held edits; one
 * that starts keeps what it shows until the server says what the disk
 * holds. Its stops and held edits are taken in again over the rows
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

/** the stack as the server's state has it: its PRs by key, in order, and
    where each file is edited across them */
export type StackState = { order: string[]; byKey: Record<string, ShellReview>; edits: EditIndex | null };

/**
 * the stack as the server has it now, taken in where the reader is: a PR
 * that joined gets its pill, one that left loses it, and one that moved is
 * fetched afresh when it is next opened. The PR being read stays as it is -
 * its own rebuild is rebuildSync's - and, if it left the stack, stays in
 * view, saying so, until another is picked
 */
export const followStack = (part: StackState | null | undefined): boolean => {
  if (part === null || part === undefined) {
    return false;
  }
  const fresh = part.order.flatMap((key) => (part.byKey[key] === undefined ? [] : [part.byKey[key]]));
  if (stackSignature(fresh) === stackHere && JSON.stringify(part.edits ?? undefined) === JSON.stringify(shell.edits)) {
    return false;
  }
  const same = (a: ShellReview, b: ShellReview): boolean => (a.reviewId ?? a.key) === (b.reviewId ?? b.key);
  const next = fresh.map((entry) => {
    const was = shell.reviews.find((review) => same(entry, review));
    if (was === undefined) {
      return { ...entry };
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
  if (part.edits === null) {
    delete shell.edits;
  } else {
    shell.edits = part.edits;
  }
  stackHere = stackSignature(fresh);
  stackVersionStore.set(stackVersionStore.get() + 1);
  bumpPayloadVersion();
  return true;
};

/** where HEAD is, and which review saves to disk, as the server's state has
    it - a switch taken in where the reader is, an unsaved edit and all: it
    saves where its row saves now, merged with whatever is there */
export const followCheckout = async (now: CheckoutNow | null | undefined): Promise<void> => {
  if (server === undefined || now === null || now === undefined) {
    return;
  }
  const was = checkoutStore.get();
  if (was.branch !== now.branch || was.head !== now.head) {
    checkoutStore.set({ branch: now.branch, head: now.head });
  }
  if (`${now.branch} ${now.editableReviewId}` !== `${server.checkedOut ?? null} ${server.editableReviewId ?? null}`) {
    await takeCheckoutIn(now);
  }
};
