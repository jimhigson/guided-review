/* takes in the review as the server rebuilt it. When the branch or its base
   moves - a commit, a rebase, an amend - the server builds the review again
   the way it was first built, and the page swaps the new build in on its next
   poll: everything worked out from the branch (sides, counts, moved code,
   renames, images, links) becomes what a fresh load would show, while what
   the reader has done - notes, ticks, open diffs, where they are, unsaved
   edits - stays. A read file whose diff the move changed is no longer read. */

import { type FileFromDisk, liveEditors } from "./liveEditors.ts";
import { fetchFileFromDisk } from "./fileSync.ts";
import {
  activeReview,
  activeReviewIsEditable,
  putBlock,
  reviewId,
  selectCommit,
  selectedCommit,
  selectReview,
  server,
  setStops,
  sides,
  stats,
  stops,
} from "./payload.ts";
import { type ShellReview, type Side } from "./ReviewPayload.ts";
import { followReview } from "./followReview.ts";
import { resetLiveFiles } from "./scopeSync.ts";
import { loadStopSides, resetStops } from "./stopSync.ts";
import { resetHolds } from "./heldSync.ts";
import { bumpPayloadVersion, toast } from "./stores.ts";
import { markChangedSinceRead } from "./ticks.ts";

/** what the server says the page it serves was built at */
export type ServerBuild = {
  baseSha: string;
  headSha: string | null;
  rebuilding: boolean;
  movedBecause: string;
  /** why the last rebuild failed - the page then still shows the old build */
  failure?: string;
};

type Built = { review: ShellReview; payload: string; images: Record<string, string> };

/** which commit the page has taken in, on the root element: nothing to
    see, but what a test (or anyone) can wait on where the page says nothing */
const markTakenIn = (): void => {
  document.documentElement.dataset.head = activeReview.headSha ?? "";
};
markTakenIn();

let inFlight = false;
let toldFailure = "";

export const followBuild = async (build: ServerBuild | undefined): Promise<void> => {
  if (server === undefined || build === undefined || build.headSha === null || inFlight) {
    return;
  }
  // RebuildStatus says so for as long as it lasts
  if (build.rebuilding) {
    return;
  }
  if (build.failure !== undefined && build.failure !== "" && build.failure !== toldFailure) {
    toldFailure = build.failure;
    toast(`couldn't rebuild the review — this is still the old build: ${build.failure}`, "warn");
    return;
  }
  if (build.baseSha === activeReview.baseSha && build.headSha === activeReview.headSha) {
    return;
  }
  inFlight = true;
  try {
    const response = await fetch(`/payload?review=${encodeURIComponent(reviewId)}`).catch(() => undefined);
    if (response?.ok !== true) {
      return;
    }
    const built = (await response.json()) as Built;
    if (built.review.block === undefined) {
      return;
    }
    const before: Record<string, Side> = { ...sides };

    for (const [id, text] of Object.entries(built.images)) {
      putBlock(id, text);
    }
    putBlock(built.review.block, built.payload);
    Object.assign(activeReview, built.review);
    // the same review, read afresh from its new block - the stop in view and
    // the url stay as they were, its stops put back until the next poll
    // lists them again
    const reading = selectedCommit;
    const listed = stops;
    selectReview(activeReview.key);
    // the reading order as the server has it, over the build's
    followReview(true);
    resetLiveFiles();
    resetStops();
    resetHolds();
    if (listed.length > 0) {
      setStops(listed);
      if (reading !== undefined && listed.some((stop) => stop.key === reading)) {
        // its rows can't draw without their sides, which the new payload
        // doesn't carry
        await loadStopSides(reading);
        selectCommit(reading);
      }
    }

    const editable = activeReviewIsEditable();
    for (const [key, side] of Object.entries(sides)) {
      const was = before[key];
      if (was === undefined) {
        continue;
      }
      // the build read the committed head; the page had the disk, and keeps
      // it - with counts against the new base for what is really there. An
      // open editor knows the disk better than the snapshot does
      const onDisk = liveEditors.get(key)?.sha() ?? was.sha;
      if (editable && onDisk !== side.sha) {
        const fresh: FileFromDisk | undefined = await fetchFileFromDisk(key);
        sides[key] =
          fresh === undefined ?
            { ...side, after: was.after, sha: onDisk }
          : { ...side, after: fresh.after, sha: fresh.sha };
        if (fresh !== undefined) {
          stats[key] = [fresh.added, fresh.removed];
        }
      }
    }
    for (const [key, editor] of liveEditors) {
      const side = sides[key];
      if (side !== undefined) {
        editor.applyBefore(side.before, stats[key] ?? [0, 0], editable ? undefined : side.after, editable ? undefined : side.sha);
        editor.refreshMoves();
      }
    }
    // every row up to date: a read one whose diff isn't the one read is no
    // longer read
    for (const key of Object.keys(sides)) {
      markChangedSinceRead(key);
    }
    // taken in without a word: what changed is there to see, and the PR's
    // pill pulsed while it was read
    bumpPayloadVersion();
    markTakenIn();
  } finally {
    inFlight = false;
  }
};
