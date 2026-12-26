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
  readText,
  RepoReader,
  type ReaderShell,
  type RowContext,
  rowsOf,
  scopeNews,
  type StoreLike,
} from "./repoRead.ts";
import { type RepoSnapshot, type SnapshotAsk, type StoreSnapshot } from "./repoSnapshots.ts";
import { matchRewritten } from "./stackEdit.ts";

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

type Global = Omit<RepoSnapshot, "stores" | "at" | "tookMs" | "headFile" | "headText">;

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

const cache: {
  refsKey: string;
  shellVersion: number;
  global: Global | undefined;
  /** per store: what its head and base are now, and its scope */
  perStore: Map<string, Pick<StoreSnapshot, "headNow" | "baseNow" | "scope">>;
  worktreeKey: string;
  /** per store: its stops, and what they were worked out at */
  stops: Map<string, { key: string; stops: StoreSnapshot["stops"] }>;
  /** per store: its ticks judged (repoRead.ts ticksJudged), and what at */
  judged: Map<string, { key: string; half: Record<string, string> }>;
} = { refsKey: "", shellVersion: -1, global: undefined, perStore: new Map(), worktreeKey: "", stops: new Map(), judged: new Map() };

/** what a store's rows are judged against, as the last snapshot read it */
const contextOf = (store: StoreLike): RowContext => {
  const editable = cache.global?.editable ?? reader.editable();
  return {
    onDisk: store.id === editable.reviewId,
    holds: cache.global?.holds ?? reader.holds(),
    scope: cache.perStore.get(store.id)?.scope,
  };
};

/** the keys a ticks file holds, either shape */
const tickedKeys = (file: string): Set<string> =>
  new Set(
    RepoReader.ticksIn(file).flatMap((entry) =>
      typeof entry === "string" ? [entry]
      : typeof entry === "object" && entry !== null && typeof (entry as { key?: unknown }).key === "string" ? [(entry as { key: string }).key]
      : [],
    ),
  );

const snapshot = (ask: SnapshotAsk): RepoSnapshot => {
  const started = performance.now();
  // read commit by commit is the build's to say, and the build may be new
  for (const store of stores) {
    store.perCommit = reader.factsOf(store.id)?.perCommit ?? false;
  }
  // HEAD as it was when this began: what it is asked against afterwards
  const headText = readText(headFile);
  const refsKey = refsNow(headText);
  const refsMoved = refsKey !== cache.refsKey || shellVersion !== cache.shellVersion || cache.global === undefined;
  if (refsMoved) {
    const editable = reader.editable();
    const pushes = reader.pushes();
    const heads = reader.heads();
    followMoves(cache.global?.heads, heads);
    cache.global = {
      editable,
      reviewEdits: reader.reviewEditsAt() ?? null,
      checkout: reader.checkoutNow(editable),
      mid: reader.midOperation(),
      pushes,
      unpushed: RepoReader.unpushedOf(pushes),
      holds: reader.holds(rewrites).map((held) => ({ ...held, sides: reader.heldSides(held) })),
      stale: reader.stale(),
      heads: Object.fromEntries(heads),
      rewrites: Object.fromEntries(rewrites),
    };
    cache.perStore.clear();
    for (const store of stores) {
      const baseNow = reader.baseNow(store);
      cache.perStore.set(store.id, {
        ...(store.headSha === undefined ? {} : { headNow: gitOut(repo, "rev-parse", store.head ?? "HEAD") ?? null }),
        baseNow,
        // the checked-out review's scope is read from disk, below
        scope: store.id === editable.reviewId ? null : (reader.scope(store, false, baseNow) ?? null),
      });
    }
    cache.refsKey = refsKey;
    cache.shellVersion = shellVersion;
  }
  const global = cache.global as Global;
  const onDiskId = global.editable.reviewId;
  const worktreeKey = onDiskId === undefined ? "" : worktreeNow();
  const diskMoved = refsMoved || worktreeKey !== cache.worktreeKey;
  cache.worktreeKey = worktreeKey;
  const onDiskStore = stores.find((store) => store.id === onDiskId);
  if (onDiskStore !== undefined && diskMoved) {
    const at = cache.perStore.get(onDiskStore.id);
    if (at !== undefined) {
      at.scope = reader.scope(onDiskStore, true, at.baseNow) ?? null;
    }
  }
  const wanted = new Set(ask.wanted);
  const htmlStamp = mtimeOf(ask.html);
  const out: Record<string, StoreSnapshot> = {};
  for (const store of stores) {
    const onDisk = store.id === onDiskId;
    const at = cache.perStore.get(store.id) ?? { baseNow: store.baseSha, scope: null };
    // a commit bar only for a review the page is showing - its new commits
    // are the slow part, and no other page asks for them
    let stops: StoreSnapshot["stops"];
    if (wanted.has(store.id)) {
      const key = `${refsKey}|${onDisk ? worktreeKey : ""}`;
      const kept = cache.stops.get(store.id);
      if (kept?.key === key) {
        stops = kept.stops;
      } else {
        stops = reader.stops(store, onDisk) ?? null;
        cache.stops.set(store.id, { key, stops });
      }
    }
    // its ticks judged again whenever what they are judged against moved:
    // the build, the ticks, the refs (commits, kept edits), the disk where
    // the checkout is this review, and where the server reads the review at
    // - which follows a rebase a moment after the refs do (liveReviews.ts)
    const judgedKey = `${htmlStamp}|${mtimeOf(store.ticksFile)}|${refsKey}|${onDisk ? worktreeKey : ""}|${store.baseSha}|${store.headSha ?? ""}`;
    let judged = cache.judged.get(store.id);
    if (judged?.key !== judgedKey) {
      judged = { key: judgedKey, half: reader.ticksJudged(store, contextOf(store)) };
      cache.judged.set(store.id, judged);
    }
    const changed = { changed: Object.keys(judged.half) };
    // its rows, and how many of them are read: a tick of a file no longer
    // in the review is no part of reading it
    const facts = reader.factsOf(store.id);
    const rows = facts === undefined ? [] : rowsOf(facts, at.scope);
    const ticked = tickedKeys(store.ticksFile);
    const done = rows.filter((key) => ticked.has(key));
    const since = new Set(changed.changed);
    out[store.id] = {
      ...at,
      ...(stops === undefined ? {} : { stops }),
      changed: changed.changed,
      half: judged.half,
      rows,
      progress: { ticked: done.length, total: rows.length, changed: done.filter((key) => since.has(key)).length },
      news: facts === undefined || at.scope === null ? [] : scopeNews(facts, at.scope),
    };
  }
  return {
    ...global,
    stores: out,
    at: Date.now(),
    tookMs: Math.round(performance.now() - started),
    headFile,
    headText,
  };
};

type Inbound =
  | { type: "shell"; shell: ReaderShell; stores: StoreLike[] }
  | { type: "refresh"; seq: number; ask: SnapshotAsk }
  | { type: "settle"; seq: number; store: string; entries: unknown[] | null }
  | { type: "restamp"; seq: number; store: string; key: string; sha: string; was: string; now: string };

/** a ticks question about one store, answered off the main thread: the
    rows' sides it needs are the build's, the disk's and git's */
const answer = (message: Exclude<Inbound, { type: "shell" | "refresh" }>): unknown => {
  const store = stores.find((each) => each.id === message.store);
  if (store === undefined) {
    return undefined;
  }
  return message.type === "settle" ?
      reader.settleTicks(store, message.entries, contextOf(store))
    : reader.restampOwnSave(store, message.key, message.sha, message.was, message.now, contextOf(store));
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
