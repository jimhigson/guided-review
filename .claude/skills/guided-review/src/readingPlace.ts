/* where the reader was, kept across a reload of the page - one it does
   itself (committing review edits, taking new page code in) or the reader's
   own. Saved as the page goes (pagehide), in this tab's sessionStorage, and
   taken back once by the first mount of the same review and commit: which
   files and chapters were folded, which diffs were open, the file being
   read, and the row at the top of the screen with how far down it was, so
   the page comes back scrolled to the same place rather than to the top of
   the file in the url. Files that weren't there before take their usual
   starting state, and so does one read since that wasn't then - it folds,
   as one ticked in another tab does. */

import { reviewId } from "./payload.ts";
import { rowAtTop, rowTopOf } from "./rowNodes.ts";

export type ReadingPlace = {
  review: string;
  commit: string | null;
  /** every file id there was, so one new since starts as it usually would */
  known: string[];
  /** tick keys read when it was saved */
  read: string[];
  collapsed: string[];
  closedGroups: string[];
  /** chapter keys there were */
  knownGroups: string[];
  openDiffs: string[];
  activeId: string | undefined;
  anchor: { id: string; top: number } | undefined;
  scrollY: number;
  at: number;
};

const storageKey = "guided-review:place";

const commitInUrl = (): string | null => new URLSearchParams(window.location.search).get("commit");

let placeNow: (() => Omit<ReadingPlace, "review" | "commit" | "anchor" | "scrollY" | "at">) | undefined;

/** how the page says where the reader is, for whenever it goes - until the
    returned stop, as the review it is of goes */
export const keepPlace = (read: NonNullable<typeof placeNow>): (() => void) => {
  placeNow = read;
  return () => {
    if (placeNow === read) {
      placeNow = undefined;
    }
  };
};

window.addEventListener("pagehide", () => {
  const now = placeNow?.();
  if (now === undefined) {
    return;
  }
  const place: ReadingPlace = {
    ...now,
    review: reviewId,
    commit: commitInUrl(),
    anchor: rowAtTop(),
    scrollY: window.scrollY,
    at: Date.now(),
  };
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(place));
  } catch {
    /* storage full or unavailable: the url still lands on the file */
  }
});

let taken = false;

/** the place to come back to - once, for the first mount, and only of the
    review and commit it was saved on, not long ago */
export const placeToRestore = (): ReadingPlace | undefined => {
  if (taken) {
    return undefined;
  }
  taken = true;
  try {
    const saved = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    const place = saved === null ? undefined : (JSON.parse(saved) as ReadingPlace);
    return place !== undefined && place.review === reviewId && place.commit === commitInUrl() && Date.now() - place.at < 30 * 60_000 ? place : undefined;
  } catch {
    return undefined;
  }
};

/** how long the page has to have stood still, at the place, before it is
    left to the reader */
const settleMs = 2_000;

/** the most it is waited for, from the first frame drawn */
const holdMs = 30_000;

/** scrolls back to the place - and keeps it there as the page builds under
    it (editors loading, chapters drawing), until the reader moves the page
    or it has stood still there a while. A page with many or long files can
    take seconds to build its editors, and the place is often deep inside
    one: until it is built the row is short, the scroll can't reach the
    place, and stopping early leaves the reader at the top of the file.
    Counted from the first frame drawn, since a page reloaded in a hidden
    tab draws nothing until it is shown */
export const scrollBackTo = (place: ReadingPlace): void => {
  if ("scrollRestoration" in history) {
    history.scrollRestoration = "manual";
  }
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  for (const event of ["wheel", "keydown", "touchstart", "pointerdown"]) {
    window.addEventListener(event, stop, { once: true, capture: true, passive: true });
  }
  let gaveUp: number | undefined;
  let stillSince: number | undefined;
  let lastHeight = -1;
  const step = (): void => {
    if (stopped) {
      return;
    }
    const now = performance.now();
    gaveUp ??= now + holdMs;
    const top = place.anchor === undefined ? undefined : rowTopOf(place.anchor.id);
    const target = top === undefined || place.anchor === undefined ? place.scrollY : window.scrollY + top - place.anchor.top;
    const off = Math.abs(window.scrollY - target) > 1;
    if (off) {
      window.scrollTo({ top: target, behavior: "instant" });
    }
    // still: at the place, the page no longer growing or shrinking under it
    const height = document.documentElement.scrollHeight;
    if (off || height !== lastHeight || stillSince === undefined) {
      stillSince = now;
    }
    lastHeight = height;
    if (now - stillSince < settleMs && now < gaveUp) {
      requestAnimationFrame(step);
    }
  };
  requestAnimationFrame(step);
};
