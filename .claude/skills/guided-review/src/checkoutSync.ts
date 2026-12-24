/* notices the page's world changing under it: the served checkout switching
   branch - a `gh stack checkout` or `git switch` in a terminal, an agent's
   detached checkout to make an edit, the page's own switch - or the stack
   gaining, losing or reordering PRs. A switch is taken in where the reader
   is, the way any other change is: which review saves to disk, and what its
   rows read, change under the page, and nothing else does - the folds, the
   scroll, a note half typed all stay. Only a stack that gained, lost or
   reordered PRs is loaded again, since which PRs the page has is settled as
   it loads: straight away, or - while an editor holds edits not yet saved -
   once the reader says so. A switch with such edits waits for the reader
   too: where they'd be saved is what moved. Where HEAD is, the bars mark live */

import { liveEditors } from "./liveEditors.ts";
import { activeReviewIsEditable, committedSides, server, shell, sides, stats } from "./payload.ts";
import { resetHolds } from "./heldSync.ts";
import { rereadLiveFiles } from "./scopeSync.ts";
import { resetStops } from "./stopSync.ts";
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

/** the change already told about, so a reader who isn't ready isn't asked
    again every poll */
let told = "";

/** the page is reloading for something it did itself - switching the working copy, say - so
    a poll seeing the same change must not reload it a second time */
let reloading = false;

export const reloadForOwnChange = (): void => {
  reloading = true;
  window.location.reload();
};

const anyDirty = (): boolean => [...liveEditors.values()].some((editor) => editor.isDirty());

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
  if ((now.editableReviewId ?? undefined) === server.editableReviewId || !anyDirty()) {
    told = "";
    void takeCheckoutIn(now);
    return;
  }
  server.checkedOut = now.branch ?? undefined;
  checkoutStore.set({ branch: now.branch, head: now.head });
};

const loadedStack = shell.reviews.map((review) => review.key).join(" ");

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
  const restacked = stack !== null && stack !== undefined && stack !== loadedStack;
  if (!switched && !restacked) {
    return;
  }
  // a switch alone, with nothing unsaved that it would move: taken in place
  if (switched && !restacked && now !== null && now !== undefined && ((now.editableReviewId ?? undefined) === server.editableReviewId || !anyDirty())) {
    told = "";
    void takeCheckoutIn(now);
    return;
  }
  const what =
    switched ? `the checkout switched to ${now?.branch ?? "a detached HEAD"}`
    : "the stack changed - a PR joined it, left it or moved";
  const change = `${what} ${now?.editableReviewId ?? ""} ${stack ?? ""}`;
  if (change === told) {
    return;
  }
  told = change;
  if (!anyDirty()) {
    window.location.reload();
    return;
  }
  toast(`${what} - reload to see it (an editor has changes not saved yet)`, "warn", [
    { label: "Reload", onClick: () => window.location.reload() },
  ]);
};
