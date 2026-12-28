/* the review in view, as the server has it (liveReviews.ts), taken in from
   the socket's state (live.ts) as it changes - the page works none of it
   out itself:

   - its rows: a file changed on disk, a stop's files read, a long file read
     whole, a file come into scope - each row that changed takes its new
     sides and counts, its open editor too (through applyText: the reader's
     cursor and undo stay), and nothing else is touched. An editor with
     edits not saved yet saves them instead, merged with what changed.
   - its reading order: chapters an agent wrote again land where the reader
     is.
   - the change as it is now: listed files it no longer covers drop out of
     view, every listed file reads with the status it has now, and files it
     covers that the reading order doesn't list read in a last chapter.

   A chapter or row that didn't change is the very object it was: only what
   changed draws again. And a review the page doesn't carry - another PR of
   the stack - is taken from the state too, to switch to. */

import { takeUnderHeld } from "./heldSync.ts";
import { liveEditors } from "./liveEditors.ts";
import { liveStore, movedLately, watchReviews } from "./live.ts";
import { groupsOfLive, type LiveBuilt, type LiveChapters, type LiveRow, type LiveScope } from "./liveReview.ts";
import {
  activeReview,
  activeReviewIsEditable,
  files,
  putBlock,
  readAskedCommit,
  reviewId,
  reviewLoaded,
  server,
  setLiveFiles,
  setScopeNow,
  shell,
  sides,
  stats,
  takeBuilt,
  takeChapters,
} from "./payload.ts";
import { type ReviewPayload, type Side, uncommittedRef, workingRef } from "./ReviewPayload.ts";
import { readerBusy } from "./readerBusy.ts";
import { bumpPayloadVersion } from "./stores.ts";

type Part = Record<string, unknown> | undefined;

let taken:
  | { review: string; built: LiveBuilt | undefined; chapters: unknown; order: unknown; rows: Record<string, LiveRow> | undefined; scope: unknown }
  | undefined;

/** whether this row's editor saves to disk, which is where its row is read
    from: the checkout's own review, a row of the range or of what isn't
    committed yet */
const savesToDisk = (key: string): boolean => {
  if (!activeReviewIsEditable()) {
    return false;
  }
  const commit = files.find((file) => file.id === key)?.commit;
  return commit === undefined || commit === uncommittedRef || commit === workingRef;
};

/** one row as the server has it now, taken in where it differs from what
    the page has - true where it did */
const takeRow = (key: string, row: LiveRow): boolean => {
  const side = sides[key];
  const counts = stats[key];
  const text: Side | undefined = row.before === undefined ? undefined : { before: row.before, after: row.after ?? "", sha: row.sha ?? "" };
  const textChanged = text !== undefined && (side?.before !== text.before || side.after !== text.after || side.sha !== text.sha);
  if (!textChanged && counts?.[0] === row.added && counts[1] === row.removed) {
    return false;
  }
  const newCounts: [number, number] = [row.added, row.removed];
  // held edits show over this row: they stay, and this is what it goes back
  // to when they go
  if (takeUnderHeld(key, text, newCounts)) {
    return false;
  }
  if (text !== undefined) {
    sides[key] = text;
  }
  stats[key] = newCounts;
  const editor = liveEditors.get(key);
  if (editor !== undefined && text !== undefined) {
    if (savesToDisk(key)) {
      if (text.sha !== editor.sha()) {
        if (editor.isDirty()) {
          // the reader's edit and a change on disk: the save merges them,
          // and asks only if both changed the same lines
          void editor.saveNow();
        } else {
          editor.applyFromDisk({ after: text.after, sha: text.sha, added: row.added, removed: row.removed });
        }
      }
      editor.applyBefore(text.before, newCounts);
    } else {
      // the branch's own content, moved: taken in, unless typed over and not
      // saved yet (createDiffEditor.tsx applyBefore)
      editor.applyBefore(text.before, newCounts, text.after, text.sha);
    }
  }
  // whether it is still the diff that was read is the server's call (marks)
  return true;
};

/** every row of the review in view as the server has it, taken in where
    the page's isn't that - the checkout back on the review's branch: the
    rows it put back to the branch's own content while it was away read the
    disk again, though the server, which may never have seen it go, says
    nothing new of them */
export const retakeRows = (): void => {
  const rows = liveStore.get()?.reviews[reviewId]?.rows as Record<string, LiveRow> | undefined;
  let changed = false;
  for (const [key, row] of Object.entries(rows ?? {})) {
    if (takeRow(key, row)) {
      changed = true;
    }
  }
  if (changed) {
    bumpPayloadVersion();
  }
};

/** the review's state taken in, where it changed - or, `again`, whatever it
    is (the review was just selected, from what the page carries) */
export const followReview = (again = false): void => {
  const part: Part = liveStore.get()?.reviews[reviewId];
  if (part === undefined) {
    return;
  }
  const was = again || taken?.review !== reviewId ? undefined : taken;
  let changed = false;
  // what moves the page - a build, the reading order, the scope - waits
  // while the reader is using it, and goes in once they pause, unless the
  // reader moved it themselves just now (an amend, a switch). A row's text
  // never waits: an open editor takes it as edits, keeping the cursor
  const hold = was !== undefined && readerBusy() && !movedLately(10_000);
  let held = false;

  // the build: built again since, by the server or an agent - its refs,
  // moved code, links, images. What the page carries is that build already,
  // unless it was built again since the page was
  let built = part.built as LiveBuilt | undefined;
  if (hold && built !== was.built) {
    built = was.built;
    held = true;
  }
  if (built !== undefined && built !== was?.built && (was !== undefined || JSON.stringify(built.shell) !== JSON.stringify(activeReview))) {
    for (const [image, text] of Object.entries(built.images)) {
      putBlock(image, text);
    }
    takeBuilt(built.shell, built.payload);
    for (const editor of liveEditors.values()) {
      editor.refreshMoves();
    }
    changed = true;
  }

  // rows first: chapters and the last chapter name rows the page must have
  const rows = part.rows as Record<string, LiveRow> | undefined;
  if (rows !== undefined && rows !== was?.rows) {
    for (const [key, row] of Object.entries(rows)) {
      if (was?.rows?.[key] !== row && takeRow(key, row)) {
        changed = true;
      }
    }
  }

  let chapters = part.chapters as LiveChapters["chapters"] | undefined;
  let order = part.order as string[] | undefined;
  if (hold && (chapters !== was.chapters || order !== was.order)) {
    chapters = was.chapters as LiveChapters["chapters"] | undefined;
    order = was.order as string[] | undefined;
    held = true;
  }
  if (chapters !== undefined && Array.isArray(order) && (chapters !== was?.chapters || order !== was.order)) {
    takeChapters({ order, chapters });
    changed = true;
  }

  let scope = part.scope as LiveScope | null | undefined;
  if (hold && scope !== was.scope) {
    scope = was.scope as LiveScope | null | undefined;
    held = true;
  }
  if (scope !== was?.scope || (was === undefined && scope !== undefined)) {
    setScopeNow(new Set(scope?.gone ?? []), new Map(Object.entries(scope?.status ?? {})));
    setLiveFiles((scope?.live ?? []).filter((file) => sides[file.path] !== undefined));
    changed = true;
  }

  // a reload or a link reading a commit the page's build didn't have yet
  if (readAskedCommit()) {
    changed = true;
  }

  taken = { review: reviewId, built, chapters, order, rows, scope };
  if (changed) {
    bumpPayloadVersion();
  }
  if (held) {
    clearTimeout(retry);
    retry = setTimeout(() => followReview(), 1_000);
  }
  markTakenIn();
};

let retry: ReturnType<typeof setTimeout> | undefined;

/** which commit the page has taken in, on the root element: nothing to
    see, but what a test (or anyone) can wait on where the page says nothing */
const markTakenIn = (): void => {
  document.documentElement.dataset.head = activeReview.headSha ?? "";
};
markTakenIn();

/** the review in view has had its rows and its scope taken in from the
    server: what the first paint waits for, so it never draws a file the
    change no longer covers (null: a review with no one scope) */
export const rowsTaken = (): boolean => taken?.review === reviewId && taken.rows !== undefined && taken.scope !== undefined;

liveStore.subscribe(() => followReview());

/** a review's state, once the socket has it all */
const stateOf = (id: string, waitMs: number): Promise<Part> =>
  new Promise((resolve) => {
    const whole = (): Part => {
      const part: Part = liveStore.get()?.reviews[id];
      return part?.built !== undefined && part.rows !== undefined && part.chapters !== undefined ? part : undefined;
    };
    const now = whole();
    if (now !== undefined) {
      resolve(now);
      return;
    }
    let stop = (): void => {};
    const timer = setTimeout(() => {
      stop();
      resolve(undefined);
    }, waitMs);
    stop = liveStore.subscribe(() => {
      const part = whole();
      if (part !== undefined) {
        clearTimeout(timer);
        stop();
        resolve(part);
      }
    });
  });

/** a review the page doesn't carry - another PR of a served stack - taken
    from the server's state, with its images: false where it can't be (no
    server, or the server has no such review), which leaves the page as it
    is. The review in view is still watched meanwhile */
export const loadReview = async (key: string): Promise<boolean> => {
  if (reviewLoaded(key)) {
    return true;
  }
  const review = shell.reviews.find((candidate) => candidate.key === key);
  if (server === undefined || review?.reviewId === undefined) {
    return false;
  }
  const id = review.reviewId;
  watchReviews([...new Set([reviewId, id])]);
  const part = await stateOf(id, 30_000);
  if (part === undefined) {
    watchReviews([reviewId]);
    return false;
  }
  const built = part.built as LiveBuilt;
  const block = built.shell.block ?? review.block;
  if (block === undefined) {
    return false;
  }
  for (const [image, text] of Object.entries(built.images)) {
    putBlock(image, text);
  }
  const rows = part.rows as Record<string, LiveRow>;
  const payload: ReviewPayload = {
    ...built.payload,
    groups: groupsOfLive({ order: part.order as string[], chapters: part.chapters as LiveChapters["chapters"] }),
    sides: Object.fromEntries(
      Object.entries(rows).flatMap(([row, { before, after, sha }]) => (before === undefined ? [] : [[row, { before, after: after ?? "", sha: sha ?? "" }]])),
    ),
    stats: Object.fromEntries(Object.entries(rows).map(([row, { added, removed }]) => [row, [added, removed]])),
  };
  putBlock(block, JSON.stringify(payload));
  // the shell entry is the build the state is of
  Object.assign(review, built.shell);
  return true;
};
