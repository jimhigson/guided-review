/* keeps a served review's commit bar in step with the branch: its commits,
   what is staged, and what is only in the working tree, as the server lists
   them each poll. A stop's rows are read into the review's state by the
   server when it is first read, and kept as they are from then on - a `git
   add`, an edit - so staged and working read as they are now. */

import { act } from "./live.ts";
import { askForCommit, commitAskedFor, selectedCommit, server, setStops, stops } from "./payload.ts";
import { type ReviewStop } from "./ReviewPayload.ts";
import { selectCommitAndRemount } from "./reviewSwitch.ts";
import { bumpPayloadVersion } from "./stores.ts";

const fileSignature = (file: ReviewStop["files"][number]): string =>
  `${file.status} ${file.from ?? ""} ${file.sha ?? ""}`;

let signature = "";
let inFlight = false;

/** a rebuild replaced the payload, stop chapters and all */
export const resetStops = (): void => {
  signature = "";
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

export const followStops = async (next: ReviewStop[] | null | undefined): Promise<void> => {
  if (next === null || next === undefined || server === undefined || inFlight) {
    return;
  }
  const nextSignature = JSON.stringify(next.map((stop) => [stop.key, stop.files.map((file) => [file.path, fileSignature(file)])]));
  if (nextSignature === signature) {
    return;
  }
  inFlight = true;
  try {
    const before = new Map(stops.map((stop) => [stop.key, new Map(stop.files.map((file) => [file.path, fileSignature(file)]))]));
    setStops(next);
    signature = nextSignature;

    // the stop being read: whatever in it changed, read again
    const reading = selectedCommit === undefined ? undefined : next.find((stop) => stop.key === selectedCommit);
    if (reading !== undefined) {
      const was = before.get(reading.key) ?? new Map<string, string>();
      const changed = new Set(
        reading.files.filter((file) => was.get(file.path) !== fileSignature(file)).map((file) => file.path),
      );
      await loadStopSides(reading.key);
      if (changed.size > 0) {
        await loadStopSides(reading.key, changed);
      }
    }
    bumpPayloadVersion();

    // a reload of a page that was reading a stop goes back to it, and a link
    // to one of this review's commits gets there, once the server has said
    // what the stops are
    const wanted = commitAskedFor;
    if (wanted !== undefined) {
      askForCommit(undefined);
      if (wanted !== selectedCommit && next.some((stop) => stop.key === wanted)) {
        selectCommitAndRemount(wanted);
      }
    }
  } finally {
    inFlight = false;
  }
};
