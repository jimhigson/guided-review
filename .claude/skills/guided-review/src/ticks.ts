/* What has been read. Served, it is the review's own file - so it survives a
   rebuild into another scratchpad or onto another port, two tabs on the same
   review agree, and the agent can see how far the reading has got. Without a
   server there is nowhere to write, and localStorage keyed by review id is the
   whole of it. */

import { liveEditors } from "./liveEditors.ts";
import { meta, payload, reviewId, server, sides } from "./payload.ts";
import { changeIdOf, hashOf } from "./sinceTicked.ts";
import { makeStore, toast } from "./stores.ts";

// keyed by review: without it every review served on this port - or carried
// in one stack page - would inherit another's ticks
const storageKey = (): string => `guidedReviewTicks:${reviewId}`;

/* A tick is of a diff as it was when it was ticked. ticks.json holds
   {key, sha} for each, the sha an id of that diff - so "changed since read"
   means the diff really is different now, not that it differs from some
   snapshot the reader never saw (a build of the committed head, with the
   reader's uncommitted work on top of it on disk). The id is of the change
   alone - each hunk's lines out and in, not where they sit or what is around
   them (see changeSignature) - so a rebase onto an upstream edit elsewhere in
   the file, or a file rewritten byte for byte, leaves the tick standing. A
   plain key, as older ticks.json files hold, takes the diff as it is the
   first time it is looked at. */
export type TickEntry = string | { key: string; sha: string };

/** what each ticked key was of, when ticked */
const readAs = new Map<string, string>();

/** the change a row shows now - its before side against its after side as
    the disk (or its open editor) has it - by what it changes */
const diffIdOf = (key: string): string | undefined => {
  const now = sidesNow(key);
  return now === undefined ? undefined : changeIdOf(now.before, now.after);
};

/** the id ticks.json held before ids were of the change alone: both sides,
    whole - still what an older tick is compared with, once */
const legacyIdOf = (key: string): string | undefined => {
  const side = sides[key];
  return side === undefined ? undefined : `${hashOf(side.before)}:${liveEditors.get(key)?.sha() ?? side.sha}`;
};

/** the diff a row shows now, both sides - what a tick of it now is of. An
    open editor has the after side as it is on disk; the payload's copy of it
    is only refreshed for files with no editor open */
const sidesNow = (key: string): { before: string; after: string } | undefined => {
  const side = sides[key];
  return side === undefined ? undefined : { before: side.before, after: liveEditors.get(key)?.content() ?? side.after };
};

/** keeps what a tick was of, so that when the file changes again the page
    can show which of its changes were read and which came since. Served
    only: an unserved page never changes under its reader */
const keepTicked = (id: string, key: string): void => {
  const now = sidesNow(key);
  if (server === undefined || now === undefined) {
    return;
  }
  void fetch(`/ticked/save?review=${encodeURIComponent(reviewId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({ id, ...now }),
  }).catch(() => undefined);
};

/** the diff a ticked file was of when ticked, where the server kept it */
export const readTicked = async (key: string): Promise<{ before: string; after: string } | undefined> => {
  const id = readAs.get(key);
  if (server === undefined || id === undefined) {
    return undefined;
  }
  const response = await fetch(`/ticked/read?review=${encodeURIComponent(reviewId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({ id }),
  }).catch(() => undefined);
  return response?.ok === true ? ((await response.json()) as { before: string; after: string }) : undefined;
};

/** ticks as stored: keys, taking each one's read-as id where it has one. A
    file ticked again somewhere else, of another diff, is read as of that */
export const takeEntries = (entries: TickEntry[]): Set<string> => {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === "string") {
      keys.add(entry);
    } else {
      keys.add(entry.key);
      if (readAs.has(entry.key) && readAs.get(entry.key) !== entry.sha) {
        clearChangedSinceRead(entry.key);
      }
      readAs.set(entry.key, entry.sha);
    }
  }
  return keys;
};

/** ticks to store: each key with what it was of - a new tick is of the diff
    as it is now, being ticked */
const entriesOf = (ticked: Set<string>): TickEntry[] => {
  for (const key of [...readAs.keys()]) {
    if (!ticked.has(key)) readAs.delete(key);
  }
  // unticked, a file isn't "read, then changed" any more - just not read
  for (const key of changedSinceRead.get()) {
    if (!ticked.has(key)) clearChangedSinceRead(key);
  }
  return [...ticked].map((key) => {
    const was = readAs.get(key);
    if (was !== undefined) return { key, sha: was };
    const now = diffIdOf(key);
    if (now === undefined) return key;
    readAs.set(key, now);
    keepTicked(now, key);
    return { key, sha: now };
  });
};

const localTicks = (): { ticked: Set<string>; fresh: boolean } => {
  try {
    const stored = localStorage.getItem(storageKey());
    return { ticked: takeEntries(JSON.parse(stored ?? "[]") as TickEntry[]), fresh: stored === null };
  } catch {
    return { ticked: new Set(), fresh: false };
  }
};

/** a review nothing has been ticked in yet starts with its mechanical files
    ticked, when the reader agreed to that - written straight back, so it is
    the review's own state from then on rather than a default reapplied */
const startingTicks = ({ ticked, fresh }: { ticked: Set<string>; fresh: boolean }): Set<string> => {
  if (!fresh || meta.preTickMechanical !== true) {
    return ticked;
  }
  const mechanical = new Set(Object.keys(payload.mechanical ?? {}));
  if (mechanical.size > 0) {
    saveTicks(mechanical);
  }
  return mechanical;
};

/** a served review's ticks as its file has them - asked for before the page
    switches to it, so nothing is ever ticked in a review whose ticks aren't
    in yet (a tick then would be saved over all of them) */
export type ServedTicks = { ticked: TickEntry[]; fresh: boolean };

export const fetchTicks = async (id: string): Promise<ServedTicks> => {
  const response = await fetch(`/ticks?review=${encodeURIComponent(id)}`).catch(() => undefined);
  const read =
    response?.ok === true ?
      ((await response.json().catch(() => ({ ticked: [] }))) as { ticked: TickEntry[]; fresh?: boolean })
    : { ticked: [], fresh: false };
  return { ticked: read.ticked, fresh: read.fresh === true };
};

/** the active review's ticks to start from - fetched here, unless the
    caller fetched them already */
export const loadTicks = async (fetched?: ServedTicks): Promise<Set<string>> => {
  if (server === undefined) {
    return startingTicks(localTicks());
  }
  const read = fetched ?? (await fetchTicks(reviewId));
  // what the file says, as the poll will say it - entries, sha and all - so
  // the first poll sees nothing new and writes nothing back
  lastFromServer = ticksSignature(read.ticked);
  return startingTicks({ ticked: takeEntries(read.ticked), fresh: read.fresh });
};

/** files whose diff changed after they were ticked as read - an agent acting
    on a note, a rebase, another edit - by tick key. They stay ticked: what
    was read is still read, and the diff marks which of its changes came
    since. The row says so, and opens, until it is marked read again */
export const changedSinceRead = makeStore(new Set<string>());

/** asked once a row's sides are up to date with whatever just moved: marks
    it when it was ticked and its diff isn't the one ticked - and unmarks it
    when the diff is back to the one ticked (an edit undone) */
export const markChangedSinceRead = (key: string): void => {
  // a file nobody has read yet changing is no news
  if (!current.has(key)) {
    return;
  }
  const now = diffIdOf(key);
  const was = readAs.get(key);
  // a tick from before ids were of the change alone: the same diff, whole,
  // is the same change - taken from here on by the id it has now
  if (now !== undefined && was !== undefined && !was.startsWith("d1:") && was === legacyIdOf(key)) {
    readAs.set(key, now);
    keepTicked(now, key);
    clearChangedSinceRead(key);
    return;
  }
  if (now !== undefined && was === undefined) {
    // ticked before ticks said what of: take it as of what is here now
    readAs.set(key, now);
  }
  // whether it changed since is the server's call (takeServerChanged)
};

/** when each file was read again here - the server's word on it, asked
    before that landed, is about the read before */
const readHere = new Map<string, number>();

/** which ticked files changed since they were read, as the server judged
    it: what the page draws, and the only place it comes from */
export const takeServerChanged = (keys: readonly string[]): void => {
  const settled = Date.now() - 6_000;
  const next = new Set(keys.filter((key) => current.has(key) && (readHere.get(key) ?? 0) < settled));
  const was = changedSinceRead.get();
  if (next.size !== was.size || [...next].some((key) => !was.has(key))) {
    changedSinceRead.set(next);
  }
};

/** what is read now is the file as it is: its changes since are read too */
export const markReadAgain = (key: string): void => {
  const now = diffIdOf(key);
  if (now === undefined) {
    return;
  }
  readAs.set(key, now);
  readHere.set(key, Date.now());
  keepTicked(now, key);
  clearChangedSinceRead(key);
  saveTicks(current);
};

/** every ticked file checked against the diff it was ticked of - as the page
    loads, when the file may have changed while nobody had it open */
export const checkTickedFiles = (): void => {
  for (const key of current) {
    markChangedSinceRead(key);
  }
};

export const clearChangedSinceRead = (key: string): void => {
  if (changedSinceRead.get().has(key)) {
    changedSinceRead.set(new Set([...changedSinceRead.get()].filter((each) => each !== key)));
  }
};

/** ticks the page has taken from the file, so the poll can tell a change made
    somewhere else from the echo of one made here */
export const adoptTicks = makeStore(new Set<string>());

/** what is ticked right now, for anything outside the app that has to remount
    it - switching commit keeps the same review, and so the same ticks */
let current = new Set<string>();

export const setCurrentTicks = (ticked: Set<string>): void => {
  current = ticked;
};

export const currentTicks = (): Set<string> => current;

export const ticksSignature = (ticked: Iterable<TickEntry>): string =>
  JSON.stringify(
    [...ticked].map((entry) => (typeof entry === "string" ? entry : `${entry.key}\u0000${entry.sha}`)).sort(),
  );

let lastFromServer = "[]";

export const setLastFromServer = (signature: string): void => {
  lastFromServer = signature;
};

export const getLastFromServer = (): string => lastFromServer;

/** while a write is in flight the page is ahead of the file, so the poll must
    not hand it back what it is in the middle of replacing */
let ticksInFlight = 0;
/** the writes waiting to go, by the review they are of. Which review is
    settled as a write is asked for, not as it goes: switching review while
    one waits must not send one review's ticks to the other */
const queuedTicks = new Map<string, TickEntry[]>();

export const ticksAreInFlight = (): boolean => ticksInFlight > 0;

/** how many tick writes have been started - a poll asked before one began
    answers with the file as it was before it, and mustn't be taken */
let ticksWritten = 0;
export const tickWritesStarted = (): number => ticksWritten;

const postTicks = async (forReview: string): Promise<void> => {
  ticksWritten += 1;
  const ticked = queuedTicks.get(forReview) ?? [];
  queuedTicks.delete(forReview);
  const response = await fetch(`/ticks?review=${encodeURIComponent(forReview)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server?.token ?? "" },
    body: JSON.stringify({ ticked }),
  }).catch(() => undefined);
  ticksInFlight -= 1;
  if (response?.ok !== true) {
    toast("Ticks aren't saved yet - the review server isn't answering. They're kept here and saved with the next tick.", "warn");
    return;
  }
  if (forReview === reviewId) {
    lastFromServer = ticksSignature(ticked);
  }
};

/** writes the ticks of `forReview` - the active review, unless said. A page
    still showing a review that has just been switched away from (the next
    one is loading) saves nothing: its ticks are not the new review's */
export const saveTicks = (ticked: Set<string>, forReview: string = reviewId): void => {
  if (forReview !== reviewId) {
    return;
  }
  current = ticked;
  if (server === undefined) {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(entriesOf(ticked)));
    } catch {
      /* storage unavailable - ticks just won't persist */
    }
    return;
  }
  // ticking a whole group is one state change but many clicks are not, so the
  // writes are coalesced rather than one per checkbox
  const first = !queuedTicks.has(forReview);
  queuedTicks.set(forReview, entriesOf(ticked));
  if (first) {
    ticksInFlight += 1;
    setTimeout(() => void postTicks(forReview), 250);
  }
};

export const withMembership = <T,>(set: Set<T>, key: T, member: boolean): Set<T> => {
  const next = new Set(set);
  if (member) {
    next.add(key);
  } else {
    next.delete(key);
  }
  return next;
};
