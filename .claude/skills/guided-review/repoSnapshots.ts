/* The checkout's state, as the server answers the page with it: worked out
 * off the main thread by repoWorker.ts, and kept - so a poll, a page load
 * or the stack bar's counts never wait on git while anything else is asked.
 *
 * A snapshot is at most a second old when a poll is answered from it, and
 * after anything the server itself changed (a save, a commit, a restack, a
 * switch) the next one is worked out after that change, so the page never
 * reads back an older state than its own last write.
 */

import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { type CheckoutNow, type HeldNow, type ReaderShell, type ReviewEdits, type StoreLike } from "./repoRead.ts";
import { type ScopeFile } from "./scopeFiles.ts";
import { type PushState, type ReviewStop } from "./src/ReviewPayload.ts";

export type StoreSnapshot = {
  /** where its head is now - absent where the review follows no head */
  headNow?: string | null;
  /** where its before side should be read from now (RepoReader.baseNow) */
  baseNow: string;
  /** the files its scope covers now - null where it isn't followed */
  scope: ScopeFile[] | null;
  /** its commit bar - only for a review a page has asked about lately */
  stops?: ReviewStop[] | null;
  /** its rows as its page shows them now, by tick key (repoRead.ts rowsOf) */
  rows: string[];
  /** how many of them are ticked, and of those, changed since */
  progress: { ticked: number; total: number; changed: number };
  /** what came into its scope since it was written, and what left */
  news: string[];
  /** what its page is sent of its reading, judged by what has been read
      (readByContent.ts): each of its units and rows read or half, with what
      of each half one was read */
  read?: { ticks: Record<string, true>; marks: Record<string, string> };
  /** what of it is read or not by itself (repoWorker.ts Unit): its leaves,
      its PR's review edits, its rows with no leaves - every PR at once, its
      PRs' commits' */
  units?: string[];
  /** each row's leaves, for a row made of them */
  leafRows?: Record<string, string[]>;
  /** every PR at once: the PR whose store keeps each unit's tick */
  owners?: Record<string, string>;
};

export type RepoSnapshot = {
  editable: { reviewId?: string; reason?: string };
  reviewEdits: ReviewEdits | null;
  checkout: CheckoutNow | null;
  /** git is part-way through a rebase or merge */
  mid: boolean;
  pushes: Record<string, PushState>;
  unpushed: string[];
  holds: HeldNow[];
  stale: string[];
  /** every local branch's head */
  heads: Record<string, string>;
  /** every commit of a PR seen rewritten since the server started, old to
      new (repoWorker.ts followMoves) */
  rewrites: Record<string, string>;
  stores: Record<string, StoreSnapshot>;
  /** when it was worked out, and how long that took */
  at: number;
  tookMs: number;
  /** where a slow one went: each part that took a while, and how long */
  phases?: [string, number][];
  /** the file saying where HEAD is, and what it said - a checkout switched
      since makes the snapshot no answer at all, however young it is */
  headFile: string;
  headText: string;
};

/** what a snapshot is asked to cover: the reviews pages are showing, whose
    commit bars it works out, and the page whose build it reads ticks against */
export type SnapshotAsk = { wanted: string[]; html: string };

/** how long a review counts as being shown after a page last asked about it */
const wantedForMs = 15_000;

export class RepoSnapshots {
  #repo: string;
  #worker: Worker | undefined;
  #shell: { shell: ReaderShell; stores: StoreLike[] } | undefined;
  #seq = 0;
  #waiting = new Map<number, { resolve: (snapshot: RepoSnapshot) => void; reject: (error: Error) => void }>();
  #asked = new Map<number, { resolve: (answer: unknown) => void; reject: (error: Error) => void }>();
  #listeners = new Set<(snapshot: RepoSnapshot, started: number) => void>();
  #current: Promise<RepoSnapshot> | undefined;
  #currentStarted = 0;
  #next: Promise<RepoSnapshot> | undefined;
  #latest: RepoSnapshot | undefined;
  /** when the latest snapshot began to be worked out */
  #latestStarted = 0;
  /** when something last changed that a snapshot begun before it wouldn't show */
  #invalidatedAt = 0;
  #wanted = new Map<string, number>();

  constructor(repo: string) {
    this.#repo = repo;
  }

  #start(): Worker {
    const worker = new Worker(new URL("./repoWorker.ts", import.meta.url), { workerData: { repo: this.#repo } });
    worker.unref();
    worker.on("message", (message: { type: "snapshot" | "answer"; seq: number; snapshot?: RepoSnapshot; answer?: unknown; error?: string }) => {
      if (message.type === "answer") {
        const asker = this.#asked.get(message.seq);
        this.#asked.delete(message.seq);
        if (message.error === undefined) {
          asker?.resolve(message.answer ?? undefined);
        } else {
          asker?.reject(new Error(message.error));
        }
        return;
      }
      const waiter = this.#waiting.get(message.seq);
      this.#waiting.delete(message.seq);
      if (message.snapshot === undefined) {
        waiter?.reject(new Error(message.error ?? "the repo worker failed"));
        return;
      }
      waiter?.resolve(message.snapshot);
    });
    worker.on("error", (error) => {
      console.error(`  reading the checkout failed: ${error.message}`);
    });
    worker.on("exit", () => {
      // a worker that died takes its unanswered asks with it; the next ask
      // starts another
      for (const waiter of [...this.#waiting.values(), ...this.#asked.values()]) {
        waiter.reject(new Error("the repo worker stopped"));
      }
      this.#waiting.clear();
      this.#asked.clear();
      this.#worker = undefined;
    });
    if (this.#shell !== undefined) {
      worker.postMessage({ type: "shell", ...this.#shell });
    }
    return worker;
  }

  /** the page's reviews, as the shell has them now - every snapshot after
      this one reads with them */
  setShell(shell: ReaderShell, stores: StoreLike[]): void {
    this.#shell = { shell, stores };
    this.#worker?.postMessage({ type: "shell", shell, stores });
    this.invalidate();
  }

  /** something changed that the latest snapshot can't show - the server's
      own write - so the next ask waits for one worked out after it */
  invalidate(): void {
    this.#invalidatedAt = performance.now();
  }

  /** reviews a page is reading now: snapshots work out their commit bars */
  want(ids: Iterable<string>): void {
    const now = Date.now();
    for (const id of ids) {
      this.#wanted.set(id, now);
    }
  }

  get latest(): RepoSnapshot | undefined {
    return this.#latest;
  }

  #run(): Promise<RepoSnapshot> {
    this.#worker ??= this.#start();
    const seq = ++this.#seq;
    const started = performance.now();
    const now = Date.now();
    for (const [id, at] of this.#wanted) {
      if (now - at > wantedForMs) {
        this.#wanted.delete(id);
      }
    }
    const ask: SnapshotAsk = { wanted: [...this.#wanted.keys()], html: this.#shell?.shell.html ?? "" };
    this.#worker.postMessage({ type: "refresh", seq, ask });
    return new Promise<RepoSnapshot>((resolve, reject) => {
      this.#waiting.set(seq, { resolve, reject });
    }).then((snapshot) => {
      if (started >= this.#latestStarted) {
        this.#latest = snapshot;
        this.#latestStarted = started;
        for (const listener of this.#listeners) {
          listener(snapshot, started);
        }
      }
      return snapshot;
    });
  }

  /** told of every snapshot newer than the last, as it comes, with when it
      began to be worked out (performance.now) */
  onSnapshot(listener: (snapshot: RepoSnapshot, started: number) => void): void {
    this.#listeners.add(listener);
  }

  /** a question about one review's ticks, answered by the worker, which has
      its rows' sides: `settle` gives every tick that doesn't say what it is
      of the row's id now (repoRead.ts settleTicks), `restamp` moves a tick
      on with the reader's own save (restampOwnSave). In turn with snapshots */
  ask(
    question:
      | { type: "settle"; store: string; entries: unknown[] | null }
      | { type: "restamp"; store: string; key: string; sha: string; was: string; now: string }
      | { type: "untick"; store: string; keys: string[] },
  ): Promise<unknown> {
    this.#worker ??= this.#start();
    const seq = ++this.#seq;
    this.#worker.postMessage({ ...question, seq });
    return new Promise((resolve, reject) => {
      this.#asked.set(seq, { resolve, reject });
    });
  }

  /** a snapshot worked out from now - one at a time; asked while one is
      being worked out, it is the one after that, since what the asker wants
      to see may have happened after the running one looked */
  refresh(): Promise<RepoSnapshot> {
    if (this.#current === undefined) {
      this.#currentStarted = performance.now();
      this.#current = this.#run().finally(() => {
        this.#current = undefined;
      });
      return this.#current;
    }
    this.#next ??= this.#current
      .catch(() => undefined)
      .then(() => {
        this.#next = undefined;
        return this.refresh();
      });
    return this.#next;
  }

  /**
   * the latest snapshot, where it is fresh enough - younger than `maxAgeMs`,
   * begun after the last write, and covering the review asked about - else
   * the next one. `want` is a review a page is showing: snapshots work out
   * its commit bar for a while after
   */
  async fresh(want?: string, maxAgeMs = 1_000): Promise<RepoSnapshot> {
    const newlyWanted = want !== undefined && !this.#wanted.has(want);
    if (want !== undefined) {
      this.#wanted.set(want, Date.now());
    }
    const usable = newlyWanted ? undefined : this.usable(maxAgeMs);
    if (usable !== undefined) {
      return usable;
    }
    // one already being worked out since the last write will do, unless it
    // was asked without this review's commit bar, or began before a switch
    if (this.#current !== undefined && !newlyWanted && this.#currentStarted >= this.#invalidatedAt) {
      const running = await this.#current;
      if (running.headText === RepoSnapshots.#read(running.headFile)) {
        return running;
      }
    }
    return this.refresh();
  }

  /** the latest snapshot, if it can be answered with as it is - younger
      than `maxAgeMs`, begun after the last write, and with HEAD where it
      was: which review the checkout is turns on HEAD alone, and reading it
      is no git at all, so a snapshot from before a switch is never the
      answer. Never waits */
  usable(maxAgeMs = 1_000): RepoSnapshot | undefined {
    const latest = this.#latest;
    return (
        latest !== undefined &&
          this.#latestStarted >= this.#invalidatedAt &&
          Date.now() - latest.at < maxAgeMs &&
          latest.headText === RepoSnapshots.#read(latest.headFile)
      ) ?
        latest
      : undefined;
  }

  /** HEAD is where it was when the snapshot began: what it says of the
      checkout still stands */
  static headStill(snapshot: RepoSnapshot): boolean {
    return snapshot.headText === RepoSnapshots.#read(snapshot.headFile);
  }

  static #read(file: string): string {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  }

  stop(): void {
    void this.#worker?.terminate();
  }
}
