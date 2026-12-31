/* What has been read is what was read: each tick is of a change to a file -
 * its lines taken out and put in - and of where it was read. Whether a diff
 * shown now is read is judged by what it does, against every tick of its
 * file, never by the commit it is in. So nothing that leaves the change as
 * it was - a rebase, an amend of another file, a reset, a squash, a commit
 * moved to another PR - can make it unread; and a change edited since is
 * mostly read, just its new hunks marked.
 *
 *   read     every hunk of it was read, in one tick or another of its file,
 *            or in a run of them (two commits read, then squashed)
 *   half     some of its hunks were - or none, but it is where a tick of its
 *            file was made (the same commit, found again by its subject):
 *            read, then reworked
 *   unread   neither
 *
 * A new file is one hunk, so it is judged by its lines instead, against
 * what was read of it new. Pure: the worker (repoWorker.ts) hands each diff
 * in with the ticks of its file, and keeps what a half one was read as.
 */

import { matchLines } from "./src/lineDiff.ts";
import { changeIdOf, hashOf, hunksOf, signature } from "./src/sinceTicked.ts";
import { readRuns } from "./readTree.ts";

export type Sides = { before: string; after: string };

/** a tick, as the judging needs it: what was read, and where */
export type Reading = {
  /** the change read (changeIdOf) - for a tick of an image, its key */
  id: string;
  /** where it was read: its tick key, in the review that keeps it */
  key: string;
  review: string;
  /** the subject of the commit it was read in, where it was read in one */
  subject?: string;
  /** both sides, where kept */
  sides?: Sides;
};

/** where a diff is shown now: its tick key, the review it is of, and the
    subject of its commit, where it is a commit's */
export type Place = { key: string; review: string; subject?: string };

export type Verdict =
  | { state: "read" }
  /** what of it was read, as a diff the page marks the rest against - its id,
      and both sides where they are to be kept */
  | { state: "half"; id: string; sides?: Sides }
  | { state: "unread" };

/** a verdict, and the ticks it rests on - which unticking it takes away */
export type Judged = { verdict: Verdict; used: Reading[] };

const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/);

/** the file a tick key is of: `path`, `<stop>:path`, `held:<c>:<b>:path` */
export const pathOfKey = (key: string): string =>
  key.replace(/^held:[0-9a-f]{40}:[^:]+:/, "").replace(/^([0-9a-f]{40}|staged|working|uncommitted):/, "");

/** a tick made where this diff is now: the same key - a commit's or a stop's
    anywhere, a file read whole in the same review - or the same file of a
    commit with the same subject, which is that commit remade */
export const samePlace = (reading: Reading, place: Place): boolean =>
  (reading.key === place.key && (reading.review === place.review || reading.key !== pathOfKey(reading.key))) ||
  (reading.subject !== undefined && reading.subject === place.subject && pathOfKey(reading.key) === pathOfKey(place.key));

/** each hunk's signature, counted - what a diff does. Kept by the sides'
    content: the same text is the same hunks */
const countsKept = new Map<string, Map<string, number>>();
const contentKey = (sides: Sides): string => `${sides.before.length}:${hashOf(sides.before)}:${sides.after.length}:${hashOf(sides.after)}`;

const signatureCounts = (sides: Sides): Map<string, number> => {
  const key = contentKey(sides);
  const kept = countsKept.get(key);
  if (kept !== undefined) {
    return kept;
  }
  const before = linesOf(sides.before);
  const after = linesOf(sides.after);
  const counts = new Map<string, number>();
  for (const hunk of hunksOf(before, after)) {
    const each = signature(hunk, before, after);
    counts.set(each, (counts.get(each) ?? 0) + 1);
  }
  if (countsKept.size > 20_000) {
    countsKept.clear();
  }
  countsKept.set(key, counts);
  return counts;
};

/** what was read of a file, each a diff: every tick kept, and then every run
    of them (readRuns) - only once the ticks alone don't read it all */
type Source = { sides: Sides; used: Reading[] };

const singles = (readings: readonly Reading[]): Source[] =>
  readings.flatMap((reading) => (reading.sides === undefined ? [] : [{ sides: reading.sides, used: [reading] }]));

const runsOf = (readings: readonly Reading[]): Source[] => {
  const kept = readings.flatMap((reading) => (reading.sides === undefined ? [] : [{ id: reading.id, ...reading.sides, reading }]));
  if (kept.length < 2) {
    return [];
  }
  const byId = new Map(kept.map((each) => [each.id, each.reading]));
  return readRuns(kept)
    .filter((run) => run.ids.length > 1)
    .map((run) => ({ sides: { before: run.before, after: run.after }, used: run.ids.flatMap((id) => byId.get(id) ?? []) }));
};

/** the diff now with only the hunks read applied: what of it was read, for
    the page to mark the rest against (sinceTicked) */
const readPart = (now: Sides, read: readonly boolean[]): Sides => {
  const before = linesOf(now.before);
  const after = linesOf(now.after);
  const out: string[] = [];
  let at = 0;
  hunksOf(before, after).forEach((hunk, index) => {
    out.push(...before.slice(at, hunk.beforeStart));
    out.push(...(read[index] === true ? after.slice(hunk.afterStart, hunk.afterEnd) : before.slice(hunk.beforeStart, hunk.beforeEnd)));
    at = hunk.beforeEnd;
  });
  out.push(...before.slice(at));
  return { before: now.before, after: out.join("\n") };
};

/** a modified file (or a deleted one): hunk by hunk, as many of each as one
    source read - two identical hunks read don't make a third one read */
const byHunks = (now: Sides, sources: readonly Source[]): { read: boolean[]; used: Reading[] } => {
  const before = linesOf(now.before);
  const after = linesOf(now.after);
  const hunks = hunksOf(before, after).map((hunk) => signature(hunk, before, after));
  const wanted = new Map<string, number>();
  for (const each of hunks) {
    wanted.set(each, (wanted.get(each) ?? 0) + 1);
  }
  const available = new Map<string, number>();
  const used = new Set<Reading>();
  for (const source of sources) {
    let shares = false;
    for (const [each, count] of signatureCounts(source.sides)) {
      if (wanted.has(each)) {
        shares = true;
        available.set(each, Math.max(available.get(each) ?? 0, count));
      }
    }
    if (shares) {
      for (const reading of source.used) {
        used.add(reading);
      }
    }
  }
  const read = hunks.map((each) => {
    const left = available.get(each) ?? 0;
    if (left > 0) {
      available.set(each, left - 1);
      return true;
    }
    return false;
  });
  return { read, used: [...used] };
};

/** a new file: line by line, against what was read of it new - the source
    leaving fewest of its lines unread - or read of it as it is now, paired
    another way (a file git no longer sees as moved). Not against an edit of
    it: reading an edit is no reading of the lines around it */
const byLines = (now: Sides, sources: readonly Source[]): { fresh: number; total: number; best?: Source; used: Reading[] } => {
  const after = linesOf(now.after);
  let best: { source: Source; fresh: number } | undefined;
  const used = new Set<Reading>();
  for (const source of sources.filter((each) => each.sides.before === "" || each.sides.after === now.after)) {
    const { bToA } = matchLines(linesOf(source.sides.after), after);
    const fresh = bToA.filter((line) => line === -1).length;
    if (fresh < after.length) {
      for (const reading of source.used) {
        used.add(reading);
      }
    }
    if (best === undefined || fresh < best.fresh) {
      best = { source, fresh };
    }
  }
  return { fresh: best?.fresh ?? after.length, total: after.length, best: best?.source, used: [...used] };
};

/**
 * a diff as it is now, judged against every tick of its file (`readings`),
 * and where it is (`place`). `now.id` is its changeIdOf
 */
export const judge = (now: Sides & { id: string }, readings: readonly Reading[], place: Place): Judged => {
  const same = readings.filter((reading) => reading.id === now.id);
  if (same.length > 0) {
    return { verdict: { state: "read" }, used: same };
  }
  const here = readings.filter((reading) => samePlace(reading, place));
  if (now.before === "" && now.after !== "") {
    let lines = byLines(now, singles(readings));
    if (lines.fresh > 0) {
      const withRuns = byLines(now, [...singles(readings), ...runsOf(readings)]);
      lines = withRuns.fresh < lines.fresh ? withRuns : lines;
    }
    if (lines.best !== undefined && lines.fresh === 0) {
      return { verdict: { state: "read" }, used: lines.used };
    }
    if (lines.best !== undefined && lines.fresh < lines.total) {
      const { sides } = lines.best;
      return { verdict: { state: "half", id: changeIdOf(sides.before, sides.after), sides }, used: [...new Set([...lines.used, ...here])] };
    }
  } else {
    let hunks = byHunks(now, singles(readings));
    if (!hunks.read.every(Boolean)) {
      hunks = byHunks(now, [...singles(readings), ...runsOf(readings)]);
    }
    if (hunks.read.length > 0 && hunks.read.every(Boolean)) {
      return { verdict: { state: "read" }, used: hunks.used };
    }
    if (hunks.read.some(Boolean)) {
      const sides = readPart(now, hunks.read);
      return { verdict: { state: "half", id: changeIdOf(sides.before, sides.after), sides }, used: [...new Set([...hunks.used, ...here])] };
    }
  }
  // none of it read as it is - but read here once, then reworked
  const was = [...here].reverse().find((reading) => reading.sides !== undefined) ?? here.at(-1);
  if (was !== undefined) {
    return { verdict: { state: "half", id: was.id }, used: here };
  }
  return { verdict: { state: "unread" }, used: [] };
};

/** a diff with no text to judge (an image): read where it was ticked - the
    same key, or the same file of its commit remade */
export const judgeByPlace = (readings: readonly Reading[], place: Place): Judged => {
  const here = readings.filter((reading) => samePlace(reading, place));
  return here.length > 0 ? { verdict: { state: "read" }, used: here } : { verdict: { state: "unread" }, used: [] };
};

/**
 * the ticks to take away to make a diff unread: those it is read by, again
 * until nothing reads it - one taken away may leave a run of the others
 * reading it. Last of all, every tick of its file
 */
export const unreadBy = (now: (Sides & { id: string }) | undefined, readings: readonly Reading[], place: Place): Reading[] => {
  const gone = new Set<Reading>();
  for (let round = 0; round < 5; round += 1) {
    const left = readings.filter((reading) => !gone.has(reading));
    const { verdict, used } = now === undefined ? judgeByPlace(left, place) : judge(now, left, place);
    if (verdict.state === "unread") {
      return [...gone];
    }
    if (used.length === 0) {
      break;
    }
    for (const reading of used) {
      gone.add(reading);
    }
  }
  return [...readings];
};
