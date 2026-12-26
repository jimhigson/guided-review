/* how much of each stack sibling's review has been read, for the checkbox
   beside it in the stack bar - and ticking a whole one at once from there.
   Only the active review's ticks change live in this page. Served, the
   server counts a sibling's (stackSummary.ts) and ticks one whole
   (POST /ticks-all), from the review it keeps - the page holds no other
   review's payload. Unserved, every payload is in the page, and the counts
   are made here from it and localStorage. */

import { isImagePath } from "./imagePaths.ts";
import { server, shell } from "./payload.ts";
import { type ReviewPayload, type ShellReview, tickKey } from "./ReviewPayload.ts";
/** a file the change covers now, as the server lists it */
type ScopeFile = { path: string; status: string; from?: string };
import { type TickEntry } from "./ticks.ts";
import { makeStore } from "./stores.ts";

/** of a PR's rows: how many are ticked, how many there are, and how many of
    the ticked ones changed since they were ticked - half ticked */
export type StackProgress = { ticked: number; total: number; changed: number };

export const stackProgressStore = makeStore<Record<string, StackProgress>>({});

const hasBlock = (review: ShellReview): review is ShellReview & { block: string } =>
  review.block !== undefined;

const payloadOf = (block: string): ReviewPayload | undefined => {
  const element = document.getElementById(block);
  return element === null ? undefined : (JSON.parse(element.textContent ?? "{}") as ReviewPayload);
};

/** what each of a review's rows is ticked as - its file, and for a review
    read commit by commit, the commit it is read in. With the change as it is
    now (scope), the rows its page shows read whole: the reading order's that
    are still in the change, and any the change gained since it was written,
    which the page puts in a last chapter - the same rows the pill of the PR
    in view counts, so a PR reads as read, or not, whichever is in view */
export const rowsOf = (payload: ReviewPayload | undefined, scope: ScopeFile[] | null | undefined): string[] => {
  if (payload === undefined) {
    return [];
  }
  const written = payload.groups.flatMap((group) => group.items.map((item) => tickKey(item.path, group.commit)));
  // a review authored commit by commit has rows that are history: no one scope
  if (scope === null || scope === undefined || (payload.commits ?? []).length > 0) {
    return written;
  }
  const inScope = new Set(scope.map((file) => file.path));
  const listed = new Set(payload.groups.filter((group) => group.commit === undefined).flatMap((group) => group.items.map((item) => item.path)));
  const skipped = new Set(payload.leftOut ?? []);
  // as the server places them (liveReviews.ts): no image comes in live
  const gained = scope
    .map((file) => file.path)
    .filter((path) => !listed.has(path) && !skipped.has(path) && !isImagePath(path));
  return [...new Set([...written.filter((key) => !listed.has(key) || inScope.has(key)), ...gained])];
};

/** each sibling's rows as last counted, for ticking every one of them */
const rowsByReview = new Map<string, string[]>();

/** the keys a ticks file holds, either shape */
const keysOf = (entries: TickEntry[]): string[] => entries.map((entry) => (typeof entry === "string" ? entry : entry.key));

type SiblingTicks = { ticked: TickEntry[]; scope?: ScopeFile[] | null; changed?: string[] };

/** a review's ticks, and served, the files it covers now and which of its
    ticked rows changed since */
const ticksOf = async (review: ShellReview): Promise<SiblingTicks> => {
  if (review.reviewId === undefined) {
    return { ticked: [] };
  }
  if (server === undefined) {
    try {
      const stored = localStorage.getItem(`guidedReviewTicks:${review.reviewId}`);
      return { ticked: stored === null ? [] : (JSON.parse(stored) as TickEntry[]) };
    } catch {
      return { ticked: [] };
    }
  }
  const response = await fetch(`/ticks?review=${encodeURIComponent(review.reviewId)}&scope=1`).catch(() => undefined);
  return response?.ok === true ? ((await response.json()) as SiblingTicks) : { ticked: [] };
};

export const loadStackProgress = async (): Promise<void> => {
  const entries = await Promise.all(
    shell.reviews.filter(hasBlock).map(async (review) => {
      const { ticked, scope, changed } = await ticksOf(review);
      const rows = rowsOf(payloadOf(review.block), scope);
      rowsByReview.set(review.key, rows);
      // how many of the review's rows are ticked - not how many ticks it
      // holds: a tick of a file no longer in the review is no part of reading it
      const done = new Set(keysOf(ticked).filter((key) => rows.includes(key)));
      const since = new Set((changed ?? []).filter((key) => done.has(key)));
      return [review.key, { ticked: done.size, total: rows.length, changed: since.size }] as const;
    }),
  );
  stackProgressStore.set(Object.fromEntries(entries));
};

/** ticks (or unticks) every file of a stack sibling that isn't the active
    review - the active one's own tick state lives in the page and is set
    through it instead */
export const setSiblingTicked = async (
  review: ShellReview & { block: string },
  on: boolean,
): Promise<void> => {
  if (review.reviewId === undefined) {
    return;
  }
  if (server !== undefined) {
    const was = stackProgressStore.get()[review.key];
    if (was !== undefined) {
      stackProgressStore.set({ ...stackProgressStore.get(), [review.key]: { ticked: on ? was.total : 0, total: was.total, changed: 0 } });
    }
    const response = await fetch(`/ticks-all?review=${encodeURIComponent(review.reviewId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
      body: JSON.stringify({ on }),
    }).catch(() => undefined);
    if (response?.ok === true) {
      const { ticked, total } = (await response.json()) as { ticked: number; total: number };
      stackProgressStore.set({ ...stackProgressStore.get(), [review.key]: { ticked, total, changed: 0 } });
    }
    return;
  }
  const paths = rowsByReview.get(review.key) ?? rowsOf(payloadOf(review.block), undefined);
  const ticked = on ? paths : [];

  // optimistic: the fetch/write below can take a moment, and the checkbox
  // reads this store, not the request in flight
  stackProgressStore.set({
    ...stackProgressStore.get(),
    [review.key]: { ticked: ticked.length, total: paths.length, changed: 0 },
  });

  try {
    localStorage.setItem(`guidedReviewTicks:${review.reviewId}`, JSON.stringify(ticked));
  } catch {
    /* storage unavailable - the choice just won't outlive the page */
  }
};
