/* keeps the page in step with every PR's held edits - the edits saved from
   the page into a PR and not committed yet - as the server's state has them
   (`holds`, each with its files' content: repoSync.ts takes it in). Their own
   rows on the commit bar get their sides; and the rows they were made from
   (the commit they are held against, or the whole PR when they are held
   against its last commit) show the held content rather than the commit's,
   so editing on from there edits what is held. When edits stop being held,
   those rows go back to what the commit has - unless they were committed,
   when the whole PR's rows keep showing them until the PR's new build is in,
   so they never flick back to what they were before. */

import { lineCounts } from "./lineCounts.ts";
import { liveEditors } from "./liveEditors.ts";
import { activeReview, activeReviewIsEditable, server, setHolds, shell, sides, stats } from "./payload.ts";
import { type HeldEdits, heldKey, type Side, sideKey } from "./ReviewPayload.ts";
import { rewrittenTo } from "./rewrites.ts";
import { bumpPayloadVersion, makeStore } from "./stores.ts";

export type HeldSide = { before: string; after: string; sha: string; added: number; removed: number };

/** a PR's kept edits as the server's state has them: where they sit in the
    list, and their files' content */
export type HeldState = HeldEdits & { at: number; sides?: Record<string, HeldSide> };

/** the PRs not rebased onto the PR below as it is now - it was amended,
    rebased or committed to, from the page or anywhere else - by branch. As
    built, then as the server's state says */
export const staleStore = makeStore<readonly string[]>(
  shell.reviews.flatMap((review) => (review.notRebased === true && review.head !== undefined ? [review.head] : [])),
);

/** a commit's PR is not rebased onto the PR below, so neither is it */
export const isNotRebased = (stale: readonly string[], head: string | undefined): boolean =>
  head !== undefined && stale.includes(head);

export const followStale = (stale: readonly string[] | null | undefined): void => {
  if (stale !== null && stale !== undefined && stale !== staleStore.get() && JSON.stringify(stale) !== JSON.stringify(staleStore.get())) {
    staleStore.set(stale);
  }
};

/** what each row showed before held content replaced it, and whose */
const replaced = new Map<string, { side: Side; counts: [number, number] | undefined; held: string; whole: boolean }>();
/** the sides those were taken from - a new build replaces them all */
let overlaidOn: typeof sides | undefined;
let taken: Record<string, HeldState> | undefined;

/** a row as the server has it now, where held content shows over it: kept
    for when the held edits go, and true - the held content stays */
export const takeUnderHeld = (key: string, side: Side | undefined, counts: [number, number]): boolean => {
  const was = replaced.get(key);
  if (was === undefined) {
    return false;
  }
  replaced.set(key, { ...was, side: side ?? was.side, counts });
  return true;
};

/** a row's content now, into the editor showing it - unless that editor has
    edits of its own not yet saved, which win */
const showIn = (key: string, after: string, sha: string, counts: [number, number]): void => {
  const editor = liveEditors.get(key);
  if (editor !== undefined && !editor.isDirty() && editor.sha() !== sha) {
    editor.applyFromDisk({ after, sha, added: counts[0], removed: counts[1] });
  }
};

const listOf = (part: Record<string, HeldState>): HeldState[] => Object.values(part).sort((a, b) => a.at - b.at);

const overlay = (part: Record<string, HeldState>): void => {
  const next = listOf(part);
  // back to the commits' own content, then the held content over it
  const restored = overlaidOn === sides ? new Map(replaced) : new Map<string, never>();
  replaced.clear();
  overlaidOn = sides;
  for (const held of next) {
    const key = heldKey(held.branch, held.anchor);
    for (const [path, side] of Object.entries(held.sides ?? {})) {
      const own = sideKey(path, key);
      sides[own] = { before: side.before, after: side.after, sha: side.sha };
      stats[own] = [side.added, side.removed];
      showIn(own, side.after, side.sha, [side.added, side.removed]);
      const fromRows = [
        sideKey(path, held.anchor),
        // the whole PR's rows read to its last commit; a review that is the
        // checkout reads them from disk instead, and disk is where they save
        ...(held.tip && held.stranded === undefined && held.branch === activeReview.head && !activeReviewIsEditable() ? [path] : []),
      ];
      for (const row of fromRows) {
        const was = restored.get(row) ?? (sides[row] === undefined ? undefined : { side: sides[row], counts: stats[row], held: key, whole: row === path });
        if (was === undefined) {
          continue;
        }
        restored.delete(row);
        replaced.set(row, { ...was, held: key, whole: row === path });
        const counts = lineCounts(was.side.before, side.after);
        sides[row] = { ...was.side, after: side.after, sha: side.sha };
        stats[row] = counts;
        showIn(row, side.after, side.sha, counts);
      }
    }
  }
  for (const [row, was] of restored) {
    // committed: the PR's rows have them, once its new build is in - until
    // then they show them as they are, not as they were before them
    if (was.whole && rewrittenTo(was.held) !== was.held && part[was.held] === undefined) {
      continue;
    }
    sides[row] = was.side;
    if (was.counts !== undefined) {
      stats[row] = was.counts;
    }
    showIn(row, was.side.after, was.side.sha, was.counts ?? [0, 0]);
  }
  setHolds(next);
};

/** the server's held edits, taken in: every row they show in, and the
    commit bar */
export const followHolds = (part: Record<string, HeldState> | null | undefined): boolean => {
  // the same edits over the same rows: nothing to do. Another PR's rows -
  // a switch, a new build - have them laid over them afresh
  if (part === null || part === undefined || server === undefined || (part === taken && overlaidOn === sides)) {
    return false;
  }
  taken = part;
  overlay(part);
  bumpPayloadVersion();
  return true;
};

/** the rows were replaced - a new build, a switch of the checkout - so the
    held edits are laid over them again, now */
export const resetHolds = (): void => {
  if (taken !== undefined) {
    overlay(taken);
  }
};
