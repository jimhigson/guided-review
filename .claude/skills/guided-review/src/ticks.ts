/* What has been read. Served, it is the server's: the review's ticks file -
   so it survives a rebuild into another scratchpad or onto another port, two
   tabs on the same review agree, and the agent can see how far the reading
   has got - judged there against each row as it is now. It comes over the
   socket (live.ts) as the review's `ticks`, and `marks`: the ticks of a diff
   changed since, half read. The page judges no tick itself; what the reader
   just did shows at once, laid over the server's state until that has it.
   Without a server there is nowhere to write, and localStorage keyed by
   review id is the whole of it - a page that never changes under its reader,
   so nothing in it is ever half read. */

import { act, followLive, liveStore, onLiveOpen, reviewPart } from "./live.ts";
import { meta, payload, reviewId, server, stopRowsWhole } from "./payload.ts";
import { makeStore, payloadVersionStore, toast } from "./stores.ts";

// keyed by review: without it every review served on this port - or carried
// in one stack page - would inherit another's ticks
const storageKey = (): string => `guidedReviewTicks:${reviewId}`;

/* A tick is of a diff as it was when it was ticked: the ticks file holds
   {key, sha} for each, the sha an id of that diff (sinceTicked.ts
   changeIdOf), given by the server as it takes the tick in. A plain key, as
   an agent or an older page writes, takes the diff as it is then. */
export type TickEntry = string | { key: string; sha: string };

/** what is ticked in the review in view, by tick key */
export const tickedStore = makeStore(new Set<string>());

/** files whose diff changed after they were ticked as read - an agent acting
    on a note, a rebase, another edit - by tick key, as the server judged
    them. They stay ticked: what was read is still read, and the diff marks
    which of its changes came since. The row says so, and opens, until it is
    marked read again */
export const changedSinceRead = makeStore(new Set<string>());

/** a tick the reader made that the server hasn't answered yet: shown as
    made meanwhile. `all` is every tick the review has, off */
type Intent = { review: string; keys: string[] | "all"; on: boolean; sent: boolean; gathering?: boolean };
const intents: Intent[] = [];

const sameSet = (left: Set<string>, right: Set<string>): boolean => left.size === right.size && [...left].every((key) => right.has(key));

type ServerTicks = { ticks: Record<string, true> | undefined; marks: Record<string, string> | undefined };

let derivedFrom: (ServerTicks & { review: string; intents: number; rows: number }) | undefined;
let intentsChanged = 0;
/** the review in view's ticks and marks as the server last said them */
let known: (ServerTicks & { review: string }) | undefined;

/** the server's ticks and marks for the review in view, with the reader's
    own not answered yet laid over them - each store set only where it is
    something else, so nothing draws again for a diff that isn't its own */
const derive = (): void => {
  const view = liveStore.get();
  let said: ServerTicks = { ticks: reviewPart(view, "ticks"), marks: reviewPart(view, "marks") };
  if (said.ticks !== undefined && said.marks !== undefined) {
    known = { ...said, review: reviewId };
  } else if (known?.review === reviewId) {
    // not known just now - the server restarted, or is judging them afresh
    // for a page come back - is not none: what the page has stands until they are
    said = known;
  }
  const from = { ...said, review: reviewId, intents: intentsChanged, rows: payloadVersionStore.get() };
  if (derivedFrom !== undefined && from.ticks === derivedFrom.ticks && from.marks === derivedFrom.marks && from.review === derivedFrom.review && from.intents === derivedFrom.intents && from.rows === derivedFrom.rows) {
    return;
  }
  derivedFrom = from;
  const ticked = new Set(Object.keys(said.ticks ?? {}));
  const half = new Set(Object.keys(said.marks ?? {}));
  for (const intent of intents) {
    if (intent.review !== reviewId) {
      continue;
    }
    const keys = intent.keys === "all" ? (intent.on ? [] : [...ticked]) : intent.keys;
    for (const key of keys) {
      if (intent.on) {
        ticked.add(key);
      } else {
        ticked.delete(key);
      }
      // ticked again, a file is read as it is now; unticked, not read at all
      half.delete(key);
    }
  }
  // a file read whole, as it is now, is read in each commit it changes in,
  // and in what is staged and what isn't
  for (const [key, whole] of stopRowsWhole()) {
    if (ticked.has(whole) && !half.has(whole)) {
      ticked.add(key);
      half.delete(key);
    }
  }
  if (!sameSet(ticked, tickedStore.get())) {
    tickedStore.set(ticked);
  }
  if (!sameSet(half, changedSinceRead.get())) {
    changedSinceRead.set(half);
  }
};

/** a tick sent, and kept as made until the server has answered it - by then
    its state, come first, has it. Not sent - the socket was down - it goes
    again once the socket is back */
const send = (intent: Intent): void => {
  intent.sent = true;
  const args = intent.keys === "all" ? { all: true, on: intent.on } : { keys: intent.keys, on: intent.on };
  void act("tick", args, intent.review).then(({ status, result }) => {
    if (status === 0) {
      intent.sent = false;
      return;
    }
    intents.splice(intents.indexOf(intent), 1);
    intentsChanged += 1;
    derive();
    if (status !== 200) {
      toast(`That tick isn't saved: ${(result as { error?: string } | undefined)?.error ?? `the review server answered ${status}`}.`, "warn");
    }
  });
};

if (server !== undefined) {
  followLive(derive);
  // a commit bar's rows come and go with the branch
  payloadVersionStore.subscribe(derive);
  onLiveOpen(() => {
    for (const intent of intents.filter((each) => !each.sent && each.gathering !== true)) {
      send(intent);
    }
  });
}

const localKeys = (): { keys: Set<string>; fresh: boolean } => {
  try {
    const stored = localStorage.getItem(storageKey());
    const entries = JSON.parse(stored ?? "[]") as TickEntry[];
    return { keys: new Set(entries.map((entry) => (typeof entry === "string" ? entry : entry.key))), fresh: stored === null };
  } catch {
    return { keys: new Set(), fresh: false };
  }
};

const writeLocal = (keys: Set<string>): void => {
  try {
    localStorage.setItem(storageKey(), JSON.stringify([...keys]));
  } catch {
    /* storage unavailable - ticks just won't persist */
  }
};

/** the review in view's ticks, taken up again - after a switch. Unserved, a
    review nothing has been ticked in yet starts with its mechanical files
    ticked, when the reader agreed to that (served, the server does that) */
export const followTicks = (): void => {
  if (server !== undefined) {
    derive();
    return;
  }
  const { keys, fresh } = localKeys();
  if (fresh && meta.preTickMechanical === true && Object.keys(payload.mechanical ?? {}).length > 0) {
    const mechanical = new Set(Object.keys(payload.mechanical ?? {}));
    writeLocal(mechanical);
    tickedStore.set(mechanical);
    return;
  }
  tickedStore.set(keys);
};

/** ticks `keys` of the review in view, or unticks them. Ticking one that
    changed since it was read reads it again: what it shows now is read */
export const setTicks = (keys: Iterable<string>, on: boolean): void => {
  const list = [...new Set(keys)];
  if (list.length === 0) {
    return;
  }
  if (server === undefined) {
    const next = new Set(tickedStore.get());
    for (const key of list) {
      if (on) {
        next.add(key);
      } else {
        next.delete(key);
      }
    }
    writeLocal(next);
    tickedStore.set(next);
    return;
  }
  // a whole PR ticked file by file is one tick: whatever is ticked the same
  // way in one go goes as one
  const last = intents.at(-1);
  if (last?.gathering === true && last.review === reviewId && last.on === on && last.keys !== "all") {
    last.keys = [...new Set([...last.keys, ...list])];
  } else {
    const intent: Intent = { review: reviewId, keys: list, on, sent: false, gathering: true };
    intents.push(intent);
    queueMicrotask(() => {
      intent.gathering = false;
      send(intent);
    });
  }
  intentsChanged += 1;
  derive();
};

/** every tick the review in view has, gone */
export const clearAllTicks = (): void => {
  if (server === undefined) {
    writeLocal(new Set());
    tickedStore.set(new Set());
    return;
  }
  const intent: Intent = { review: reviewId, keys: "all", on: false, sent: false };
  intents.push(intent);
  intentsChanged += 1;
  derive();
  send(intent);
};

/** every row of another review of the page ticked, or none - its rows are
    the server's to know. What it said: how many are ticked, of how many */
export const tickWholeReview = async (review: string, on: boolean): Promise<{ ticked: number; total: number } | undefined> => {
  const { status, result } = await act("tick", { all: true, on }, review);
  return status === 200 ? (result as { ticked: number; total: number }) : undefined;
};

/** what is read now is the file as it is: its changes since are read too */
export const markReadAgain = (key: string): void => setTicks([key], true);

/** the diff a file changed since it was read was of when it was ticked,
    where the server kept it - by the id its mark says it was ticked as */
export const tickedSidesOf = async (id: string): Promise<{ before: string; after: string } | undefined> => {
  const { status, result } = await act("ticked-sides", { id });
  return status === 200 ? (result as { before: string; after: string }) : undefined;
};

/** the id a half-read file was ticked as - another one means another tick */
export const markOf = (key: string): string | undefined => reviewPart<Record<string, string>>(liveStore.get(), "marks")?.[key];

export const withMembership = <T,>(set: Set<T>, key: T, member: boolean): Set<T> => {
  const next = new Set(set);
  if (member) {
    next.add(key);
  } else {
    next.delete(key);
  }
  return next;
};
