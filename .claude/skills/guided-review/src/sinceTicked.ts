/* which of a ticked file's changes were read, and which came since. A file
   that changes again after it was ticked stays ticked - what was read still
   was - and its diff says, hunk by hunk, which is which: a hunk of the diff
   now that the diff as ticked had too, the same lines taken out and put in,
   was read ("previously ticked"); any other hunk is new, or changed again
   ("changes since ticked"). A hunk is judged by what it does, not where it
   is, so lines moving up or down the file around it change nothing.

   A new file is one hunk from start to end, so judging hunks would call all
   of it new on the first edit: there, the lines themselves are compared -
   each line of it now that the file as ticked didn't have is new. */

import { matchLines } from "./lineDiff.ts";

/** a run of lines taken out of the before side and put into the after one -
    either may be empty. Lines count from 0, ends exclusive */
export type Hunk = { beforeStart: number; beforeEnd: number; afterStart: number; afterEnd: number };

export type SinceTicked = {
  /** the diff's hunks now, each with whether it was there when ticked */
  hunks: (Hunk & { since: boolean })[];
  /** lines of the after side now that the after side as ticked didn't have,
      from 0 - within a hunk "since", the lines that are themselves new */
  newLines: number[];
};

/** the hunks of a before → after diff, in order */
export const hunksOf = (before: readonly string[], after: readonly string[]): Hunk[] => {
  const { aToB, bToA } = matchLines(before, after);
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && aToB[i] === j) {
      i++;
      j++;
      continue;
    }
    const hunk = { beforeStart: i, beforeEnd: i, afterStart: j, afterEnd: j };
    // a hunk ends at the next pair of lines the two sides share
    while ((i < before.length && aToB[i] === -1) || (j < after.length && bToA[j] === -1)) {
      while (i < before.length && aToB[i] === -1) i++;
      while (j < after.length && bToA[j] === -1) j++;
    }
    hunk.beforeEnd = i;
    hunk.afterEnd = j;
    if (hunk.beforeEnd === hunk.beforeStart && hunk.afterEnd === hunk.afterStart) {
      // matched lines out of step - cannot happen with a monotone match, but
      // never loop on it
      i++;
      j++;
      continue;
    }
    hunks.push(hunk);
  }
  return hunks;
};

/** what a hunk does: its lines taken out and put in, not where */
export const signature = (hunk: Hunk, before: readonly string[], after: readonly string[]): string =>
  `${before.slice(hunk.beforeStart, hunk.beforeEnd).join("\n")}\u0000${after.slice(hunk.afterStart, hunk.afterEnd).join("\n")}`;

/** what a diff does, and nothing else: every hunk's lines taken out and put
    in, in order - not where they are, and not the lines around them. Two
    diffs with the same signature are the same change: a file rebased onto
    an upstream edit elsewhere in it (an import rewritten, lines added above)
    is still the change that was read */
export const changeSignature = (before: readonly string[], after: readonly string[]): string =>
  hunksOf(before, after)
    .map((hunk) => signature(hunk, before, after))
    .join("\u0001");

/** the diff now, each hunk marked read or new, against the diff as ticked */
export const sinceTicked = (
  ticked: { before: readonly string[]; after: readonly string[] },
  now: { before: readonly string[]; after: readonly string[] },
): SinceTicked => {
  const { bToA } = matchLines(ticked.after, now.after);
  const newLines = [...bToA.keys()].filter((line) => bToA[line] === -1);
  // as many of each hunk as the ticked diff had: two identical hunks read
  // don't make a third one read
  const read = new Map<string, number>();
  for (const hunk of hunksOf(ticked.before, ticked.after)) {
    const key = signature(hunk, ticked.before, ticked.after);
    read.set(key, (read.get(key) ?? 0) + 1);
  }
  const hunks = hunksOf(now.before, now.after).map((hunk) => {
    const key = signature(hunk, now.before, now.after);
    const left = read.get(key) ?? 0;
    if (left > 0) {
      read.set(key, left - 1);
      return { ...hunk, since: false };
    }
    return { ...hunk, since: true };
  });
  return { hunks, newLines };
};

/** a new file's lines now, in runs: each run new since the tick or not */
export const lineRuns = (lineCount: number, newLines: readonly number[]): { start: number; end: number; since: boolean }[] => {
  const isNew = new Set(newLines);
  const runs: { start: number; end: number; since: boolean }[] = [];
  for (let line = 0; line < lineCount; line++) {
    const since = isNew.has(line);
    const last = runs.at(-1);
    if (last !== undefined && last.since === since && last.end === line) {
      last.end = line + 1;
    } else {
      runs.push({ start: line, end: line + 1, since });
    }
  }
  return runs;
};

/** a quick, stable hash of a side's text - only ever compared with itself */
export const hashOf = (text: string): string => {
  let hash = 5381;
  for (let index = 0; index < text.length; index++) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
};

const linesOfText = (text: string): string[] => text.split(/\r\n|\r|\n/);

/** what a tick is of: the change a row shows, by what it changes (see
    changeSignature) - the page's and the server's the same */
export const changeIdOf = (before: string, after: string): string =>
  `d1:${hashOf(changeSignature(linesOfText(before), linesOfText(after)))}`;
