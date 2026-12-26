/* the review in view, as the server has it (liveReviews.ts), taken in from
   the socket's state (live.ts) as it changes: its reading order - chapters
   an agent wrote again, a file moved from one chapter to another - lands
   where the reader is. A chapter that didn't change is the very object it
   was, and so is every row in it: only what changed draws again. */

import { liveStore } from "./live.ts";
import { type LiveChapters } from "./liveReview.ts";
import { reviewId, takeChapters } from "./payload.ts";
import { bumpPayloadVersion } from "./stores.ts";

let taken: { review: string; chapters: unknown; order: unknown } | undefined;

/** the review's state taken in, where it changed - or, `again`, whatever it
    is (the review was just selected, from what the page carries) */
export const followReview = (again = false): void => {
  const part = liveStore.get()?.reviews[reviewId];
  const chapters = part?.chapters as LiveChapters["chapters"] | undefined;
  const order = part?.order as string[] | undefined;
  if (chapters === undefined || !Array.isArray(order)) {
    return;
  }
  if (!again && taken?.review === reviewId && taken.chapters === chapters && taken.order === order) {
    return;
  }
  taken = { review: reviewId, chapters, order };
  takeChapters({ order, chapters });
  bumpPayloadVersion();
};

liveStore.subscribe(() => followReview());
