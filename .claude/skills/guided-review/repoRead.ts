/* What the served checkout is now, as the page needs it: which review it is
 * (and so which may save), which branch, every PR's held edits and push
 * state, the PRs left behind the one below, each review's scope and commit
 * bar, and which ticked rows changed since they were ticked.
 *
 * All of it is read from git, and some of it is dozens of git commands - so
 * the server works it out off its main thread (repoWorker.ts) and answers
 * the page from what was last worked out, never waiting on git to answer
 * anything else. The same reader is used on the main thread, synchronously,
 * where a write needs to know the checkout as it is that instant (a save
 * into the checkout, a commit of held edits).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { forkBaseOf } from "./forkPoint.ts";
import { nameOfCommit, pushStateOf, isBehindHere } from "./reviewAssembly.ts";
import { parseNameStatus, type ScopeFile, scopeFiles, untrackedFiles } from "./scopeFiles.ts";
import { becameOn, carryHold, countsBetween, fileAt, holdsOn, onBranch, renamesBetween, staleAbove, subjectOf } from "./stackEdit.ts";
import { isImagePath } from "./src/imagePaths.ts";
import { changeIdOf, hashOf, sinceTicked } from "./src/sinceTicked.ts";
import { type EditIndex, type PushState, type ReviewStop, stagedRef, tickKey, workingRef } from "./src/ReviewPayload.ts";
import { type Leaf, readRuns, type RowLeaves } from "./readTree.ts";

/** a git command's trimmed output, or undefined when it fails */
export const gitOut = (repo: string, ...args: string[]): string | undefined => {
  try {
    return execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 512 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
};

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** a file's text, or empty where there is none */
export const readText = (path: string): string => (existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "");

/** the slice of the page's shell the server routes on */
export type ShellReview = {
  key?: string;
  aggregate?: boolean;
  label: string;
  head?: string;
  reviewId?: string;
  baseSha?: string;
  baseRef?: string;
  headSha?: string;
  block?: string;
  /** read from its branch here - see unpushed() */
  local?: boolean;
  unordered?: boolean;
  /** what the page's build of it was of: where the review has moved since
      (liveReviews.ts follows it with no build), the build's sides are of
      something else, and its rows are read from git instead */
  builtBaseSha?: string;
  builtHeadSha?: string;
};

/** a review's store, as far as reading the repo for it goes */
export type StoreLike = {
  id: string;
  baseSha: string;
  baseRef: string | undefined;
  head: string | undefined;
  headSha: string | undefined;
  /** read commit by commit: its rows are history, and the scope isn't followed */
  perCommit: boolean;
  ticksFile: string;
};

/** what the reader needs of the page: its reviews, and how it was built */
export type ReaderShell = {
  html: string;
  reviews: ShellReview[];
  edits?: EditIndex;
};

export type CheckoutNow = {
  branch: string | null;
  head: string | null;
  editableReviewId: string | null;
  readOnlyReason?: string;
};

export type HeldNow = {
  branch: string;
  anchor: string;
  commit: string;
  short: string;
  subject: string;
  tip: boolean;
  files: { path: string; status: string; from?: string }[];
  /** made on a version of the commit the PR no longer has - rewritten or
      dropped since - and not carried onto what it became: what that is,
      where it is known, and the files where the two edit the same lines */
  stranded?: { rewrittenAs?: string; clash: string[] };
  /** when they were last saved, seconds since the epoch */
  madeAt?: number;
  /** each file as the rows showing it need it: what it was at the commit
      they were made at, and what it is kept as */
  sides?: Record<string, HeldSide>;
};

/** one kept file, both sides, and its lines added and removed */
export type HeldSide = { before: string; after: string; sha: string; added: number; removed: number };

export type ReviewEdits = { branch: string; anchor: string; tip: boolean };

/** what a review's build says about its rows, as far as counting them goes */
export type PayloadFacts = {
  /** every row the reading order writes, by tick key */
  written: string[];
  /** the files it reads whole, and those it leaves out on purpose */
  listed: Set<string>;
  leftOut: Set<string>;
  /** read commit by commit: its rows are history, and the scope isn't followed */
  perCommit: boolean;
  /** authored commit by commit */
  hasCommits: boolean;
};

type PayloadSlice = {
  groups: { commit?: string; live?: boolean; items: { path: string }[] }[];
  leftOut?: string[];
  commits?: unknown[];
};

/**
 * what each of a review's rows is ticked as - its file, and for a review
 * read commit by commit, the commit it is read in. With the change as it is
 * now (scope), the rows its page shows read whole: the reading order's that
 * are still in the change, and any the change gained since it was written,
 * which the page puts in a last chapter (src/stackProgress.ts rowsOf, which
 * an unserved page counts with) - so a PR reads as read, or not, whichever
 * is in view
 */
export const rowsOf = (facts: PayloadFacts, scope: ScopeFile[] | null | undefined): string[] => {
  if (scope === null || scope === undefined || facts.hasCommits) {
    return facts.written;
  }
  const inScope = new Set(scope.map((file) => file.path));
  // as scopeSync.ts places them: no image comes in live
  const gained = scope
    .map((file) => file.path)
    .filter((path) => !facts.listed.has(path) && !facts.leftOut.has(path) && !isImagePath(path));
  return [...new Set([...facts.written.filter((key) => !facts.listed.has(key) || inScope.has(key)), ...gained])];
};

/** what has come into scope since the reading order was written, and what
    in it no longer differs - for the agent watching the server to place */
export const scopeNews = (facts: PayloadFacts, scope: ScopeFile[]): string[] => {
  const inScope = new Set(scope.map((file) => file.path));
  return [
    ...scope
      .filter((file) => !facts.listed.has(file.path) && !facts.leftOut.has(file.path))
      .map(
        (file) =>
          `new in scope: ${file.path} (${file.status}${file.from === undefined ? "" : ` from ${file.from}`}) - not in the reading order`,
      ),
    ...[...facts.listed].filter((path) => !inScope.has(path)).map((path) => `not in the change any more: ${path}`),
  ];
};

/** how much of git's files a reader keeps, in characters: a stack's rows'
    sides at the commits they are of, read again on every snapshot */
const blobsKept = 128 * 1_024 * 1_024;

export class RepoReader {
  repo: string;
  #shell: ReaderShell = { html: "", reviews: [] };
  /** where git keeps what says it is part-way through something - asked
      once, then only looked for on disk */
  #operationPaths: string[] | undefined;

  constructor(repo: string) {
    this.repo = resolve(repo);
  }

  setShell(shell: ReaderShell): void {
    this.#shell = shell;
  }

  get reviews(): ShellReview[] {
    return this.#shell.reviews;
  }

  /** git is part-way through rewriting the branch: a rebase stops at every
      conflict, and the review waits for it to finish rather than rebuilding
      at each step */
  midOperation(): boolean {
    this.#operationPaths ??= ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"].flatMap((name) => {
      const at = gitOut(this.repo, "rev-parse", "--git-path", name);
      return at === undefined ? [] : [resolve(this.repo, at)];
    });
    return this.#operationPaths.some((path) => existsSync(path));
  }

  /** the branch the served checkout is on, or undefined when it is on none */
  checkedOutBranch(): string | undefined {
    const branch = gitOut(this.repo, "rev-parse", "--abbrev-ref", "HEAD");
    return branch === undefined || branch === "HEAD" ? undefined : branch;
  }

  /** the stack's PRs, trunk end first, as their branches - a review of one
      PR is a stack of one */
  /** the page's reviews, in the order its shell has them */
  shellReviews(): readonly ShellReview[] {
    return this.#shell.reviews;
  }

  layers(): string[] {
    return this.#shell.reviews
      .filter((review) => review.aggregate !== true && review.head !== undefined)
      .map((review) => review.head ?? "");
  }

  /**
   * where the checkout is, when it is on a PR's review edits: detached at
   * them, or - before there are any - at one of the PR's own commits. Not
   * while git is part-way through anything, and never on a branch: a branch
   * checked out is edited the ordinary way, its changes left uncommitted
   */
  reviewEditsAt(): ReviewEdits | undefined {
    if (gitOut(this.repo, "symbolic-ref", "-q", "HEAD") !== undefined || this.midOperation()) {
      return undefined;
    }
    const head = gitOut(this.repo, "rev-parse", "HEAD");
    if (head === undefined) {
      return undefined;
    }
    const tipOf = (branch: string): boolean => gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === head;
    const layers = this.layers();
    for (const branch of layers) {
      const held = holdsOn(this.repo, branch).find((each) => each.commit === head);
      if (held !== undefined) {
        return { branch, anchor: held.anchor, tip: gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === held.anchor };
      }
    }
    // a commit of the PR: the edit index knows which PR each commit is from
    const edits = this.#shell.edits;
    const review = this.#shell.reviews.find((candidate) => candidate.key === edits?.commits.find((commit) => commit.sha === head)?.review);
    const branch = review?.head ?? layers.find(tipOf);
    if (branch === undefined || !layers.includes(branch)) {
      return undefined;
    }
    // edits kept at other commits of the PR are theirs: this one starts its own
    return { branch, anchor: head, tip: tipOf(branch) };
  }

  /** the review the served checkout is - the only one allowed to save back,
      and the only one whose files are synced from disk at all. A review with
      no head names no branch to be on (worktree and commit modes review the
      checkout itself), so it is that by definition. One that does name a
      branch has to be on it, even when it is the only review in the page:
      without that a PR served from a checkout of some other branch reads
      that checkout's files over the diff, and saves into them.

      The head is matched by branch name, which holds through new commits,
      rebases and amends - the build records the branch even when it was
      given HEAD or a sha (headBranchOf). A head that is still a bare sha
      matches a checkout that contains it. In a stack every layer below the
      checked-out one is contained in it too, so the nearest wins. Files that
      changed since the build are guarded separately: a save is refused when
      the file on disk isn't what the page last read. */
  editable(): { reviewId?: string; reason?: string } {
    const carried = this.#shell.reviews.filter((review) => review.reviewId !== undefined);
    const [only] = carried;
    if (carried.length === 1 && only?.head === undefined) {
      return { reviewId: only?.reviewId };
    }
    // on a PR's review edits, the checkout is that PR - read whole - only
    // when they follow its last commit; after an earlier one, it is no PR
    const editing = this.reviewEditsAt();
    if (editing !== undefined) {
      const own = carried.find((review) => review.head === editing.branch);
      return own !== undefined && editing.tip ?
          { reviewId: own.reviewId }
        : { reason: `the checkout is on ${editing.branch}'s edits at an earlier commit, ${editing.anchor.slice(0, 7)} - not the PR as a whole` };
    }
    const branch = gitOut(this.repo, "rev-parse", "--abbrev-ref", "HEAD");
    const byName = carried.find((review) => review.head === branch);
    if (byName !== undefined) {
      return { reviewId: byName.reviewId };
    }
    const contained = carried.filter(
      (review) =>
        review.head !== undefined &&
        gitOut(this.repo, "merge-base", "--is-ancestor", review.head, "HEAD") !== undefined,
    );
    const nearest = contained.find((review) =>
      contained.every(
        (other) =>
          other === review ||
          gitOut(this.repo, "merge-base", "--is-ancestor", other.head ?? "", review.head ?? "") !==
            undefined,
      ),
    );
    if (nearest !== undefined) {
      return { reviewId: nearest.reviewId };
    }
    const heads = carried.map((review) => review.head ?? "?").join(", ");
    const at = gitOut(this.repo, "rev-parse", "--short", "HEAD") ?? "?";
    return {
      reason: `the checkout is ${branch === "HEAD" ? "detached" : `on ${branch ?? "?"}`} at ${at}, not ${heads}`,
    };
  }

  /** what the checkout is now, for an open page to notice a switch made
      outside it - none while git is part-way through a rebase or merge, as
      the detached steps of one are no switch */
  checkoutNow(editable: { reviewId?: string; reason?: string } = this.editable()): CheckoutNow | null {
    if (this.midOperation()) {
      return null;
    }
    const { reviewId, reason } = editable;
    return {
      branch: this.checkedOutBranch() ?? null,
      head: gitOut(this.repo, "rev-parse", "HEAD") ?? null,
      editableReviewId: reviewId ?? null,
      // an open page takes a switch in where it is, and says why it can't save
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
    };
  }

  /** each of the page's PRs' branches against its remote's copy */
  pushes(): Record<string, PushState> {
    return Object.fromEntries(
      this.#shell.reviews.flatMap((review) => {
        if (review.local !== true || review.head === undefined) {
          return [];
        }
        const state = pushStateOf(this.repo, review.head);
        return state === undefined ? [] : [[review.head, state] as const];
      }),
    );
  }

  /** the branches of the page's PRs that have commits their remote doesn't */
  static unpushedOf(pushes: Record<string, PushState>): string[] {
    return Object.entries(pushes).flatMap(([branch, state]) => (isBehindHere(state) ? [branch] : []));
  }

  /** every PR's kept edits, one set per commit they were made at, with
      what the page needs to show them. `seen` is what the server saw
      commits rewritten as (matchRewritten), so edits whose commit was
      rewritten are matched to what it became */
  holds(seen: ReadonlyMap<string, string> = new Map()): HeldNow[] {
    return this.layers().flatMap((branch) =>
      holdsOn(this.repo, branch).map((held) => {
        const kept: HeldNow = {
          branch,
          anchor: held.anchor,
          commit: held.commit,
          short: held.anchor.slice(0, 7),
          subject: subjectOf(this.repo, held.anchor),
          tip: gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === held.anchor,
          files: renamesBetween(this.repo, held.anchor, held.commit),
          madeAt: Number(gitOut(this.repo, "log", "-1", "--format=%ct", held.commit) ?? "") || undefined,
        };
        if (gitOut(this.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) === undefined || onBranch(this.repo, held.anchor, branch)) {
          return kept;
        }
        const became = becameOn(this.repo, held.anchor, branch, seen);
        const carried = became === undefined ? undefined : carryHold(this.repo, held, became);
        return {
          ...kept,
          stranded: {
            ...(became === undefined ? {} : { rewrittenAs: became }),
            clash: carried !== undefined && "clash" in carried ? carried.clash : [],
          },
        };
      }),
    );
  }

  /** a set of kept edits' files, both sides: what each was at the commit
      they were made at, and what it is kept as - by the commit holding
      them, which no save changes without making another */
  #heldSides = new Map<string, Record<string, HeldSide>>();

  heldSides(held: HeldNow): Record<string, HeldSide> {
    const key = `${held.anchor} ${held.commit}`;
    const known = this.#heldSides.get(key);
    if (known !== undefined) {
      return known;
    }
    const sides: Record<string, HeldSide> = {};
    for (const file of held.files) {
      const after = file.status === "D" ? "" : fileAt(this.repo, held.commit, file.path);
      const [added, removed] = countsBetween(this.repo, held.anchor, held.commit, file.path);
      sides[file.path] = { before: fileAt(this.repo, held.anchor, file.from ?? file.path), after, sha: sha256(after), added, removed };
    }
    // only the sets kept now: one saved again is another commit
    if (this.#heldSides.size > 200) {
      this.#heldSides.clear();
    }
    this.#heldSides.set(key, sides);
    return sides;
  }

  /** the PRs left on an older head of the one below */
  stale(): string[] {
    return staleAbove(this.repo, this.layers());
  }

  /** every local branch's head, by name */
  heads(): Map<string, string> {
    return new Map(
      (gitOut(this.repo, "for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads") ?? "")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]),
    );
  }

  /** where the review's before side should be read from now: where its head
      left its base ref - which a rebase, or merging the base in, moves; the
      base's old head where the base was rewritten under it (forkPoint.ts) -
      or the base ref itself where there is no head (HEAD, under a working
      tree) */
  baseNow(store: StoreLike): string {
    if (store.baseRef === undefined) {
      return store.baseSha;
    }
    const base =
      store.head === undefined ?
        gitOut(this.repo, "rev-parse", store.baseRef)
      : forkBaseOf(this.repo, store.baseRef, store.head);
    return base === undefined || base === "" ? store.baseSha : base;
  }

  /** the files the review's scope covers now, for the page to show any that
      came into it since the review was written - measured from the current
      base to the disk when the checkout is this review, or to its head */
  scope(store: StoreLike, onDisk: boolean, base: string = this.baseNow(store)): ScopeFile[] | undefined {
    if (store.baseRef === undefined || store.perCommit) {
      return undefined;
    }
    // a PR's files are those since where it leaves its base now: the PR
    // below amended, and this one rebased onto it, moves that - and until the
    // rebuild is in, the build's own base would count the PR below's new
    // work as this one's
    return scopeFiles(this.repo, store.head === undefined ? store.baseSha : base, onDisk ? undefined : store.head);
  }

  /** a commit's stop never changes, so it is worked out once */
  #commitStops = new Map<string, ReviewStop>();

  /**
   * the stops of the review's commit bar now: each commit of the branch
   * since its base, then - when the checkout is this review - what is staged
   * and what is only in the working tree, each listed only while it has
   * something in it. For any review with a base it follows - a PR alone or
   * a layer of a stack, rebuilt as its branch moves or not; a review
   * authored commit by commit has its own bar
   */
  stops(store: StoreLike, onDisk: boolean): ReviewStop[] | undefined {
    if (store.baseRef === undefined || store.perCommit) {
      return undefined;
    }
    const stops: ReviewStop[] = [];
    const range = store.head === undefined ? "" : (gitOut(this.repo, "rev-list", "--reverse", `${store.baseSha}..${store.head}`) ?? "");
    for (const sha of range.split("\n").filter((line) => line !== "")) {
      const known = this.#commitStops.get(sha);
      if (known !== undefined) {
        stops.push(known);
        continue;
      }
      const [short = "", subject = ""] = (gitOut(this.repo, "log", "-1", "--format=%h%x00%s", sha) ?? "").split("\u0000");
      const stop: ReviewStop = {
        key: sha,
        label: short,
        subject,
        refs: { before: nameOfCommit(this.repo, `${sha}^`), after: nameOfCommit(this.repo, sha) },
        files: parseNameStatus(gitOut(this.repo, "show", "--format=", "--name-status", "-M", sha) ?? ""),
      };
      this.#commitStops.set(sha, stop);
      stops.push(stop);
    }
    if (onDisk) {
      // each file's content id, so the page can tell when a stop's files changed
      // without fetching them: the blob staged, or a hash of the disk
      const staged = parseNameStatus(gitOut(this.repo, "diff", "--cached", "--name-status", "-M") ?? "").map(
        (file) => ({ ...file, sha: gitOut(this.repo, "rev-parse", `:${file.path}`) ?? "" }),
      );
      const working = [
        ...parseNameStatus(gitOut(this.repo, "diff", "--name-status", "-M") ?? ""),
        ...untrackedFiles(this.repo),
      ].map((file) => ({ ...file, sha: sha256(readText(join(this.repo, file.path))) }));
      const head = nameOfCommit(this.repo, "HEAD");
      if (staged.length > 0) {
        stops.push({
          key: stagedRef,
          label: "staged",
          subject: "in the index, not committed",
          refs: { before: head, after: { name: "index", sha: "" } },
          files: staged,
        });
      }
      if (working.length > 0) {
        stops.push({
          key: workingRef,
          label: "working",
          subject: "in the working tree, not staged",
          refs: { before: { name: "index", sha: "" }, after: { name: "working tree", sha: "" } },
          files: working,
        });
      }
    }
    return stops;
  }

  #pageText = { mtimeMs: -1, text: "" };
  #payloads = new Map<string, unknown>();

  /** the page as it is on disk now, read once per build of it */
  #html(): string {
    const { mtimeMs } = statSync(this.#shell.html);
    if (mtimeMs !== this.#pageText.mtimeMs) {
      this.#pageText = { mtimeMs, text: readFileSync(this.#shell.html, "utf8") };
      this.#payloads.clear();
    }
    return this.#pageText.text;
  }

  /** one of the page's inert json blocks, parsed - once per build of it */
  payloadOf<Parsed>(block: string): Parsed | undefined {
    const html = this.#html();
    if (this.#payloads.has(block)) {
      return this.#payloads.get(block) as Parsed | undefined;
    }
    const start = html.indexOf(`<script type="application/json" id="${block}">`);
    let parsed: unknown;
    if (start !== -1) {
      const from = html.indexOf(">", start) + 1;
      try {
        parsed = JSON.parse(html.slice(from, html.indexOf("</script>", from)));
      } catch {
        parsed = undefined;
      }
    }
    this.#payloads.set(block, parsed);
    return parsed as Parsed | undefined;
  }

  #facts = new Map<string, PayloadFacts | undefined>();

  /** what a review's build says about its rows - once per build */
  factsOf(storeId: string): PayloadFacts | undefined {
    const review = this.#shell.reviews.find((each) => each.reviewId === storeId);
    if (review?.block === undefined) {
      return undefined;
    }
    const payload = this.payloadOf<PayloadSlice>(review.block);
    const key = `${this.#pageText.mtimeMs}|${review.block}`;
    if (this.#facts.has(key)) {
      return this.#facts.get(key);
    }
    const facts =
      payload === undefined ? undefined : (
        {
          written: payload.groups.flatMap((group) => group.items.map((item) => tickKey(item.path, group.commit))),
          listed: new Set(
            payload.groups
              .filter((group) => group.commit === undefined && group.live !== true)
              .flatMap((group) => group.items.map((item) => item.path)),
          ),
          leftOut: new Set(payload.leftOut ?? []),
          perCommit: payload.groups.some((group) => group.commit !== undefined),
          hasCommits: (payload.commits ?? []).length > 0,
        }
      );
    this.#facts.set(key, facts);
    return facts;
  }

  /** a path inside the repo, or an error - never a traversal or a symlink out */
  resolveInRepo(path: string): string {
    const candidate = resolve(this.repo, path);
    const inside = relative(this.repo, candidate);
    if (inside.startsWith("..") || inside === "") {
      throw new Error(`${path} is outside the repo`);
    }
    return candidate;
  }

  /** a review's ticks file as it is - each a key, or {key, sha} */
  static ticksIn(file: string): unknown[] {
    try {
      const read: unknown = JSON.parse(readText(file) || "[]");
      return Array.isArray(read) ? read : [];
    } catch {
      return [];
    }
  }

  /* ---- what each row's diff is now, and so whether a tick of it still holds

     A tick is of a row's diff as it was when it was ticked: {key, sha} in
     the ticks file, the sha the change's id (changeIdOf - each hunk's lines
     out and in, not where they sit). The server judges every tick, the page
     none: a tick whose row's diff now has another id is half read. What a
     row shows is worked out here, in one place (rowSides), from what the
     server can see - the build, the disk, git, every PR's kept edits - as
     the page shows it. */

  #builtCache = new Map<string, BuiltRows>();

  /** a review's build, as far as its rows' sides go - once per build */
  #built(store: StoreLike): BuiltRows | undefined {
    const review = this.#shell.reviews.find((each) => each.reviewId === store.id);
    if (review?.block === undefined) {
      return undefined;
    }
    const payload = this.payloadOf<{
      sides?: Record<string, { before: string; after: string }>;
      renamedFrom?: Record<string, string>;
      mechanical?: Record<string, string>;
      meta?: { preTickMechanical?: boolean };
    }>(review.block);
    if (payload === undefined) {
      return undefined;
    }
    const key = `${this.#pageText.mtimeMs}|${review.block}`;
    const kept = this.#builtCache.get(key);
    if (kept !== undefined) {
      return kept;
    }
    const built: BuiltRows = {
      sides: payload.sides ?? {},
      renamedFrom: payload.renamedFrom ?? {},
      mechanical: payload.meta?.preTickMechanical === true ? Object.keys(payload.mechanical ?? {}) : [],
    };
    // one build of the page at a time: an older one's rows are gone
    for (const old of [...this.#builtCache.keys()].filter((each) => !each.startsWith(`${this.#pageText.mtimeMs}|`))) {
      this.#builtCache.delete(old);
    }
    this.#builtCache.set(key, built);
    return built;
  }

  /** git's blobs, by `<commit>:<path>` - one of a full sha never changes, so
      is kept, the longest unread let go past `blobsKept` characters */
  #blobs = new Map<string, string>();
  #blobChars = 0;

  /** while sides are only being looked through for what they read
      (prefetchSides): the blobs they would, not kept yet */
  #collecting: Set<string> | undefined;

  static #keptSpec = /^[0-9a-f]{40}\^?:/;

  #keepBlob(spec: string, text: string): void {
    const was = this.#blobs.get(spec);
    if (was !== undefined) {
      // read again: the last to be let go
      this.#blobs.delete(spec);
      this.#blobs.set(spec, was);
      return;
    }
    this.#blobs.set(spec, text);
    this.#blobChars += text.length;
    for (const [oldest, oldText] of this.#blobs) {
      if (this.#blobChars <= blobsKept || oldest === spec) {
        break;
      }
      this.#blobs.delete(oldest);
      this.#blobChars -= oldText.length;
    }
  }

  #blob(spec: string): string {
    const kept = this.#blobs.get(spec);
    if (this.#collecting !== undefined) {
      if (kept === undefined && RepoReader.#keptSpec.test(spec)) {
        this.#collecting.add(spec);
      }
      return kept ?? "";
    }
    if (kept !== undefined) {
      return kept;
    }
    let text: string;
    try {
      text = execFileSync("git", ["show", spec], { cwd: this.repo, encoding: "utf8", maxBuffer: 512 * 1_024 * 1_024, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      text = "";
    }
    if (RepoReader.#keptSpec.test(spec)) {
      this.#keepBlob(spec, text);
    }
    return text;
  }

  /**
   * reads, a few git calls in all, every blob these rows' sides read that
   * isn't kept yet - rather than one `git show` each, which on a stack of
   * dozens of PRs is thousands of them, and minutes, every time the sides
   * are worked out afresh (a checkout switch, a first snapshot)
   */
  prefetchSides(store: StoreLike, keys: Iterable<string>, at: RowContext): void {
    const wanted = new Set<string>();
    this.#collecting = wanted;
    try {
      for (const key of keys) {
        this.rowSides(store, key, at);
      }
    } finally {
      this.#collecting = undefined;
    }
    this.#readBlobs([...wanted]);
  }

  /** blobs by `<commit>:<path>`, read with `git cat-file --batch` and kept -
      one git doesn't have is "", as `git show` failing reads */
  #readBlobs(specs: readonly string[]): void {
    const wanted = specs.filter((spec) => !spec.includes("\n") && !this.#blobs.has(spec));
    for (let start = 0; start < wanted.length; start += 500) {
      const chunk = wanted.slice(start, start + 500);
      let out: Buffer;
      try {
        out = execFileSync("git", ["cat-file", "--batch"], {
          cwd: this.repo,
          input: `${chunk.join("\n")}\n`,
          maxBuffer: 2_048 * 1_024 * 1_024,
          stdio: ["pipe", "pipe", "ignore"],
        });
      } catch {
        return;
      }
      let at = 0;
      for (const spec of chunk) {
        const end = out.indexOf(10, at);
        if (end === -1) {
          return;
        }
        const header = out.toString("utf8", at, end);
        at = end + 1;
        const found = /^[0-9a-f]+ (?<type>\S+) (?<size>\d+)$/.exec(header)?.groups;
        if (found?.type !== undefined && found.size !== undefined) {
          const size = Number(found.size);
          // anything but a file (a submodule, a directory) is git show's to say
          if (found.type === "blob") {
            this.#keepBlob(spec, out.toString("utf8", at, at + size));
          }
          at += size + 1;
        } else if (/ (missing|ambiguous)$/.test(header)) {
          this.#keepBlob(spec, "");
        }
      }
    }
  }

  #disk(path: string): string {
    try {
      return readFileSync(this.resolveInRepo(path), "utf8");
    } catch {
      return "";
    }
  }

  /** what each commit renamed, new path to old - once per commit */
  #renames = new Map<string, Map<string, string>>();

  #renamedIn(sha: string, path: string): string | undefined {
    let renames = this.#renames.get(sha);
    if (renames === undefined) {
      renames = new Map(
        parseNameStatus(gitOut(this.repo, "show", "--format=", "--name-status", "-M", sha) ?? "").flatMap((file) =>
          file.from === undefined ? [] : [[file.path, file.from] as const],
        ),
      );
      this.#renames.set(sha, renames);
    }
    return renames.get(path);
  }

  /**
   * the diff a row shows now, both sides - the one place the server works a
   * row out, to judge a tick of it by. A row is named by its tick key: a
   * file of the review read whole (`path`), of one of its commits
   * (`<sha>:path`), of the commit bar's staged, working or uncommitted stop,
   * or of a PR's review edits (`held:<commit>:<branch>:path`). From the
   * build where it has the row; the disk where the checkout is this review
   * and the row reads it; a PR's kept edits over the rows they were made
   * from, as the page lays them over (heldSync.ts); git for the rest - a
   * file come into the scope since, a commit or stop of the bar, one too
   * long to embed. Undefined for a row with no text to judge (an image).
   * Once rows are the server's state, this is where it reads them
   */
  rowSides(store: StoreLike, key: string, at: RowContext): { before: string; after: string } | undefined {
    const built = this.#built(store);
    // the build's sides of a row, while the review is where it was built: a
    // review followed to a new base or head since (with no build) has rows
    // of something else now, read from git. A commit's row is that commit's
    // whatever the branch does
    const review = this.#shell.reviews.find((each) => each.reviewId === store.id);
    const moved =
      (review?.builtHeadSha !== undefined && store.headSha !== undefined && review.builtHeadSha !== store.headSha) ||
      (review?.builtBaseSha !== undefined && review.builtBaseSha !== store.baseSha);
    const ofCommit = /^[0-9a-f]{40}:/.test(key);
    const builtSides = moved && !ofCommit ? undefined : built?.sides[key];
    const held = /^held:(?<anchor>[0-9a-f]{40}):(?<branch>[^:]+):(?<path>.+)$/.exec(key)?.groups;
    if (held?.anchor !== undefined && held.branch !== undefined && held.path !== undefined) {
      const kept = at.holds.find((each) => each.branch === held.branch && each.anchor === held.anchor);
      return kept === undefined || isImagePath(held.path) ?
          undefined
        : { before: this.#blob(`${held.anchor}:${held.path}`), after: this.#blob(`${kept.commit}:${held.path}`) };
    }
    const stop = /^(?<stop>[0-9a-f]{40}|staged|working|uncommitted):(?<path>.+)$/.exec(key)?.groups;
    if (stop?.stop !== undefined && stop.path !== undefined) {
      const { path } = stop;
      if (isImagePath(path)) {
        return undefined;
      }
      if (stop.stop === stagedRef) {
        return { before: this.#blob(`HEAD:${path}`), after: this.#blob(`:${path}`) };
      }
      if (stop.stop === workingRef) {
        return { before: this.#blob(`:${path}`), after: this.#disk(path) };
      }
      if (stop.stop === "uncommitted") {
        return { before: builtSides?.before ?? this.#blob(`HEAD:${path}`), after: at.onDisk ? this.#disk(path) : (builtSides?.after ?? "") };
      }
      // a commit's row - with its review edits at that commit over it, where it has them
      const kept = at.holds.find((each) => each.anchor === stop.stop && each.stranded === undefined && each.files.some((file) => file.path === path));
      return {
        before: builtSides?.before ?? this.#blob(`${stop.stop}^:${this.#renamedIn(stop.stop, path) ?? path}`),
        after: kept !== undefined ? this.#blob(`${kept.commit}:${path}`) : (builtSides?.after ?? this.#blob(`${stop.stop}:${path}`)),
      };
    }
    // a file of the review read whole
    if (isImagePath(key)) {
      return undefined;
    }
    const from = built?.renamedFrom[key] ?? at.scope?.find((file) => file.path === key)?.from;
    const before = builtSides?.before ?? this.#blob(`${store.baseSha}:${from ?? key}`);
    if (at.onDisk) {
      return { before, after: this.#disk(key) };
    }
    const head = this.#shell.reviews.find((each) => each.reviewId === store.id)?.head;
    const kept = at.holds.find((each) => each.tip && each.stranded === undefined && each.branch === head && each.files.some((file) => file.path === key));
    if (kept !== undefined) {
      return { before, after: this.#blob(`${kept.commit}:${key}`) };
    }
    // by its full sha where known: a blob of one is kept
    return { before, after: builtSides?.after ?? this.#blob(`${store.headSha ?? store.head ?? "HEAD"}:${key}`) };
  }

  /** each row's id, and what it was worked out from: a row that didn't
      change isn't diffed again */
  #ids = new Map<string, { before: string; after: string; id: string }>();

  /** a row's diff now, and its id - what a tick of it now is of */
  rowNow(store: StoreLike, key: string, at: RowContext): { id: string; before: string; after: string } | undefined {
    const sides = this.rowSides(store, key, at);
    if (sides === undefined) {
      return undefined;
    }
    const cacheKey = `${store.id}\u0000${key}`;
    const kept = this.#ids.get(cacheKey);
    if (kept !== undefined && kept.before === sides.before && kept.after === sides.after) {
      return kept;
    }
    const now = { ...sides, id: changeIdOf(sides.before, sides.after) };
    this.#ids.set(cacheKey, now);
    return now;
  }

  /** a tick's id from before ids were of the change alone: both sides whole */
  static legacyIdOf(sides: { before: string; after: string }): string {
    return `${hashOf(sides.before)}:${sha256(sides.after)}`;
  }

  /** where what a tick was of is kept: beside the ticks, by the id's hash */
  static tickedFile(ticksFile: string, id: string): string {
    return join(dirname(ticksFile), "ticked", `${sha256(id)}.json`);
  }

  /** keeps what a tick is of, so that when the row changes again the page can
      show which of its changes were read. The same diff is the same file */
  static keepTicked(ticksFile: string, id: string, sides: { before: string; after: string }): void {
    const file = RepoReader.tickedFile(ticksFile, id);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ before: sides.before, after: sides.after }), "utf8");
    }
  }

  /**
   * the review's ticks, judged against its rows as they are now: each one
   * whose row's diff isn't the one ticked - read, then changed since: half
   * read - by its key, with the id it was ticked as. A tick that doesn't
   * say what it was of yet (settleTicks gives it that), or of a row with no
   * text, is read as it is
   */
  ticksJudged(store: StoreLike, at: RowContext): Record<string, string> {
    const half: Record<string, string> = {};
    const entries = RepoReader.ticksIn(store.ticksFile);
    this.prefetchSides(
      store,
      entries.flatMap((entry) => {
        const { key, sha } = (typeof entry === "object" && entry !== null ? entry : {}) as { key?: unknown; sha?: unknown };
        return typeof key === "string" && typeof sha === "string" ? [key] : [];
      }),
      at,
    );
    for (const entry of entries) {
      const { key, sha } = (typeof entry === "object" && entry !== null ? entry : {}) as { key?: unknown; sha?: unknown };
      if (typeof key !== "string" || typeof sha !== "string") {
        continue;
      }
      const now = this.rowNow(store, key, at);
      if (now === undefined) {
        continue;
      }
      if (now.id === sha) {
        // read as it is: what it is of is kept, for when it changes
        RepoReader.keepTicked(store.ticksFile, sha, now);
      } else if (sha.startsWith("d1:") ? !this.#nothingSince(store.ticksFile, sha, now) : sha !== RepoReader.legacyIdOf(now)) {
        half[key] = sha;
      }
    }
    return half;
  }

  /** whether a diff read as `was` has nothing on it now the page would mark
      as changed since (createDiffEditor.tsx draws it with sinceTicked) */
  static nothingNew(was: { before: string; after: string }, now: { before: string; after: string }): boolean {
    const lines = (text: string): string[] => text.split(/\r\n|\r|\n/);
    const marked = sinceTicked({ before: lines(was.before), after: lines(was.after) }, { before: lines(now.before), after: lines(now.after) });
    // a new file is one hunk: its lines are what is compared, as on the page
    return now.before === "" ? marked.newLines.length === 0 : marked.hunks.every((hunk) => !hunk.since);
  }

  /** whether a tick's diff and the row's now differ in nothing, by key `ticked id\0id now` */
  #readStill = new Map<string, boolean>();

  /**
   * whether a row whose diff isn't the one ticked has nothing on it the page
   * would mark as changed since (createDiffEditor.tsx draws it with
   * sinceTicked): a new file none of whose lines are new to it, a diff
   * every hunk of which was read. The same text paired another way - a move
   * git no longer sees as one, its old side gone - is still what was read.
   * A tick whose diff wasn't kept can't be compared: changed since
   */
  #nothingSince(ticksFile: string, id: string, now: { id: string; before: string; after: string }): boolean {
    const cacheKey = `${ticksFile}\u0000${id}\u0000${now.id}`;
    const known = this.#readStill.get(cacheKey);
    if (known !== undefined) {
      return known;
    }
    let was: { before?: unknown; after?: unknown } | undefined;
    try {
      was = JSON.parse(readFileSync(RepoReader.tickedFile(ticksFile, id), "utf8")) as { before?: unknown; after?: unknown };
    } catch {
      was = undefined;
    }
    const still = typeof was?.before === "string" && typeof was.after === "string" && RepoReader.nothingNew({ before: was.before, after: was.after }, now);
    this.#readStill.set(cacheKey, still);
    return still;
  }

  /**
   * a review's ticks, each saying what it is of: a tick that doesn't yet - a
   * new one, one written as a plain key from outside, one from a ticks file
   * older than ids - is of its row's diff as it is now; one from before ids
   * were of the change alone gets the id of what it was of - the diff as it
   * is now where that is still the same, else the one found again in git
   * (ticksFromHistory). A review nothing has been ticked in (`entries`
   * null) starts with its mechanical files ticked, where the reader agreed
   * to that. A review whose reading is kept by its leaves (readTree.ts,
   * `rows`) has a file read whole - a plain key, written from outside - ticked
   * as each of its leaves. Undefined where there is nothing to write
   */
  settleTicks(store: StoreLike, entries: unknown[] | null, at: RowContext, rows?: ReadonlyMap<string, RowLeaves>): unknown[] | undefined {
    let changed = entries === null;
    const keyOf = (entry: unknown): unknown => (typeof entry === "string" ? entry : typeof entry === "object" && entry !== null ? (entry as { key?: unknown }).key : undefined);
    const shaOf = (entry: unknown): unknown => (typeof entry === "object" && entry !== null ? (entry as { sha?: unknown }).sha : undefined);
    let list: unknown[] = entries ?? this.#built(store)?.mechanical ?? [];
    if (rows !== undefined) {
      // a plain key of a row made of leaves is each of them; the last word
      // on a key stands
      const expanded = list.flatMap((entry) => {
        const key = keyOf(entry);
        const leaves = typeof key === "string" && shaOf(entry) === undefined ? (rows.get(key)?.leaves ?? []) : [];
        return leaves.length === 0 ? [entry] : leaves;
      });
      const last = new Map(expanded.map((entry, index) => [keyOf(entry), index]));
      const deduped = expanded.filter((entry, index) => last.get(keyOf(entry)) === index);
      if (JSON.stringify(deduped) !== JSON.stringify(list)) {
        changed = true;
        list = deduped;
      }
    }
    if (list.length === 0) {
      return undefined;
    }
    // the old ticks of a diff that has moved on since, looked for in git at once
    const moved = list.flatMap((entry) => {
      const key = keyOf(entry);
      const sha = shaOf(entry);
      if (typeof key !== "string" || typeof sha !== "string" || sha.startsWith("d1:")) {
        return [];
      }
      const now = this.rowNow(store, key, at);
      const path = key.replace(/^held:[0-9a-f]{40}:[^:]+:/, "").replace(/^([0-9a-f]{40}|staged|working|uncommitted):/, "");
      const from = this.#built(store)?.renamedFrom[path] ?? at.scope?.find((file) => file.path === path)?.from;
      return now === undefined || sha === RepoReader.legacyIdOf(now) ? [] : [{ key, sha, ...(from === undefined ? {} : { from }) }];
    });
    const found = this.ticksFromHistory(moved);
    this.prefetchSides(store, list.flatMap((entry) => {
      const key = keyOf(entry);
      return typeof key === "string" ? [key] : [];
    }), at);
    const settled = list.map((entry) => {
      const key = keyOf(entry);
      const sha = shaOf(entry);
      if (typeof key !== "string" || (typeof sha === "string" && sha.startsWith("d1:"))) {
        return entry;
      }
      const now = this.rowNow(store, key, at);
      if (now === undefined) {
        return entry;
      }
      if (typeof sha === "string" && sha !== RepoReader.legacyIdOf(now)) {
        const was = found.get(`${key}\u0000${sha}`);
        if (was === undefined) {
          return entry;
        }
        // what it was of kept, so the page can show what changed since
        const id = changeIdOf(was.before, was.after);
        RepoReader.keepTicked(store.ticksFile, id, was);
        changed = true;
        return { key, sha: id };
      }
      RepoReader.keepTicked(store.ticksFile, now.id, now);
      changed = true;
      return { key, sha: now.id };
    });
    return changed ? settled : undefined;
  }

  /** what each old tick was looked for, by `key\0sha`: null where git has
      no such versions, so it is looked for once */
  #fromHistory = new Map<string, { before: string; after: string } | null>();

  /**
   * what old ticks were of, found again in git. An old tick's id is of both
   * sides whole (legacyIdOf: the before side's hashOf, the after side's
   * sha256), and kept nothing of them; the versions of its path any ref or
   * reflog has had are matched against it. One `git log` and one
   * `git cat-file` for them all, however many there are. A tick of text git
   * never had - typed, never committed - isn't found
   */
  ticksFromHistory(ticks: { key: string; sha: string; from?: string }[]): Map<string, { before: string; after: string }> {
    const found = new Map<string, { before: string; after: string }>();
    const pathOf = (key: string): string => key.replace(/^held:[0-9a-f]{40}:[^:]+:/, "").replace(/^([0-9a-f]{40}|staged|working|uncommitted):/, "");
    const wanted = ticks.filter(({ key, sha }) => {
      const kept = this.#fromHistory.get(`${key}\u0000${sha}`);
      if (kept !== undefined) {
        if (kept !== null) {
          found.set(`${key}\u0000${sha}`, kept);
        }
        return false;
      }
      return /^[0-9a-z]+:[0-9a-f]{64}$/.test(sha);
    });
    if (wanted.length === 0) {
      return found;
    }
    // a renamed file's before side was its old path's
    const paths = [...new Set(wanted.flatMap(({ key, from }) => [pathOf(key), ...(from === undefined ? [] : [from])]))];
    // every blob each path has been, in any commit any ref or reflog reaches
    const blobsOf = new Map<string, Set<string>>();
    let listed = "";
    try {
      listed = execFileSync("git", ["log", "--all", "--reflog", "--format=", "--raw", "--no-abbrev", "--no-renames", "--", ...paths], {
        cwd: this.repo,
        encoding: "utf8",
        maxBuffer: 512 * 1_024 * 1_024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      listed = "";
    }
    for (const line of listed.split("\n")) {
      const raw = /^:\d+ \d+ (?<old>[0-9a-f]{40}) (?<now>[0-9a-f]{40}) \S+\t(?<path>.+)$/.exec(line)?.groups;
      if (raw?.path === undefined) {
        continue;
      }
      const blobs = blobsOf.get(raw.path) ?? new Set<string>();
      blobsOf.set(raw.path, blobs);
      for (const blob of [raw.old, raw.now]) {
        if (blob !== undefined && !/^0+$/.test(blob)) {
          blobs.add(blob);
        }
      }
    }
    const ids = [...new Set([...blobsOf.values()].flatMap((blobs) => [...blobs]))];
    const texts = new Map<string, string>();
    if (ids.length > 0) {
      try {
        const out = execFileSync("git", ["cat-file", "--batch"], { cwd: this.repo, input: `${ids.join("\n")}\n`, maxBuffer: 1_024 * 1_024 * 1_024, stdio: ["pipe", "pipe", "ignore"] });
        let at = 0;
        while (at < out.length) {
          const end = out.indexOf(10, at);
          const [id = "", , size] = out.subarray(at, end).toString("utf8").split(" ");
          const length = Number(size);
          if (!Number.isFinite(length)) {
            at = end + 1;
            continue;
          }
          texts.set(id, out.subarray(end + 1, end + 1 + length).toString("utf8"));
          at = end + 1 + length + 1;
        }
      } catch {
        // git couldn't say: nothing is found, and nothing changes
      }
    }
    for (const { key, sha, from } of wanted) {
      const [beforeHash, afterSha] = sha.split(":");
      const blobs = [...(blobsOf.get(pathOf(key)) ?? []), ...(from === undefined ? [] : (blobsOf.get(from) ?? []))];
      const versions = ["", ...blobs.flatMap((blob) => texts.get(blob) ?? [])];
      const after = versions.find((text) => sha256(text) === afterSha);
      const before = versions.find((text) => hashOf(text) === beforeHash);
      const was = after === undefined || before === undefined ? null : { before, after };
      this.#fromHistory.set(`${key}\u0000${sha}`, was);
      if (was !== null) {
        found.set(`${key}\u0000${sha}`, was);
      }
    }
    return found;
  }

  /**
   * the reader's own save of a row they had read as it was: still read -
   * their own edit is no news to them - so its tick moves on to the diff as
   * it is now. `was` and `now` are the row's after side before and after
   * the save; a row already changed since it was read stays so. The id the
   * tick has now, where it moved
   */
  restampOwnSave(store: StoreLike, key: string, sha: string, was: string, now: string, at: RowContext): string | undefined {
    const sides = this.rowSides(store, key, at);
    if (sides === undefined || was === now || changeIdOf(sides.before, was) !== sha) {
      return undefined;
    }
    const id = changeIdOf(sides.before, now);
    RepoReader.keepTicked(store.ticksFile, id, { before: sides.before, after: now });
    return id;
  }

  /* ---- the leaves: each file's change in each stop (readTree.ts) -------- */

  /** the file a tick key is of: `path`, `<stop>:path`, `held:<c>:<b>:path` */
  static pathOfKey(key: string): string {
    return key.replace(/^held:[0-9a-f]{40}:[^:]+:/, "").replace(/^([0-9a-f]{40}|staged|working|uncommitted):/, "");
  }

  /** each commit of a range and the files it changes, oldest first - one
      `git log` for the lot, and a range's never changes, so it is kept */
  #rangeFiles = new Map<string, { sha: string; files: ScopeFile[] }[]>();

  #commitFiles(base: string, head: string): { sha: string; files: ScopeFile[] }[] {
    const range = `${base}..${head}`;
    const kept = this.#rangeFiles.get(range);
    if (kept !== undefined) {
      return kept;
    }
    const commits: { sha: string; files: ScopeFile[] }[] = [];
    const listed = gitOut(this.repo, "log", "--reverse", "--no-merges", "--format=%x00%H", "--name-status", "-M", range) ?? "";
    for (const part of listed.split("\u0000").slice(1)) {
      const [sha = "", ...lines] = part.split("\n");
      if (/^[0-9a-f]{40}$/.test(sha)) {
        commits.push({ sha, files: parseNameStatus(lines.join("\n")) });
      }
    }
    // only a range between full shas is the same range for good
    if (/^[0-9a-f]{40}\.\.[0-9a-f]{40}$/.test(range)) {
      if (this.#rangeFiles.size > 200) {
        this.#rangeFiles.clear();
      }
      this.#rangeFiles.set(range, commits);
    }
    return commits;
  }

  /**
   * a review's leaves, in the order its stops come: each commit from `base`
   * to its head, then - its checkout on the disk - what is staged and what
   * is only in the working tree. Owned by the review: its store keeps their
   * ticks
   */
  leavesOf(store: StoreLike, base: string, onDisk: boolean): Leaf[] {
    const head = store.headSha ?? gitOut(this.repo, "rev-parse", store.head ?? "HEAD")?.trim();
    const baseSha = gitOut(this.repo, "rev-parse", base)?.trim() ?? base;
    const leaves: Leaf[] = [];
    const add = (stop: string, files: readonly ScopeFile[]): void => {
      for (const file of files) {
        leaves.push({ key: tickKey(file.path, stop), stop, path: file.path, ...(file.from === undefined ? {} : { from: file.from }), owner: store.id });
      }
    };
    if (head !== undefined && head !== "") {
      for (const { sha, files } of this.#commitFiles(baseSha, head)) {
        add(sha, files);
      }
    }
    if (onDisk) {
      add(stagedRef, parseNameStatus(gitOut(this.repo, "diff", "--cached", "--name-status", "-M") ?? ""));
      add(workingRef, [...parseNameStatus(gitOut(this.repo, "diff", "--name-status", "-M") ?? ""), ...untrackedFiles(this.repo)]);
    }
    return leaves;
  }

  /** what of a half row has been read, by the id it is kept as: the row's
      before side, and its file as the leaves read from the start leave it */
  #since = new Map<string, string>();

  /**
   * what of a half row has been read: its file as the leaves read from the
   * start leave it - and then, a leaf read and changed since, as that was
   * read (`sidesOf` its tick). A row whose first leaf is read and changed
   * since - a file read, then rebased - is as it was read, both sides, so
   * its diff marks just what changed since
   */
  sinceOfRow(
    store: StoreLike,
    row: string,
    leaves: readonly string[],
    ticked: ReadonlySet<string>,
    half: Readonly<Record<string, string>>,
    at: RowContext,
    sidesOf: (key: string, id: string) => { before: string; after: string } | undefined = (_key, id) => RepoReader.keptSides(store.ticksFile, id),
  ): string | undefined {
    const now = this.rowNow(store, row, at);
    if (now === undefined) {
      return undefined;
    }
    let before = now.before;
    let after = now.before;
    const read: string[] = [];
    for (const key of leaves) {
      if (!ticked.has(key)) {
        break;
      }
      const halfId = half[key];
      if (halfId !== undefined) {
        const was = sidesOf(key, halfId);
        if (was !== undefined) {
          if (read.length === 0) {
            before = was.before;
          }
          after = was.after;
          read.push(`${key}~${halfId}`);
        }
        break;
      }
      const leaf = this.rowNow(store, key, at);
      if (leaf === undefined) {
        break;
      }
      after = leaf.after;
      read.push(`${key}=${leaf.id}`);
    }
    const cacheKey = `${store.id}\u0000${row}\u0000${now.id}\u0000${read.join(",")}`;
    const kept = this.#since.get(cacheKey);
    if (kept !== undefined) {
      return kept;
    }
    const id = changeIdOf(before, after);
    RepoReader.keepTicked(store.ticksFile, id, { before, after });
    if (this.#since.size > 5_000) {
      this.#since.clear();
    }
    this.#since.set(cacheKey, id);
    return id;
  }

  /** each leaf looked at for being read through other ticks, by `store\0key`:
      its id then, and the other ticks' - looked at again only once either is
      something else, so one the reader unticks stays unticked */
  #lookedAt = new Map<string, string>();

  /**
   * the leaves of a review read already, though not ticked as themselves -
   * or ticked, and changed since - by what the file's ticks were of, alone
   * or in runs (readTree.ts readRuns), judged as the page marks what changed
   * since (nothingNew): a commit made of staged and working edits that were
   * read, two read commits squashed into one, a fixup folded in, a file git
   * stops pairing with its old name.
   * Each looked at as it comes, as it changes and as the file's other ticks
   * do - never by its own tick, so unticking it holds. Their ticks, to be kept
   */
  readElsewhere(
    store: StoreLike,
    leaves: readonly Leaf[],
    ticked: ReadonlySet<string>,
    half: Readonly<Record<string, string>>,
    ticksOfPath: (path: string) => { key: string; ticksFile: string; id: string }[],
    at: RowContext,
  ): { key: string; sha: string }[] {
    const found: { key: string; sha: string }[] = [];
    // the leaves another tick of their file may read: only those are looked at
    const looking = leaves.flatMap((leaf) => {
      if (ticked.has(leaf.key) && half[leaf.key] === undefined) {
        return [];
      }
      const ofFile = [...ticksOfPath(leaf.path), ...(leaf.from === undefined ? [] : ticksOfPath(leaf.from))];
      const others = ofFile.filter((tick) => tick.key !== leaf.key);
      return others.length === 0 ? [] : [{ leaf, ofFile, others }];
    });
    this.prefetchSides(store, looking.map(({ leaf }) => leaf.key), at);
    for (const { leaf, ofFile, others } of looking) {
      const now = this.rowNow(store, leaf.key, at);
      const seen = `${store.id}\u0000${leaf.key}`;
      const looked = `${now?.id ?? ""}|${others.map((tick) => tick.id).sort().join(",")}`;
      if (now === undefined || this.#lookedAt.get(seen) === looked) {
        continue;
      }
      if (this.#lookedAt.size > 20_000) {
        this.#lookedAt.clear();
      }
      this.#lookedAt.set(seen, looked);
      // its own tick, where it has one, is a part of what was read too
      const kept = ofFile.flatMap(({ ticksFile, id }) => {
        const sides = RepoReader.keptSides(ticksFile, id);
        return sides === undefined ? [] : [{ id, ...sides }];
      });
      if (kept.some((tick) => tick.id === now.id) || readRuns(kept).some((run) => RepoReader.nothingNew(run, now))) {
        RepoReader.keepTicked(store.ticksFile, now.id, now);
        found.push({ key: leaf.key, sha: now.id });
      }
    }
    return found;
  }

  /** what a tick was of, as kept beside its ticks file */
  static keptSides(ticksFile: string, id: string): { before: string; after: string } | undefined {
    try {
      const read = JSON.parse(readFileSync(RepoReader.tickedFile(ticksFile, id), "utf8")) as { before?: unknown; after?: unknown };
      return typeof read.before === "string" && typeof read.after === "string" ? { before: read.before, after: read.after } : undefined;
    } catch {
      return undefined;
    }
  }
}

/** a review's build, as far as judging its rows goes */
type BuiltRows = {
  sides: Record<string, { before: string; after: string }>;
  renamedFrom: Record<string, string>;
  /** its mechanical files, where the reader agreed to have them ticked */
  mechanical: string[];
};

/** what a row is judged against beyond the build: whether the checkout is
    the review (its whole rows read the disk), every PR's kept edits, and the
    review's scope now (a file come into it since was renamed from where) */
export type RowContext = { onDisk: boolean; holds: readonly HeldNow[]; scope: readonly ScopeFile[] | null | undefined };
