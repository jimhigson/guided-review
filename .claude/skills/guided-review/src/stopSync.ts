/* keeps a served review's commit bar in step with the branch: its commits,
   what is staged, and what is only in the working tree, as the server's
   state has them (`stops`, the review's own; repoSync.ts takes it in). A
   stop's rows are read into the review's state by the server when it is
   first read, and kept as they are from then on - a `git add`, an edit -
   so staged and working read as they are now. A stop rewritten under the
   reader - amended, rebased, its review edits committed - is read as what
   it became: the same rows, their editors moved onto it (rewrites.ts). */

import { act } from "./live.ts";
import { liveEditors } from "./liveEditors.ts";
import { askForCommit, carriedStop, commitAskedFor, reviewId, selectCommit, selectedCommit, server, setStops, sides, stats, stops } from "./payload.ts";
import { type ReviewStop, sideKey } from "./ReviewPayload.ts";
import { selectCommitAndRemount } from "./reviewSwitch.ts";
import { bumpPayloadVersion } from "./stores.ts";

/** a review's stops as its state has them: by key, in order */
export type StopsState = { order: string[]; byKey: Record<string, ReviewStop> };

const fileSignature = (file: ReviewStop["files"][number]): string =>
  `${file.status} ${file.from ?? ""} ${file.sha ?? ""}`;

let taken: { review: string; part: StopsState } | undefined;

/** a rebuild replaced the payload, stop chapters and all: the stops are
    taken in again */
export const resetStops = (): void => {
  taken = undefined;
};

/** a stop is being read: the server reads its rows into the review's state
    (liveReviews.ts), and keeps them as they are from then on - a `git add`,
    an edit - so this is once per stop. Resolved once they are in */
export const loadStopSides = async (key: string, only?: Set<string>): Promise<void> => {
  const stop = stops.find((candidate) => candidate.key === key);
  // the server keeps a stop's rows as they are once it is read
  if (stop === undefined || server === undefined || only !== undefined) {
    return;
  }
  await act("read-stop", { stop: key });
};

/**
 * the stop being read moved to another key - a rewrite - so the rows reading
 * it read what it became: each editor open on one of them goes on, under its
 * new key, and the new stop's sides are fetched into them
 */
export const carryReading = async (from: string, to: string): Promise<void> => {
  const paths = new Set<string>();
  for (const key of Object.keys(sides)) {
    if (!key.startsWith(`${from}:`)) {
      continue;
    }
    const path = key.slice(from.length + 1);
    const next = sideKey(path, to);
    paths.add(path);
    // what it read until the new stop's own sides come: the same file,
    // most likely the very same text
    if (sides[next] === undefined && sides[key] !== undefined) {
      sides[next] = sides[key];
      stats[next] = stats[key] ?? [0, 0];
    }
    liveEditors.get(key)?.rekey(next, to);
  }
  selectCommit(to);
  // its own files: any it has that the old one hadn't, then the rest afresh
  await loadStopSides(to);
  await loadStopSides(to, paths);
};

/** the review's stops, from the server's state - true where anything moved */
export const followStops = async (part: StopsState | null | undefined): Promise<boolean> => {
  if (part === null || part === undefined || server === undefined) {
    return false;
  }
  if (taken !== undefined && taken.review === reviewId && taken.part === part) {
    return false;
  }
  const before = new Map(stops.map((stop) => [stop.key, new Map(stop.files.map((file) => [file.path, fileSignature(file)]))]));
  taken = { review: reviewId, part };
  const next = part.order.flatMap((key) => (part.byKey[key] === undefined ? [] : [part.byKey[key]]));
  const reading = selectedCommit;
  setStops(next);
  // read on as what it became, where it was rewritten
  const carried = reading === undefined ? undefined : carriedStop(reading);
  if (reading !== undefined && carried !== undefined && carried !== reading && next.some((stop) => stop.key === carried)) {
    await carryReading(reading, carried);
  }

  // the stop being read: whatever in it changed, read again
  const now = selectedCommit === undefined ? undefined : next.find((stop) => stop.key === selectedCommit);
  if (now !== undefined) {
    const was = before.get(now.key) ?? new Map<string, string>();
    const changed = new Set(now.files.filter((file) => was.get(file.path) !== fileSignature(file)).map((file) => file.path));
    await loadStopSides(now.key);
    if (changed.size > 0 && before.has(now.key)) {
      await loadStopSides(now.key, changed);
    }
  }
  bumpPayloadVersion();

  // a reload of a page that was reading a stop goes back to it, and a link
  // to one of this review's commits gets there, once the server has said
  // what the stops are
  const wanted = commitAskedFor;
  if (wanted !== undefined) {
    askForCommit(undefined);
    const stop = carriedStop(wanted) ?? wanted;
    if (stop !== selectedCommit && next.some((candidate) => candidate.key === stop)) {
      selectCommitAndRemount(stop);
    }
  }
  return true;
};
