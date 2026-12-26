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
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { forkBaseOf } from "./forkPoint.ts";
import { nameOfCommit, pushStateOf, isBehindHere } from "./reviewAssembly.ts";
import { parseNameStatus, type ScopeFile, scopeFiles, untrackedFiles } from "./scopeFiles.ts";
import { becameOn, carryHold, countsBetween, fileAt, holdsOn, onBranch, renamesBetween, staleAbove, subjectOf } from "./stackEdit.ts";
import { isImagePath } from "./src/imagePaths.ts";
import { changeIdOf } from "./src/sinceTicked.ts";
import { type EditIndex, type PushState, type ReviewStop, stagedRef, tickKey, workingRef } from "./src/ReviewPayload.ts";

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
  /** whether the page follows its branches - stops only exist where it does */
  follows: boolean;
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

export class RepoReader {
  repo: string;
  #shell: ReaderShell = { html: "", reviews: [], follows: false };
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
   * something in it. Only for a review that follows its branch; a review
   * authored commit by commit has its own bar
   */
  stops(store: StoreLike, onDisk: boolean): ReviewStop[] | undefined {
    if (store.baseRef === undefined || store.perCommit || !this.#shell.follows) {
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

  /**
   * the review's ticked rows whose diff isn't the one ticked, for a pill
   * showing it out of view: from the build as it is now, and the disk where
   * the checkout is this review - the same id the page gives a diff
   * (changeIdOf). A tick that doesn't say what it was of, or of a row the
   * build has no sides for, is taken as it is
   */
  changedSinceTicked(store: StoreLike, onDisk: boolean): string[] {
    const review = this.#shell.reviews.find((each) => each.reviewId === store.id);
    if (review?.block === undefined) {
      return [];
    }
    const built = this.payloadOf<{
      groups: { commit?: string; items: { path: string }[] }[];
      sides?: Record<string, { before: string; after: string }>;
    }>(review.block);
    if (built?.sides === undefined) {
      return [];
    }
    const whole = new Set(built.groups.filter((group) => group.commit === undefined).flatMap((group) => group.items.map((item) => item.path)));
    const afterOf = (key: string, side: { after: string }): string => {
      if (!onDisk || !whole.has(key)) {
        return side.after;
      }
      try {
        return readFileSync(this.resolveInRepo(key), "utf8");
      } catch {
        return "";
      }
    };
    return RepoReader.ticksIn(store.ticksFile).flatMap((entry) => {
      const { key, sha } = (typeof entry === "object" && entry !== null ? entry : {}) as { key?: unknown; sha?: unknown };
      const side = typeof key === "string" ? built.sides?.[key] : undefined;
      if (typeof key !== "string" || typeof sha !== "string" || !sha.startsWith("d1:") || side === undefined) {
        return [];
      }
      return changeIdOf(side.before, afterOf(key, side)) === sha ? [] : [key];
    });
  }
}
