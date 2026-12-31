/* Works out the checkout's state for the server (repoRead.ts), off its main
 * thread: what it takes is dozens of git commands for a stack, and the
 * server must go on answering the page - its notes, its ticks, a switch to
 * another PR - while they run. serve.ts asks for a snapshot (repoSnapshots.ts)
 * and answers the page from the newest one it has.
 *
 * Most of a snapshot is the same as the last one most of the time, so each
 * part is worked out again only when what it is read from moved: the refs
 * (a commit, a rebase, a push, a fetch, held edits) for nearly all of it,
 * the working tree for what the checked-out review reads from disk, the
 * ticks file and the build for what changed since it was ticked.
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import {
  gitOut,
  type HeldNow,
  readText,
  RepoReader,
  type ReaderShell,
  type RowContext,
  rowsOf,
  scopeNews,
  type StoreLike,
} from "./repoRead.ts";
import { type Leaf, rollUp, type RowLeaves, rowsOfLayers, rowsOfLeaves } from "./readTree.ts";
import { judge, judgeByPlace, pathOfKey, type Place, type Reading, type Sides, unreadBy, type Verdict } from "./readByContent.ts";
import { hashOf } from "./src/sinceTicked.ts";
import { type RepoSnapshot, type SnapshotAsk, type StoreSnapshot } from "./repoSnapshots.ts";
import { matchRewritten } from "./stackEdit.ts";
import { type PushState, workingRef, stagedRef } from "./src/ReviewPayload.ts";
import { pushStateOf } from "./reviewAssembly.ts";

const reader = new RepoReader((workerData as { repo: string }).repo);
const repo = reader.repo;
let stores: StoreLike[] = [];
let shellVersion = 0;

const gitPath = (name: string): string => resolve(repo, gitOut(repo, "rev-parse", "--git-path", name) ?? join(".git", name));
const headFile = gitPath("HEAD");
const indexFile = gitPath("index");

const mtimeOf = (path: string): string => {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "-";
  }
};

/** every ref, where HEAD is, and whether git is part-way through something -
    one cheap git command, and what nearly everything else is read from */
const refsNow = (headText: string): string =>
  `${headText}\n${gitOut(repo, "for-each-ref", "--format=%(refname) %(objectname)") ?? ""}\n${reader.midOperation()}`;

/** the working tree as git status sees it, and when each changed file was
    last written - an edit to a file already modified changes no status
    line. Without optional locks: a background read must never hold the
    index lock while the reader runs git themselves */
const worktreeNow = (): string => {
  // not trimmed: the first entry's status starts with a space where the
  // index has no change (" M a.ts"), and its path is after the first three
  let status: string;
  try {
    status = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 512 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    status = "";
  }
  const stamps = status
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => mtimeOf(join(repo, entry.slice(3))));
  return `${status}\n${stamps.join(",")}\n${mtimeOf(indexFile)}`;
};

type Global = Omit<RepoSnapshot, "stores" | "at" | "tookMs" | "phases" | "headFile" | "headText">;

/* every commit of a PR's branch seen rewritten since the server started, old
   to new: as each branch moves - an amend, a rebase, a reword, anywhere -
   the commits it no longer has are matched to what they became. Kept for
   the page to carry what it was reading across the rewrite, and for edits
   kept on a rewritten commit to move with it. The newest thousand */
const rewrites = new Map<string, string>();
const keptRewrites = 1_000;

/** what the branches' moves since the last look rewrote */
const followMoves = (before: Record<string, string> | undefined, now: Map<string, string>): void => {
  if (before === undefined) {
    return;
  }
  for (const branch of reader.layers()) {
    const was = before[branch];
    const is = now.get(branch);
    if (was === undefined || is === undefined || was === is || gitOut(repo, "merge-base", "--is-ancestor", was, is) !== undefined) {
      continue;
    }
    for (const [old, made] of matchRewritten(repo, was, is)) {
      rewrites.delete(old);
      rewrites.set(old, made);
    }
  }
  for (const old of rewrites.keys()) {
    if (rewrites.size <= keptRewrites) {
      break;
    }
    rewrites.delete(old);
  }
};

/* Everything a snapshot works out is kept by what it is worked out from, and
   worked out again only when that moves: a PR's base and head by the refs
   they are read from; its files, commits and leaves by its base and head
   (and the disk, for the one checked out); its push state by its branch and
   the remotes; whether one commit is on another by the two of them, for
   good; its reading by all of those and the ticks. So a checkout moves only
   what HEAD decides - which review is on the disk - and a PR amended moves
   that PR and those it moves, never the rest */

const cache: {
  /** every ref but HEAD, and whether git is part-way through something */
  branchesKey: string;
  headText: string;
  shellVersion: number;
  global: Global | undefined;
  /** per store: what its head and base are now, and its scope - and what at */
  perStore: Map<string, Pick<StoreSnapshot, "headNow" | "baseNow" | "scope">>;
  perStoreKey: Map<string, string>;
  /** the scope of the review on the disk, and what it was read at */
  diskScopeKey: string;
  worktreeKey: string;
  /** per store: its stops, and what they were worked out at */
  stops: Map<string, { key: string; stops: StoreSnapshot["stops"] }>;
  /** per store kept by its leaves: them, and each row's, and what at */
  leaves: Map<string, { key: string } & LeafRows>;
  /** per branch: its push state, and what at */
  pushes: Map<string, { key: string; state: PushState | undefined }>;
  /** per branch: its kept edits, and what at */
  holds: Map<string, { key: string; holds: HeldNow[] }>;
  /** each store's reading, and what it was judged at */
  read: Map<string, { key: string; part: Pick<StoreSnapshot, "read" | "units" | "leafRows" | "owners" | "progress">; judged: Judged }>;
} = {
  branchesKey: "",
  headText: "",
  shellVersion: -1,
  global: undefined,
  perStore: new Map(),
  perStoreKey: new Map(),
  diskScopeKey: "",
  worktreeKey: "",
  stops: new Map(),
  leaves: new Map(),
  pushes: new Map(),
  holds: new Map(),
  read: new Map(),
};

/** what a store's units were judged as: what the every-PR review reads of it */
type Judged = { ticked: Set<string>; half: Record<string, string>; units: Unit[] };

/** whether one commit is on another: a fact about the two, kept for good */
const ancestry = new Map<string, boolean>();

const isAncestor = (older: string, newer: string): boolean => {
  const key = `${older} ${newer}`;
  let known = ancestry.get(key);
  if (known === undefined) {
    known = gitOut(repo, "merge-base", "--is-ancestor", older, newer) !== undefined;
    if (ancestry.size > 20_000) {
      ancestry.clear();
    }
    ancestry.set(key, known);
  }
  return known;
};

/** the refs, as one for-each-ref gives them */
type Refs = ReadonlyMap<string, string>;

/** a ref by the name a store gives it - a branch, a remote's branch, a tag -
    as the refs have it, or the name itself (a sha) */
const shaOfName = (refs: Refs, name: string): string =>
  refs.get(`refs/heads/${name}`) ?? refs.get(`refs/remotes/${name}`) ?? refs.get(name) ?? refs.get(`refs/tags/${name}`) ?? name;

/** the PRs left on an older head of the one below (stackEdit.ts staleAbove),
    from the refs and what is on what */
const staleOf = (refs: Refs, layers: readonly string[]): string[] => {
  const stale: string[] = [];
  for (const [index, branch] of layers.entries()) {
    const below = layers[index - 1];
    const tip = refs.get(`refs/heads/${branch}`);
    if (below === undefined || tip === undefined) {
      continue;
    }
    if (stale.includes(below)) {
      stale.push(branch);
      continue;
    }
    const belowNow = refs.get(`refs/heads/${below}`);
    if (belowNow !== undefined && !isAncestor(belowNow, tip)) {
      stale.push(branch);
    }
  }
  return stale;
};

/** each PR's branch against its remote's copy: worked out again for a branch
    only as it, or a remote, moves */
const pushesOf = (refs: Refs, remotesKey: string): Record<string, PushState> => {
  const pushes: Record<string, PushState> = {};
  for (const review of reader.shellReviews()) {
    if (review.local !== true || review.head === undefined) {
      continue;
    }
    const key = `${refs.get(`refs/heads/${review.head}`) ?? ""}|${remotesKey}`;
    let kept = cache.pushes.get(review.head);
    if (kept?.key !== key) {
      kept = { key, state: pushStateOf(repo, review.head) };
      cache.pushes.set(review.head, kept);
    }
    if (kept.state !== undefined) {
      pushes[review.head] = kept.state;
    }
  }
  return pushes;
};

/** every PR's kept edits: a branch's read again only as they, or it, move */
const holdsOf = (refs: Refs, editsKeyOf: (branch: string) => string): HeldNow[] =>
  reader.layers().flatMap((branch) => {
    const key = `${refs.get(`refs/heads/${branch}`) ?? ""}|${editsKeyOf(branch)}|${rewrites.size}|${[...rewrites].at(-1)?.join(" ") ?? ""}`;
    let kept = cache.holds.get(branch);
    if (kept?.key !== key) {
      kept = { key, holds: reader.holdsOf(branch, rewrites).map((held) => ({ ...held, sides: reader.heldSides(held) })) };
      cache.holds.set(branch, kept);
    }
    return kept.holds;
  });

/** a review's leaves (readTree.ts), each row's - and each row's of its
    commits alone, which is what every PR at once reads of it */
type LeafRows = { leaves: Leaf[]; rows: Map<string, RowLeaves>; commitRows: Map<string, RowLeaves> };

const reviewOf = (store: StoreLike) => reader.shellReviews().find((review) => review.reviewId === store.id);

/** a review whose reading is kept by its leaves: one of a branch against a
    base, read whole - a PR, a layer of a stack. Not one read commit by
    commit, whose rows are its commits' already, nor every PR at once */
const keepsLeaves = (store: StoreLike): boolean => store.baseRef !== undefined && !store.perCommit && reviewOf(store)?.aggregate !== true;

/** every PR at once, read whole: its reading is its PRs', kept by theirs */
const readsLayers = (store: StoreLike): boolean => reviewOf(store)?.aggregate === true && !store.perCommit && stores.some(keepsLeaves);

/** the PRs every PR at once is made of, bottom first */
const layerStores = (): StoreLike[] =>
  reader
    .shellReviews()
    .filter((review) => review.aggregate !== true)
    .flatMap((review) => stores.filter((store) => store.id === review.reviewId && keepsLeaves(store)));

/** a review's leaves as they are now - worked out again only as the refs,
    the disk (its checkout there) or where it is read from move */
const leavesFor = (store: StoreLike): LeafRows => {
  const onDisk = store.id === (cache.global?.editable ?? reader.editable()).reviewId;
  const base = cache.perStore.get(store.id)?.baseNow ?? store.baseSha;
  // by its base and head, and the disk where it is on it - no other ref
  const key = `${onDisk ? `disk|${cache.worktreeKey}|${cache.perStore.get(store.id)?.headNow ?? ""}` : ""}|${base}|${store.headSha ?? ""}|${store.head ?? ""}`;
  const kept = cache.leaves.get(store.id);
  if (kept?.key === key) {
    return kept;
  }
  const leaves = reader.leavesOf(store, base, onDisk);
  const made = {
    key,
    leaves,
    rows: rowsOfLeaves(leaves),
    commitRows: rowsOfLeaves(leaves.filter((leaf) => leaf.stop !== stagedRef && leaf.stop !== workingRef)),
  };
  cache.leaves.set(store.id, made);
  return made;
};

/** each row's leaves, for a review whose reading is kept by leaves - its
    own, or every PR at once's, its PRs' - else undefined */
const rowLeavesFor = (store: StoreLike): Map<string, RowLeaves> | undefined =>
  keepsLeaves(store) ? leavesFor(store).rows
  : readsLayers(store) ? rowsOfLayers(layerStores().map((layer) => leavesFor(layer).commitRows))
  : undefined;

/** what a store's rows are judged against, as the last snapshot read it */
const contextOf = (store: StoreLike): RowContext => {
  const editable = cache.global?.editable ?? reader.editable();
  return {
    onDisk: store.id === editable.reviewId,
    holds: cache.global?.holds ?? reader.holds(),
    scope: cache.perStore.get(store.id)?.scope,
  };
};

/** how long each part of a snapshot took, for the server to say where a
    slow one went */
const phases: [string, number][] = [];
let phaseAt = 0;
const phase = (name: string): void => {
  const now = performance.now();
  const ms = Math.round(now - phaseAt);
  if (ms >= 50) {
    phases.push([name, ms]);
  }
  phaseAt = now;
};

/** for the e2e checks: every snapshot as slow as a big stack's, so what
    must never wait for one is seen not to */
const slowSnapshotMs = Number(process.env.GR_SLOW_SNAPSHOT_MS ?? "0");

const snapshot = (ask: SnapshotAsk): RepoSnapshot => {
  const started = performance.now();
  phases.length = 0;
  phaseAt = started;
  if (slowSnapshotMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slowSnapshotMs);
  }
  // read commit by commit is the build's to say, and the build may be new
  for (const store of stores) {
    store.perCommit = reader.factsOf(store.id)?.perCommit ?? false;
  }
  // HEAD as it was when this began: what it is asked against afterwards
  const headText = readText(headFile);
  const refList = gitOut(repo, "for-each-ref", "--format=%(refname) %(objectname)") ?? "";
  const refs: Refs = new Map(
    refList
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)] as const),
  );
  const mid = reader.midOperation();
  const branchesKey = `${refList}\n${mid}`;
  const shellMoved = shellVersion !== cache.shellVersion || cache.global === undefined;
  const branchesMoved = shellMoved || branchesKey !== cache.branchesKey;
  const headMoved = shellMoved || headText !== cache.headText;
  phase("refs");
  if (branchesMoved || headMoved) {
    const was = cache.global;
    // the branches, from the refs: no git
    const heads = new Map([...refs].flatMap(([name, sha]) => (name.startsWith("refs/heads/") ? [[name.slice("refs/heads/".length), sha] as const] : [])));
    if (branchesMoved) {
      followMoves(was?.heads, heads);
      phase("moves");
    }
    // which review is on the disk, and HEAD - all a checkout moves
    const editable = reader.editable();
    const remotesKey = [...refs].filter(([name]) => name.startsWith("refs/remotes/")).join(";");
    const editsKeyOf = (branch: string): string =>
      [...refs].filter(([name]) => name.startsWith(`refs/guided-review/edits/${branch}/`) || name === `refs/guided-review/hold/${branch}`).join(";");
    const pushes = branchesMoved || was === undefined ? pushesOf(refs, remotesKey) : was.pushes;
    phase("pushes");
    const holds = branchesMoved || was === undefined ? holdsOf(refs, editsKeyOf) : was.holds;
    phase("holds");
    cache.global = {
      editable,
      reviewEdits: reader.reviewEditsAt() ?? null,
      checkout: reader.checkoutNow(editable),
      mid,
      pushes,
      unpushed: RepoReader.unpushedOf(pushes),
      holds,
      stale: branchesMoved || was === undefined ? staleOf(refs, reader.layers()) : was.stale,
      heads: Object.fromEntries(heads),
      rewrites: Object.fromEntries(rewrites),
    };
    phase("checkout, stale");
    for (const store of stores) {
      // each PR's base and head by the refs they are read from, its files by
      // them: one whose refs didn't move keeps what it had
      const headNow = store.headSha === undefined ? undefined : store.head === undefined ? (gitOut(repo, "rev-parse", "HEAD") ?? null) : (refs.get(`refs/heads/${store.head}`) ?? gitOut(repo, "rev-parse", store.head) ?? null);
      const onDisk = store.id === editable.reviewId;
      const key = `${store.baseSha}|${store.baseRef === undefined ? "" : shaOfName(refs, store.baseRef)}|${store.head ?? ""}|${headNow ?? ""}|${onDisk}|${store.perCommit}`;
      if (cache.perStoreKey.get(store.id) === key) {
        continue;
      }
      const baseNow = reader.baseNow(store);
      cache.perStore.set(store.id, {
        ...(headNow === undefined ? {} : { headNow }),
        baseNow,
        // the checked-out review's scope is read from disk, below
        scope: onDisk ? null : (reader.scope(store, false, baseNow) ?? null),
      });
      cache.perStoreKey.set(store.id, key);
    }
    phase("bases, files");
    cache.branchesKey = branchesKey;
    cache.headText = headText;
    cache.shellVersion = shellVersion;
  }
  const global = cache.global as Global;
  const onDiskId = global.editable.reviewId;
  const worktreeKey = onDiskId === undefined ? "" : worktreeNow();
  cache.worktreeKey = worktreeKey;
  const onDiskStore = stores.find((store) => store.id === onDiskId);
  if (onDiskStore !== undefined) {
    // the review on the disk: its files as the disk has them, read again as
    // the disk, or what it is read against, moves
    const diskKey = `${onDiskStore.id}|${cache.perStoreKey.get(onDiskStore.id) ?? ""}|${worktreeKey}`;
    const at = cache.perStore.get(onDiskStore.id);
    if (at !== undefined && (diskKey !== cache.diskScopeKey || at.scope === null)) {
      at.scope = reader.scope(onDiskStore, true, at.baseNow) ?? null;
      cache.diskScopeKey = diskKey;
    }
  }
  phase("disk");
  const wanted = new Set(ask.wanted);
  const htmlStamp = mtimeOf(ask.html);
  const out: Record<string, StoreSnapshot> = {};
  /** what a store's stops are worked out from */
  const stopsKeyOf = (store: StoreLike): string => `${store.baseSha}|${cache.perStore.get(store.id)?.headNow ?? ""}|${store.id === onDiskId ? worktreeKey : ""}`;
  for (const store of stores) {
    const onDisk = store.id === onDiskId;
    const at = cache.perStore.get(store.id) ?? { baseNow: store.baseSha, scope: null };
    // a commit bar only for a review the page is showing - its new commits
    // are the slow part, and no other page asks for them
    let stops: StoreSnapshot["stops"];
    if (wanted.has(store.id)) {
      const key = stopsKeyOf(store);
      const kept = cache.stops.get(store.id);
      if (kept?.key === key) {
        stops = kept.stops;
      } else {
        stops = reader.stops(store, onDisk) ?? null;
        cache.stops.set(store.id, { key, stops });
      }
    }
    // its rows, as its page shows them now - read or not is worked out below
    const facts = reader.factsOf(store.id);
    const rows = facts === undefined ? [] : rowsOf(facts, at.scope);
    out[store.id] = {
      ...at,
      ...(stops === undefined ? {} : { stops }),
      rows,
      progress: { ticked: 0, total: rows.length, changed: 0 },
      news: facts === undefined || at.scope === null ? [] : scopeNews(facts, at.scope),
    };
  }
  phase("stops, rows");
  // what has been read, each review's judged again only as something it is
  // judged by moved: its base, head and files, the disk where it is on it,
  // the kept edits, the build, whether a page is showing it, or the ticks
  const ticksKey = stores.map((store) => mtimeOf(store.ticksFile)).join(",");
  const editsKey = [...refs].filter(([name]) => name.startsWith("refs/guided-review/edits/") || name.startsWith("refs/guided-review/hold/")).join(";");
  const readKeyOf = (store: StoreLike): string =>
    [
      cache.perStoreKey.get(store.id) ?? "",
      store.headSha ?? "",
      store.head === undefined ? "" : (global.heads[store.head] ?? ""),
      store.id === onDiskId ? worktreeKey : "",
      wanted.has(store.id) ? `stops ${stopsKeyOf(store)}` : "",
      JSON.stringify(out[store.id]?.rows ?? []),
      editsKey,
      htmlStamp,
      shellVersion,
      ticksKey,
    ].join("|");
  readByContent(out, wanted, readKeyOf);
  phase("read");
  return {
    ...global,
    stores: out,
    at: Date.now(),
    tookMs: Math.round(performance.now() - started),
    phases: [...phases],
    headFile,
    headText,
  };
};

/* ---- what has been read (readByContent.ts) ------------------------------ */

/** a review's ticks, as what was read and where - read again only as its
    ticks file changes */
const readingsKept = new Map<string, { stamp: string; readings: StoredReading[] }>();

/** a tick as kept: where its sides are, to be read only once they're wanted */
type StoredReading = Omit<Reading, "sides" | "subject"> & { ticksFile: string };

const readingsOf = (store: StoreLike): StoredReading[] => {
  const stamp = mtimeOf(store.ticksFile);
  const kept = readingsKept.get(store.id);
  if (kept?.stamp === stamp) {
    return kept.readings;
  }
  const readings = RepoReader.ticksIn(store.ticksFile).flatMap((entry): StoredReading[] => {
    const { key, sha } = (typeof entry === "object" && entry !== null ? entry : { key: entry }) as { key?: unknown; sha?: unknown };
    return typeof key !== "string" ? [] : [{ id: typeof sha === "string" ? sha : `key:${key}`, key, review: store.id, ticksFile: store.ticksFile }];
  });
  readingsKept.set(store.id, { stamp, readings });
  return readings;
};

/** what each tick was of, both sides - a tick's never changes, so kept */
const sidesKept = new Map<string, Sides | null>();
/** what half diffs were read as, worked out here - by id */
const madeSides = new Map<string, Sides>();

const sidesOfReading = (reading: StoredReading): Sides | undefined => {
  const at = `${reading.ticksFile}\u0000${reading.id}`;
  let sides = sidesKept.get(at);
  if (sides === undefined) {
    sides = RepoReader.keptSides(reading.ticksFile, reading.id) ?? null;
    sidesKept.set(at, sides);
  }
  return sides ?? undefined;
};

/** a tick with its sides and the subject of the commit it was made in */
const fullReadings = (readings: readonly StoredReading[]): Reading[] => {
  const subjects = reader.subjectsOf(readings.flatMap((reading) => RepoReader.commitOfKey(reading.key) ?? []));
  return readings.map((reading) => {
    const commit = RepoReader.commitOfKey(reading.key);
    const subject = commit === undefined ? undefined : subjects.get(commit) || undefined;
    const sides = sidesOfReading(reading);
    return { id: reading.id, key: reading.key, review: reading.review, ...(subject === undefined ? {} : { subject }), ...(sides === undefined ? {} : { sides }) };
  });
};

/** what a tick was of, or a half diff was read as, by its id - wherever kept */
const sidesById = (id: string): Sides | undefined => madeSides.get(id) ?? stores.map((store) => RepoReader.keptSides(store.ticksFile, id)).find((sides) => sides !== undefined);

/** a diff a review shows that is read or not by itself: a leaf (a file's
    change in one stop), a PR's review edits of a file, or a row with no
    leaves under it - and the review whose store a tick of it goes in */
type Unit = { key: string; path: string; from?: string; subject?: string; owner: StoreLike };

/** each review's units, as the last snapshot had them: unticking one looks
    up what reads it here */
const unitsSeen = new Map<string, Map<string, Unit>>();

/** each unit's verdict, by what it is now and the ticks of its file then */
const verdictsKept = new Map<string, Verdict>();

/** every tick of the page's reviews, by the file each is of */
const readingsByPath = (): Map<string, StoredReading[]> => {
  const byPath = new Map<string, StoredReading[]>();
  for (const store of stores) {
    for (const reading of readingsOf(store)) {
      const path = pathOfKey(reading.key);
      byPath.set(path, [...(byPath.get(path) ?? []), reading]);
    }
  }
  return byPath;
};

const candidatesOf = (unit: Unit, byPath: ReadonlyMap<string, StoredReading[]>): StoredReading[] => [
  ...(byPath.get(unit.path) ?? []),
  ...(unit.from === undefined || unit.from === unit.path ? [] : (byPath.get(unit.from) ?? [])),
];

const placeOf = (unit: Unit): Place => ({ key: unit.key, review: unit.owner.id, ...(unit.subject === undefined ? {} : { subject: unit.subject }) });

/** a unit judged by what it is now, against every tick of its file */
const judgeUnit = (unit: Unit, byPath: ReadonlyMap<string, StoredReading[]>): Verdict => {
  const candidates = candidatesOf(unit, byPath);
  if (candidates.length === 0) {
    return { state: "unread" };
  }
  const now = reader.rowNow(unit.owner, unit.key, contextOf(unit.owner));
  if (now !== undefined && candidates.some((reading) => reading.id === now.id)) {
    return { state: "read" };
  }
  const cacheKey = `${unit.owner.id}\u0000${unit.key}\u0000${unit.subject ?? ""}\u0000${now === undefined ? "-" : `${now.id}:${hashOf(now.before)}:${hashOf(now.after)}`}\u0000${candidates.map((reading) => `${reading.review}/${reading.key}/${reading.id}`).join(",")}`;
  const kept = verdictsKept.get(cacheKey);
  if (kept !== undefined) {
    return kept;
  }
  const full = fullReadings(candidates);
  const { verdict } = now === undefined ? judgeByPlace(full, placeOf(unit)) : judge(now, full, placeOf(unit));
  if (verdict.state === "half" && verdict.sides !== undefined) {
    // what of it was read, for its page to mark the rest against
    madeSides.set(verdict.id, verdict.sides);
    RepoReader.keepTicked(unit.owner.ticksFile, verdict.id, verdict.sides);
    if (madeSides.size > 5_000) {
      madeSides.clear();
    }
  }
  if (verdictsKept.size > 50_000) {
    verdictsKept.clear();
  }
  verdictsKept.set(cacheKey, verdict);
  return verdict;
};

/** a review's units: its leaves and its PR's review edits, where its reading
    is kept by leaves, and any of its rows with no leaves under it */
const unitsFor = (store: StoreLike, rows: readonly string[], rowLeaves: ReadonlyMap<string, RowLeaves>, out: Record<string, StoreSnapshot>): Unit[] => {
  const units: Unit[] = [];
  const known = new Set<string>();
  const add = (unit: Unit): void => {
    if (!known.has(unit.key)) {
      known.add(unit.key);
      units.push(unit);
    }
  };
  if (keepsLeaves(store)) {
    const { leaves } = leavesFor(store);
    const subjects = reader.subjectsOf(leaves.flatMap((leaf) => (/^[0-9a-f]{40}$/.test(leaf.stop) ? [leaf.stop] : [])));
    for (const leaf of leaves) {
      const subject = subjects.get(leaf.stop) || undefined;
      add({ key: leaf.key, path: leaf.path, ...(leaf.from === undefined ? {} : { from: leaf.from }), ...(subject === undefined ? {} : { subject }), owner: store });
    }
    const head = reviewOf(store)?.head;
    for (const held of (cache.global?.holds ?? []).filter((each) => each.branch === head)) {
      for (const file of held.files) {
        add({ key: `held:${held.anchor}:${held.branch}:${file.path}`, path: file.path, ...(held.subject === "" ? {} : { subject: held.subject }), owner: store });
      }
    }
  }
  const leafless = rows.filter((row) => (rowLeaves.get(row)?.leaves.length ?? 0) === 0);
  const subjects = reader.subjectsOf(leafless.flatMap((row) => RepoReader.commitOfKey(row) ?? []));
  for (const row of leafless) {
    const from = reader.fromOf(store, row, contextOf(store));
    const commit = RepoReader.commitOfKey(row);
    const subject = commit === undefined ? undefined : subjects.get(commit) || undefined;
    add({ key: row, path: pathOfKey(row), ...(from === undefined ? {} : { from }), ...(subject === undefined ? {} : { subject }), owner: store });
  }
  const addLeaves = (leaves: readonly Leaf[]): void => {
    const leafSubjects = reader.subjectsOf(leaves.flatMap((leaf) => (/^[0-9a-f]{40}$/.test(leaf.stop) ? [leaf.stop] : [])));
    for (const leaf of leaves) {
      const subject = leafSubjects.get(leaf.stop) || undefined;
      add({ key: leaf.key, path: leaf.path, ...(leaf.from === undefined ? {} : { from: leaf.from }), ...(subject === undefined ? {} : { subject }), owner: store });
    }
  };
  // a review of a branch reads every commit of the branch as it is now, too:
  // the page reads a commit remade under it at once (rewrites.ts). One kept
  // by leaves has them once the review follows the branch, a moment later;
  // one written per commit never does - its rows are the build's commits,
  // whatever became of them - so it has the branch's always
  if (store.baseRef !== undefined && reviewOf(store)?.aggregate !== true) {
    const tip = store.head === undefined ? undefined : cache.global?.heads[store.head];
    if (!keepsLeaves(store)) {
      addLeaves(leavesFor(tip === undefined ? store : { ...store, headSha: tip }).leaves);
    } else if (tip !== undefined && tip !== store.headSha) {
      addLeaves(reader.leavesOf({ ...store, headSha: tip }, cache.perStore.get(store.id)?.baseNow ?? store.baseSha, false));
    }
    for (const stop of out[store.id]?.stops ?? []) {
      for (const file of stop.files) {
        add({ key: `${stop.key}:${file.path}`, path: file.path, ...(file.from === undefined ? {} : { from: file.from }), ...(/^[0-9a-f]{40}$/.test(stop.key) && stop.subject !== "" ? { subject: stop.subject } : {}), owner: store });
      }
    }
  }
  return units;
};

/**
 * every review's reading, judged by what has been read (readByContent.ts):
 * each of its units read, half or unread by the ticks of its file in any of
 * the page's reviews, each row by its leaves (readTree.ts) - every PR at
 * once by its PRs' - and how far the review has got
 */
const readByContent = (out: Record<string, StoreSnapshot>, wanted: ReadonlySet<string>, keyOf: (store: StoreLike) => string): void => {
  const byPath = readingsByPath();
  const judged = new Map<string, Judged>();
  /** a review judged as it was, where nothing it is judged by moved */
  const kept = (store: StoreLike, key: string): boolean => {
    const was = cache.read.get(store.id);
    const at = out[store.id];
    if (was?.key !== key || at === undefined) {
      return false;
    }
    Object.assign(at, was.part);
    judged.set(store.id, was.judged);
    return true;
  };
  const keep = (store: StoreLike, key: string): void => {
    const at = out[store.id];
    const made = judged.get(store.id);
    if (at !== undefined && made !== undefined) {
      cache.read.set(store.id, { key, part: { read: at.read, units: at.units, leafRows: at.leafRows, owners: at.owners, progress: at.progress }, judged: made });
    }
  };
  const judgeStore = (store: StoreLike, rowLeaves: ReadonlyMap<string, RowLeaves>): Judged => {
    const units = unitsFor(store, out[store.id]?.rows ?? [], rowLeaves, out);
    const ticked = new Set<string>();
    const half: Record<string, string> = {};
    // the sides of every unit a tick of its file may read, read at once
    reader.prefetchSides(store, units.filter((unit) => candidatesOf(unit, byPath).length > 0).map((unit) => unit.key), contextOf(store));
    for (const unit of units) {
      const verdict = judgeUnit(unit, byPath);
      if (verdict.state !== "unread") {
        ticked.add(unit.key);
      }
      if (verdict.state === "half") {
        half[unit.key] = verdict.id;
      }
    }
    unitsSeen.set(store.id, new Map(units.map((unit) => [unit.key, unit])));
    const made = { ticked, half, units };
    judged.set(store.id, made);
    return made;
  };
  const roll = (store: StoreLike, rowLeaves: ReadonlyMap<string, RowLeaves>, ticked: ReadonlySet<string>, half: Record<string, string>): void => {
    const at = out[store.id];
    if (at === undefined) {
      return;
    }
    const first = rollUp(at.rows, rowLeaves, ticked, half, {});
    // what of each half row has been read, for its page to show what hasn't -
    // for a review a page is showing
    const since =
      wanted.has(store.id) ?
        Object.fromEntries(
          first.halfRows.flatMap((row) => {
            const id = reader.sinceOfRow(store, row, rowLeaves.get(row)?.leaves ?? [], ticked, half, contextOf(store), (_leaf, tick) => sidesById(tick));
            return id === undefined ? [] : [[row, id] as const];
          }),
        )
      : {};
    const read = Object.keys(since).length === 0 ? first : rollUp(at.rows, rowLeaves, ticked, half, since);
    at.read = { ticks: read.ticks, marks: read.marks };
    at.leafRows = Object.fromEntries([...rowLeaves].flatMap(([row, { leaves }]) => (leaves.length === 0 ? [] : [[row, leaves] as const])));
    at.progress = read.progress;
  };
  const keys = new Map(stores.map((store) => [store.id, keyOf(store)]));
  for (const store of stores.filter((each) => !readsLayers(each))) {
    const key = keys.get(store.id) ?? "";
    if (kept(store, key)) {
      continue;
    }
    const rowLeaves = keepsLeaves(store) ? leavesFor(store).rows : new Map<string, RowLeaves>();
    const { ticked, half, units } = judgeStore(store, rowLeaves);
    const at = out[store.id];
    if (at !== undefined) {
      at.units = units.map((unit) => unit.key);
    }
    roll(store, rowLeaves, ticked, half);
    keep(store, key);
  }
  for (const store of stores.filter(readsLayers)) {
    const layers = layerStores();
    // every PR at once: by its own, and each of its PRs'
    const key = [keys.get(store.id) ?? "", ...layers.map((layer) => keys.get(layer.id) ?? "")].join("\n");
    if (kept(store, key)) {
      continue;
    }
    const rowLeaves = rowsOfLayers(layers.map((layer) => leavesFor(layer).commitRows));
    const own = judgeStore(store, rowLeaves);
    const ticked = new Set(own.ticked);
    const half = { ...own.half };
    const owners: Record<string, string> = {};
    for (const layer of layers) {
      const of = judged.get(layer.id);
      for (const unit of of?.units ?? []) {
        // its PRs' commits, and their review edits - not what is only on the disk
        if (unit.key.startsWith(`${stagedRef}:`) || unit.key.startsWith(`${workingRef}:`)) {
          continue;
        }
        owners[unit.key] = layer.id;
        if (of?.ticked.has(unit.key) === true) {
          ticked.add(unit.key);
        }
        const id = of?.half[unit.key];
        if (id !== undefined) {
          half[unit.key] = id;
        }
      }
    }
    const at = out[store.id];
    if (at !== undefined) {
      at.owners = owners;
      at.units = [...Object.keys(owners), ...own.units.map((unit) => unit.key)];
    }
    unitsSeen.set(store.id, new Map([...own.units, ...layers.flatMap((layer) => judged.get(layer.id)?.units ?? [])].map((unit) => [unit.key, unit])));
    roll(store, rowLeaves, ticked, half);
    keep(store, key);
  }
};

/**
 * the ticks to take away for these units of a review to be unread - in any
 * of the page's reviews, wherever they were made: each that reads one, until
 * nothing does (readByContent.ts unreadBy)
 */
const untickUnits = (store: StoreLike, keys: readonly string[]): { review: string; key: string; id: string }[] => {
  const byPath = readingsByPath();
  const seen = unitsSeen.get(store.id);
  const gone = new Map<string, { review: string; key: string; id: string }>();
  for (const key of keys) {
    const unit = seen?.get(key) ?? { key, path: pathOfKey(key), owner: store };
    const candidates = candidatesOf(unit, byPath);
    if (candidates.length === 0) {
      continue;
    }
    const full = fullReadings(candidates);
    const now = reader.rowNow(unit.owner, unit.key, contextOf(unit.owner));
    const away = [...unreadBy(now, full, placeOf(unit)), ...full.filter((reading) => reading.key === key)];
    for (const reading of away) {
      gone.set(`${reading.review}\u0000${reading.key}\u0000${reading.id}`, { review: reading.review, key: reading.key, id: reading.id });
    }
  }
  return [...gone.values()];
};

type Inbound =
  | { type: "shell"; shell: ReaderShell; stores: StoreLike[] }
  | { type: "refresh"; seq: number; ask: SnapshotAsk }
  | { type: "settle"; seq: number; store: string; entries: unknown[] | null }
  | { type: "restamp"; seq: number; store: string; key: string; sha: string; was: string; now: string }
  | { type: "untick"; seq: number; store: string; keys: string[] };

/** a ticks question about one store, answered off the main thread: the
    rows' sides it needs are the build's, the disk's and git's */
const answer = (message: Exclude<Inbound, { type: "shell" | "refresh" }>): unknown => {
  const store = stores.find((each) => each.id === message.store);
  if (store === undefined) {
    return undefined;
  }
  return (
    message.type === "settle" ? reader.settleTicks(store, message.entries, contextOf(store), keepsLeaves(store) ? leavesFor(store).rows : undefined)
    : message.type === "untick" ? untickUnits(store, message.keys)
    : reader.restampOwnSave(store, message.key, message.sha, message.was, message.now, contextOf(store))
  );
};

parentPort?.on("message", (message: Inbound) => {
  if (message.type === "shell") {
    reader.setShell(message.shell);
    stores = message.stores;
    shellVersion += 1;
    return;
  }
  if (message.type !== "refresh") {
    try {
      parentPort?.postMessage({ type: "answer", seq: message.seq, answer: answer(message) ?? null });
    } catch (error) {
      parentPort?.postMessage({ type: "answer", seq: message.seq, error: (error as Error).stack ?? String(error) });
    }
    return;
  }
  try {
    parentPort?.postMessage({ type: "snapshot", seq: message.seq, snapshot: snapshot(message.ask) });
  } catch (error) {
    parentPort?.postMessage({ type: "snapshot", seq: message.seq, error: (error as Error).stack ?? String(error) });
  }
});
