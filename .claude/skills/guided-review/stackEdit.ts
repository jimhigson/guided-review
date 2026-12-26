/* Editing any PR of a stack from the review page: a holding space for the
 * edits, committing or amending them, and restacking the PRs above.
 *
 * The holding space is a real commit, "review edits", right after the commit
 * being edited. The served checkout can sit on it, detached, and then anyone
 * - the reader, an agent - edits its files as usual: the server folds what
 * changed into it (foldIntoHold), deletions and renames included.
 *
 * Everything here is git plumbing - a scratch index, hash-object, write-tree,
 * commit-tree, merge-tree, update-ref - so no edit and no replay needs a
 * checkout, touches anyone's working tree or index, or moves a branch until
 * the reader asks for it. What is pending is kept as refs, so it outlives the
 * server and any tool can see it:
 *
 *   refs/guided-review/edits/<branch>/<anchor>  edits to the PR made reading
 *                                             one of its commits (the anchor):
 *                                             a commit whose parent is that
 *                                             one. A PR has as many as it was
 *                                             edited at commits - a save never
 *                                             waits on edits kept elsewhere
 *   refs/guided-review/hold/<branch>          the one set an older server kept
 *                                             per PR - read as edits like any
 *                                             other, and left as it is
 *   refs/guided-review/restack-from/<branch>  the PR's head before a commit
 *                                             or amend moved it - the PRs
 *                                             above still sit on this, until
 *                                             they are restacked
 *   refs/guided-review/resolved/<commit>/<onto>  a conflict replaying <commit>
 *                                             onto <onto>, resolved (by the
 *                                             agent, with restack.ts)
 *   refs/guided-review/backup/<branch>/<time> a branch's head before a move,
 *                                             and held edits from time to
 *                                             time (backup/hold/<branch>/…)
 *
 * Replaying is a three-way merge of each commit onto its new parent, in
 * memory (merge-tree). Only when everything replays cleanly does anything
 * move - all of it in one ref transaction, after the old heads are backed up.
 * A conflict moves nothing and says where it is.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const namespace = "refs/guided-review";
/** where a PR's edits made at one of its commits are kept */
export const holdRef = (branch: string, anchor: string): string => `${namespace}/edits/${branch}/${anchor}`;
/** where a server from before edits were kept per commit kept a PR's one set */
const legacyHoldRef = (branch: string): string => `${namespace}/hold/${branch}`;
export const restackFromRef = (branch: string): string => `${namespace}/restack-from/${branch}`;
export const resolvedRef = (commit: string, onto: string): string => `${namespace}/resolved/${commit}/${onto}`;
const backupRef = (name: string, when: string): string => `${namespace}/backup/${name}/${when}`;

/** held edits are backed up when the last backup is older than this */
const backupEveryMs = 5 * 60 * 1_000;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

type Run = { status: number; stdout: string; stderr: string };

const run = (cwd: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): Run => {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 512 * 1_024 * 1_024,
      input: options.input ?? "",
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
};

const git = (cwd: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): string => {
  const result = run(cwd, args, options);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
};

/** a ref's commit, or undefined where there is no such ref */
export const refValue = (repo: string, ref: string): string | undefined => {
  const value = run(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).stdout.trim();
  return value === "" ? undefined : value;
};

const parentsOf = (repo: string, commit: string): string[] =>
  git(repo, ["rev-list", "--parents", "-n", "1", commit]).trim().split(" ").slice(1);

const treeOf = (repo: string, commit: string): string => git(repo, ["rev-parse", `${commit}^{tree}`]).trim();

/** a file at a commit, or empty where it isn't there */
export const fileAt = (repo: string, commit: string, path: string): string =>
  run(repo, ["show", `${commit}:${path}`]).stdout;

/** how many lines a file gained and lost between two commits */
export const countsBetween = (repo: string, from: string, to: string, path: string): [number, number] => {
  const [added, removed] = run(repo, ["diff", "--numstat", from, to, "--", path]).stdout.split(/\s+/);
  return added !== undefined && /^\d+$/.test(added) && removed !== undefined ? [Number(added), Number(removed)] : [0, 0];
};

/** the files that differ between two commits, with git's status letter */
export const changedBetween = (repo: string, from: string, to: string): { path: string; status: string }[] =>
  git(repo, ["diff-tree", "-r", "--no-commit-id", "--name-status", from, to])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [status = "M", path = ""] = line.split("\t");
      return { path, status: status.charAt(0) };
    });

/** the same, with renames found: a renamed file is one entry, at its new
    path, `from` its old one */
export const renamesBetween = (repo: string, from: string, to: string): { path: string; status: string; from?: string }[] =>
  git(repo, ["diff-tree", "-r", "-M", "--no-commit-id", "--name-status", from, to])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [status = "M", first = "", second] = line.split("\t");
      return second === undefined ? { path: first, status: status.charAt(0) } : { path: second, status: status.charAt(0), from: first };
    });

/** a backup's name: to the millisecond, so two moves in the same second
    don't collide */
const stamp = (): string => new Date().toISOString().replaceAll(/[-:.]/g, "");

export const subjectOf = (repo: string, commit: string): string => git(repo, ["log", "-1", "--format=%s", commit]).trim();

/**
 * a commit's author and message, as commit-tree takes them - and its
 * committer date. A remade commit keeps the date of what it was made from, so
 * the same replay always makes the same commits: a plan worked out twice
 * agrees with itself, and a conflict resolved for "this commit onto that
 * one" is still found the next time round
 */
const authorOf = (repo: string, commit: string): { env: NodeJS.ProcessEnv; message: string } => {
  const [name = "", email = "", date = "", committed = "", ...message] = git(repo, [
    "log",
    "-1",
    "--format=%an%x00%ae%x00%aI%x00%cI%x00%B",
    commit,
  ]).split("\u0000");
  return {
    env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: committed },
    message: `${message.join("\u0000").replace(/\n+$/, "")}\n`,
  };
};

/** a commit's own dates, for a new commit made from it to keep */
const datesOf = (repo: string, commit: string): NodeJS.ProcessEnv => {
  const [authored = "", committed = ""] = git(repo, ["log", "-1", "--format=%aI%x00%cI", commit]).trim().split("\u0000");
  return { GIT_AUTHOR_DATE: authored, GIT_COMMITTER_DATE: committed };
};

const commitTree = (repo: string, tree: string, parents: string[], message: string, env: NodeJS.ProcessEnv = {}): string =>
  git(repo, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])], { input: message, env }).trim();

/** a commit's tree with one file's content replaced - in a scratch index, so
    no index or working tree anyone is using is touched */
const treeWith = (repo: string, commit: string, path: string, content: string): string => {
  const scratch = mkdtempSync(join(tmpdir(), "guided-review-index-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    git(repo, ["read-tree", commit], { env });
    const blob = git(repo, ["hash-object", "-w", "--stdin"], { input: content }).trim();
    const [mode = "100644"] = git(repo, ["ls-tree", commit, "--", path]).split(/\s/).filter((part) => part !== "");
    git(repo, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`], { env });
    return git(repo, ["write-tree"], { env }).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** moves a ref only if it is still where it was read - two saves racing
    fail one of them, rather than losing it */
const swapRef = (repo: string, ref: string, to: string | undefined, from: string | undefined): void => {
  if (to === undefined) {
    if (from !== undefined) {
      git(repo, ["update-ref", "-d", ref, from]);
    }
    return;
  }
  git(repo, ["update-ref", ref, to, from ?? "0".repeat(40)]);
};

/** a save that can't be made as asked - the page says why */
export class EditRefused extends Error {
  refused = true;
}

/** edits kept for a PR: the commit holding them, the commit they were made
    against, and the ref they are kept under */
export type Held = { commit: string; anchor: string; ref: string };

/** every set of edits kept for a PR, one per commit they were made at */
export const holdsOn = (repo: string, branch: string): Held[] => {
  const prefix = `${namespace}/edits/${branch}/`;
  const legacy = legacyHoldRef(branch);
  return run(repo, ["for-each-ref", "--format=%(refname) %(objectname)", prefix, legacy])
    .stdout.split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => {
      const [ref = "", commit = ""] = line.split(" ");
      // a branch named <branch>/<more> keeps its own under the same prefix
      if (ref !== legacy && !/^[0-9a-f]{40}$/.test(ref.slice(prefix.length))) {
        return [];
      }
      const [anchor = ""] = parentsOf(repo, commit);
      return [{ commit, anchor, ref }];
    });
};

/** the edits kept for a PR at one of its commits, if any */
export const holdAt = (repo: string, branch: string, anchor: string): Held | undefined =>
  holdsOn(repo, branch).find((held) => held.anchor === anchor);

/** whether a commit is still part of a branch */
export const onBranch = (repo: string, commit: string, branch: string): boolean =>
  run(repo, ["merge-base", "--is-ancestor", commit, `refs/heads/${branch}`]).status === 0;

/**
 * a file's three versions merged: what the editor started from (`base`),
 * what is there now (`theirs`), and what the reader typed (`mine`) - the text,
 * or undefined where both changed the same lines
 */
export const mergeTexts = (base: string, theirs: string, mine: string): string | undefined => {
  const scratch = mkdtempSync(join(tmpdir(), "guided-review-merge-"));
  try {
    const file = (name: string, text: string): string => {
      const at = join(scratch, name);
      writeFileSync(at, text);
      return at;
    };
    const merged = run(scratch, ["merge-file", "-p", file("mine", mine), file("base", base), file("theirs", theirs)]);
    return merged.status === 0 ? merged.stdout : undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** a save that found the file changed under it, on the same lines as the
    reader's edit: what it is now, for the reader to choose between */
export type Clash = { clash: { current: string; sha: string } };

/**
 * a save, into the PR's edits at `anchor` - the commit the file was being
 * read at - made the first time something is saved there. Edits kept at
 * other commits of the PR don't come into it. `expected` hashes what the
 * page was editing: where the file changed since, the reader's edit is
 * merged with that change (from `base`, the text the editor started from),
 * and only where both changed the same lines is it a Clash for the reader
 * to settle. `merged` is the text saved, where it isn't what was sent
 */
export const saveToHold = (
  repo: string,
  branch: string,
  anchor: string,
  path: string,
  content: string,
  expected: string,
  base?: string,
): { sha: string; counts: [number, number]; held: boolean; merged?: string } | Clash => {
  const held = holdAt(repo, branch, anchor);
  const from = held?.commit ?? anchor;
  const current = fileAt(repo, from, path);
  let text = content;
  if (sha256(current) !== expected) {
    const merged = base === undefined ? undefined : mergeTexts(base, current, content);
    if (merged === undefined) {
      return { clash: { current, sha: sha256(current) } };
    }
    text = merged;
  }
  if (held !== undefined && Date.now() - Number(git(repo, ["log", "-1", "--format=%ct", held.commit]).trim()) * 1_000 > backupEveryMs) {
    git(repo, ["update-ref", backupRef(`hold/${branch}`, stamp()), held.commit]);
  }
  const tree = treeWith(repo, from, path, text);
  // edited back to what the commit has: nothing is kept any more
  const next =
    tree === treeOf(repo, anchor) ? undefined : (
      commitTree(repo, tree, [anchor], reviewEditsMessage(branch))
    );
  swapRef(repo, held?.ref ?? holdRef(branch, anchor), next, held?.commit);
  return {
    sha: sha256(text),
    counts: countsBetween(repo, anchor, next ?? anchor, path),
    held: next !== undefined,
    ...(text === content ? {} : { merged: text }),
  };
};

/** throws the PR's edits at `anchor` away - backed up first, in case */
export const discardHold = (repo: string, branch: string, anchor: string): void => {
  const held = holdAt(repo, branch, anchor);
  if (held === undefined) {
    return;
  }
  git(repo, ["update-ref", backupRef(`hold/${branch}`, stamp()), held.commit]);
  swapRef(repo, held.ref, undefined, held.commit);
};

/** the review edits commit's message - its subject is its name */
export const reviewEditsSubject = "review edits";
const reviewEditsMessage = (branch: string): string =>
  `${reviewEditsSubject}\n\nEdits to ${branch} made during its guided review, not committed into it yet.\n`;

/** the tree of a checkout's files as they are - every change, deletion and
    new file, .gitignore respected - built in a scratch index, so the
    checkout's own index isn't touched */
const treeOfFiles = (repo: string): string => {
  const scratch = mkdtempSync(join(tmpdir(), "guided-review-index-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    git(repo, ["read-tree", "HEAD"], { env });
    // files git tracks, changed or deleted - never an untracked one, which is
    // a tool's leftovers (a cache, a temp file) far more often than an edit
    git(repo, ["add", "-u", "."], { env });
    // and new files the checkout's own index has, added with `git add` (or
    // `git mv`: no rename detection, so the new path is an addition)
    const added = git(repo, ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z", "HEAD"]).split("\0").filter((path) => path !== "");
    if (added.length > 0) {
      git(repo, ["add", "--", ...added], { env });
    }
    // and an untracked file that is a tracked one moved - a plain `mv` - by
    // what git makes of it as a rename
    const deleted = git(repo, ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=D", "-z", "HEAD"], { env }).split("\0").filter((path) => path !== "");
    const untracked = git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter((path) => path !== "");
    if (deleted.length > 0 && untracked.length > 0) {
      const trial = { GIT_INDEX_FILE: join(scratch, "trial") };
      copyFileSync(env.GIT_INDEX_FILE, trial.GIT_INDEX_FILE);
      git(repo, ["add", "--", ...untracked], { env: trial });
      const fields = git(repo, ["diff", "--cached", "-M", "--name-status", "-z", "HEAD"], { env: trial }).split("\0");
      const renamedTo: string[] = [];
      for (let at = 0; at < fields.length; ) {
        const status = fields[at] ?? "";
        if (status.startsWith("R") || status.startsWith("C")) {
          renamedTo.push(fields[at + 2] ?? "");
          at += 3;
        } else {
          at += status === "" ? 1 : 2;
        }
      }
      const mine = renamedTo.filter((path) => path !== "" && untracked.includes(path));
      if (mine.length > 0) {
        git(repo, ["add", "--", ...mine], { env });
      }
    }
    return git(repo, ["write-tree"], { env }).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** whether the checkout's tracked files differ from its HEAD - untracked
    ones are never taken into review edits, so they don't count */
export const checkoutChanged = (repo: string): boolean =>
  git(repo, ["status", "--porcelain", "--untracked-files=no"]).trim() !== "";

/**
 * the checkout's changes, folded into the PR's review edits: the checkout is
 * detached at them (or at `anchor`, before there are any), and whatever its
 * tracked files now say (and any new file `git add`ed, or a tracked one
 * moved - never any other untracked file) becomes the review edits commit,
 * HEAD moving with it. Its
 * files aren't touched - a write that lands while this runs is still a
 * change afterwards, and folded next time. Edited back to what `anchor` has,
 * there are no review edits any more, and HEAD is `anchor` again
 */
export const foldIntoHold = (repo: string, branch: string, anchor: string): { folded: string[] } => {
  const head = git(repo, ["rev-parse", "HEAD"]).trim();
  const held = holdAt(repo, branch, anchor);
  if (head !== (held?.commit ?? anchor)) {
    // the caller checked; the checkout moved since. Nothing is lost - its
    // files are still changed, and taken in once it is back on them
    throw new Error(`the checkout moved off ${branch}'s edits at ${anchor.slice(0, 9)} before they were taken in`);
  }
  const tree = treeOfFiles(repo);
  if (tree === treeOf(repo, head)) {
    return { folded: [] };
  }
  const folded = git(repo, ["diff-tree", "-r", "--name-only", "--no-commit-id", head, tree]).split("\n").filter((line) => line !== "");
  if (held !== undefined && Date.now() - Number(git(repo, ["log", "-1", "--format=%ct", held.commit]).trim()) * 1_000 > backupEveryMs) {
    git(repo, ["update-ref", backupRef(`hold/${branch}`, stamp()), held.commit]);
  }
  const next = tree === treeOf(repo, anchor) ? undefined : commitTree(repo, tree, [anchor], reviewEditsMessage(branch));
  swapRef(repo, held?.ref ?? holdRef(branch, anchor), next, held?.commit);
  git(repo, ["update-ref", "--no-deref", "HEAD", next ?? anchor, head]);
  // the index to the new HEAD, its stat info refreshed - the files are
  // already what it holds
  git(repo, ["reset", "-q"]);
  return { folded };
};

/** the commits a branch adds over its base, oldest first */
export const commitsOf = (repo: string, base: string, branch: string): string[] =>
  git(repo, ["rev-list", "--reverse", `${base}..${branch}`]).split("\n").filter((line) => line !== "");

export type Conflict = {
  branch: string;
  /** the commit that wouldn't replay, and what it was being replayed onto */
  commit: string;
  onto: string;
  subject: string;
  files: string[];
};

export type Move = { branch: string; from: string; to: string };

export type Plan = {
  moves: Move[];
  /** every commit remade, old to new - for whatever recorded the old ones */
  replaced: Map<string, string>;
  /** the commit the edits became - a new one, or the amended one */
  made?: string;
  conflict?: Conflict;
  /** why it can't be done as things stand, for the reader */
  refused?: string;
};

/** one commit's change - made on `oldParent`, with `theirs` as its content -
    remade on `onto`, keeping `commit`'s author and message. A conflict
    resolved for exactly this commit and parent is taken as resolved */
const replay = (
  repo: string,
  commit: string,
  oldParent: string,
  onto: string,
  theirs: string,
): { commit: string } | { files: string[] } => {
  const { env, message } = authorOf(repo, commit);
  const resolved = refValue(repo, resolvedRef(commit, onto));
  if (resolved !== undefined) {
    return { commit: commitTree(repo, treeOf(repo, resolved), [onto], message, env) };
  }
  if (onto === oldParent) {
    return { commit: commitTree(repo, treeOf(repo, theirs), [onto], message, env) };
  }
  const merged = run(repo, ["merge-tree", "--write-tree", "--name-only", `--merge-base=${oldParent}`, onto, theirs]);
  const [tree = "", ...rest] = merged.stdout.split("\n");
  if (merged.status === 1) {
    const end = rest.indexOf("");
    return { files: (end === -1 ? rest : rest.slice(0, end)).filter((line) => line !== "") };
  }
  if (merged.status !== 0) {
    throw new Error(`git merge-tree failed replaying ${commit.slice(0, 9)}: ${merged.stderr.trim()}`);
  }
  return { commit: commitTree(repo, tree, [onto], message, env) };
};

/** a run of commits replayed onto a new parent, in order */
const replayAll = (
  repo: string,
  branch: string,
  commits: string[],
  onto: string,
  replaced: Map<string, string>,
): { tip: string } | { conflict: Conflict } => {
  let parent = onto;
  for (const commit of commits) {
    const [oldParent = ""] = parentsOf(repo, commit);
    if (parent === oldParent) {
      parent = commit;
      continue;
    }
    const replayed = replay(repo, commit, oldParent, parent, commit);
    if ("files" in replayed) {
      return { conflict: { branch, commit, onto: parent, subject: subjectOf(repo, commit), files: replayed.files } };
    }
    replaced.set(commit, replayed.commit);
    parent = replayed.commit;
  }
  return { tip: parent };
};

/**
 * the PR's edits at `anchor` made into a commit: a new one, inserted after
 * that commit, or amended into it. The PR's later commits are replayed on
 * top. Only edits whose commit is still part of the PR can be: the page
 * offers nothing else, so a refusal here means something moved under it
 */
export const planCommitHold = (
  repo: string,
  branch: string,
  anchor: string,
  how: { mode: "new"; message: string } | { mode: "amend" },
): Plan => {
  const held = holdAt(repo, branch, anchor);
  const tip = refValue(repo, `refs/heads/${branch}`);
  const short = anchor.slice(0, 7);
  if (held === undefined) {
    return { moves: [], replaced: new Map(), refused: `There are no edits on ${short} any more - they were committed or discarded already.` };
  }
  if (tip === undefined) {
    return { moves: [], replaced: new Map(), refused: `There is no branch ${branch} in this checkout any more, so there's nothing to commit the edits to.` };
  }
  if (run(repo, ["merge-base", "--is-ancestor", held.anchor, tip]).status !== 0) {
    return {
      moves: [],
      replaced: new Map(),
      refused: `The edits were made on ${short} "${subjectOf(repo, held.anchor)}", which isn't part of ${branch} any more - it was rewritten or dropped since.`,
    };
  }
  const replaced = new Map<string, string>();
  let made: string;
  if (how.mode === "new") {
    if (how.message.trim() === "") {
      return { moves: [], replaced, refused: "Type a message for the new commit first." };
    }
    made = commitTree(repo, treeOf(repo, held.commit), [held.anchor], `${how.message.trim()}\n`, datesOf(repo, held.commit));
  } else {
    const { env, message } = authorOf(repo, held.anchor);
    made = commitTree(repo, treeOf(repo, held.commit), parentsOf(repo, held.anchor), message, {
      ...env,
      GIT_COMMITTER_DATE: datesOf(repo, held.commit).GIT_COMMITTER_DATE,
    });
    replaced.set(held.anchor, made);
  }
  const later = commitsOf(repo, held.anchor, tip);
  const replayed = replayAll(repo, branch, later, made, replaced);
  if ("conflict" in replayed) {
    return { moves: [], replaced, conflict: replayed.conflict };
  }
  return { moves: [{ branch, from: tip, to: replayed.tip }], replaced, made };
};

/**
 * every PR that sits on an older head of the PR below it - one a commit or
 * amend moved, or one this restack itself moves - replayed onto that PR's
 * head now, from the lowest up. `layers` is the stack, trunk end first
 */
export const planRestack = (repo: string, layers: string[]): Plan => {
  const replaced = new Map<string, string>();
  const moves: Move[] = [];
  for (const [index, branch] of layers.entries()) {
    const below = layers[index - 1];
    if (below === undefined) {
      continue;
    }
    const tip = refValue(repo, `refs/heads/${branch}`);
    const belowNow = refValue(repo, `refs/heads/${below}`);
    if (tip === undefined || belowNow === undefined) {
      return { moves, replaced, refused: `${tip === undefined ? branch : below} is not a branch here` };
    }
    const movedHere = moves.find((move) => move.branch === below);
    const belowNew = movedHere?.to ?? belowNow;
    if (run(repo, ["merge-base", "--is-ancestor", belowNew, tip]).status === 0) {
      // already on top of the PR below
      continue;
    }
    const belowOld = movedHere?.from ?? oldHeadUnder(repo, below, tip);
    if (belowOld === undefined) {
      return { moves, replaced, refused: `${branch} isn't on top of ${below}, and git can't tell where it left it - run gh stack rebase first` };
    }
    const replayed = replayAll(repo, branch, commitsOf(repo, belowOld, tip), belowNew, replaced);
    if ("conflict" in replayed) {
      return { moves, replaced, conflict: replayed.conflict };
    }
    moves.push({ branch, from: tip, to: replayed.tip });
  }
  return { moves, replaced };
};

/** the head the PR below had that `tip` still sits on: where the page
    recorded it, when the page moved it, or else the newest head its reflog
    has that `tip` contains - an amend or rebase made anywhere else */
const oldHeadUnder = (repo: string, below: string, tip: string): string | undefined => {
  const recorded = refValue(repo, restackFromRef(below));
  if (recorded !== undefined && run(repo, ["merge-base", "--is-ancestor", recorded, tip]).status === 0) {
    return recorded;
  }
  const fork = run(repo, ["merge-base", "--fork-point", `refs/heads/${below}`, tip]);
  const at = fork.stdout.trim();
  return fork.status === 0 && at !== "" ? at : undefined;
};

/** the PRs not rebased onto the PR below as it is now - it was amended, or
    rebased, or committed to, whether from the page or anywhere else - and
    so what a restack would replay. Every PR above one of them is too: it
    moves when the one below it is restacked. Only branches here count: a
    PR read from the forge is wherever the forge has it */
export const staleAbove = (repo: string, layers: string[]): string[] => {
  const stale: string[] = [];
  for (const [index, branch] of layers.entries()) {
    const below = layers[index - 1];
    if (below === undefined) {
      continue;
    }
    const tip = refValue(repo, `refs/heads/${branch}`);
    if (tip === undefined) {
      continue;
    }
    // the PR below will move when restacked, so this one will too
    if (stale.includes(below)) {
      stale.push(branch);
      continue;
    }
    const belowNow = refValue(repo, `refs/heads/${below}`);
    if (belowNow !== undefined && run(repo, ["merge-base", "--is-ancestor", belowNow, tip]).status !== 0) {
      stale.push(branch);
    }
  }
  return stale;
};

/**
 * moves every branch the plan moves, in one transaction: old heads backed
 * up, and `also` (the refs the move settles) applied with it. A branch
 * checked out in `repo` takes its working tree along, keeping uncommitted
 * changes and refusing where they would be overwritten; one checked out in
 * any other worktree moves as a ref and nothing more
 */
export const applyPlan = (repo: string, plan: Plan, also: string[] = []): void => {
  if (plan.conflict !== undefined || plan.refused !== undefined) {
    throw new Error("a plan with a conflict can't be applied");
  }
  const checkedOut = run(repo, ["symbolic-ref", "-q", "HEAD"]).stdout.trim();
  const here = plan.moves.find((move) => `refs/heads/${move.branch}` === checkedOut);
  if (here !== undefined) {
    const carried = run(repo, ["read-tree", "-m", "-u", here.from, here.to]);
    if (carried.status !== 0) {
      throw new Error(`uncommitted changes in the checkout are in the way of moving ${here.branch}: ${carried.stderr.trim()}`);
    }
  }
  const when = stamp();
  const commands = [
    "start",
    ...plan.moves.flatMap((move) => [
      `update refs/heads/${move.branch} ${move.to} ${move.from}`,
      `create ${backupRef(move.branch, when)} ${move.from}`,
    ]),
    ...also,
    "commit",
    "",
  ];
  const moved = run(repo, ["update-ref", "--stdin"], { input: commands.join("\n") });
  if (moved.status !== 0) {
    if (here !== undefined) {
      run(repo, ["read-tree", "-m", "-u", here.to, here.from]);
    }
    throw new Error(`moving the branches failed, so none moved: ${moved.stderr.trim()}`);
  }
};

/** what committing a PR's edits at `anchor` settles: those edits, and -
    where PRs sit above this one - where they were based, unless an earlier
    move already recorded it (they sit on the oldest head, not the latest) */
export const commitHoldRefs = (repo: string, branch: string, anchor: string, plan: Plan, hasAbove: boolean): string[] => {
  const held = holdAt(repo, branch, anchor);
  const [move] = plan.moves;
  return [
    ...(held === undefined ? [] : [`delete ${held.ref} ${held.commit}`]),
    ...(hasAbove && move !== undefined && refValue(repo, restackFromRef(branch)) === undefined ?
      [`create ${restackFromRef(branch)} ${move.from}`]
    : []),
  ];
};

/** what a restack settles: every PR's record of where its PRs above sat,
    and the resolutions it used */
export const restackRefs = (repo: string, layers: string[], plan: Plan): string[] => [
  ...layers.flatMap((branch) => {
    const from = refValue(repo, restackFromRef(branch));
    return from === undefined ? [] : [`delete ${restackFromRef(branch)} ${from}`];
  }),
  ...resolutionsUsed(repo, plan),
];

const resolutionsUsed = (repo: string, plan: Plan): string[] =>
  git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", `${namespace}/resolved`])
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => {
      const [name = "", value = ""] = line.split(" ");
      const commit = name.split("/").at(-2) ?? "";
      return plan.replaced.has(commit) ? [`delete ${name} ${value}`] : [];
    });

/** what carrying edits onto a new version of their commit comes to: the
    edits remade on it, nothing left to keep (the new version already has
    them), or the files where they and the change to the commit both edit
    the same lines */
export type Carried = { commit: string } | { absorbed: true } | { clash: string[] };

/** edits kept at one version of a commit, carried onto another (`onto`) -
    a three-way merge, in memory, of the edits onto it */
export const carryHold = (repo: string, held: Held, onto: string): Carried => {
  const merged = run(repo, ["merge-tree", "--write-tree", "--name-only", `--merge-base=${held.anchor}`, onto, held.commit]);
  const [tree = "", ...rest] = merged.stdout.split("\n");
  if (merged.status === 1) {
    const end = rest.indexOf("");
    return { clash: (end === -1 ? rest : rest.slice(0, end)).filter((line) => line !== "") };
  }
  if (merged.status !== 0) {
    throw new Error(`git merge-tree failed carrying edits onto ${onto.slice(0, 9)}: ${merged.stderr.trim()}`);
  }
  if (tree === treeOf(repo, onto)) {
    return { absorbed: true };
  }
  const { env, message } = authorOf(repo, held.commit);
  return { commit: commitTree(repo, tree, [onto], message, env) };
};

/**
 * the ref changes that carry every PR's kept edits onto what their commits
 * were remade as (`replaced`, old to new), for a move to apply with its own.
 * Edits whose new version already has them go (backed up); edits that clash
 * with how their commit changed stay where they are, shown against the old
 * version, never in the way of a save. `skip` is a ref the move settles
 * itself - the edits being committed
 */
export const carryRefs = (repo: string, layers: string[], replaced: Map<string, string>, skip?: string): string[] => {
  const when = stamp();
  return layers.flatMap((branch) =>
    holdsOn(repo, branch).flatMap((held) => {
      const onto = replaced.get(held.anchor);
      if (onto === undefined || held.ref === skip || holdAt(repo, branch, onto) !== undefined) {
        return [];
      }
      const carried = carryHold(repo, held, onto);
      if ("clash" in carried) {
        return [];
      }
      return [
        `create ${backupRef(`hold/${branch}`, `${when}-${held.anchor.slice(0, 9)}`)} ${held.commit}`,
        `delete ${held.ref} ${held.commit}`,
        ...("commit" in carried ? [`create ${holdRef(branch, onto)} ${carried.commit}`] : []),
      ];
    }),
  );
};

/** the commit on a branch that a commit no longer on it was rewritten as -
    an amend or a rebase anywhere keeps a commit's author, its date and its
    subject - where exactly one has them */
export const rewrittenAs = (repo: string, commit: string, branch: string): string | undefined => {
  const format = "%H%x00%an%x00%ae%x00%ad%x00%s";
  const [, ...who] = git(repo, ["log", "-1", "--date=raw", `--format=${format}`, commit]).trim().split("\u0000");
  const matches = run(repo, ["log", "-n", "500", "--date=raw", `--format=${format}`, `refs/heads/${branch}`])
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\u0000"))
    .filter(([sha, ...rest]) => sha !== commit && rest.join("\u0000") === who.join("\u0000"));
  return matches.length === 1 ? matches[0]?.[0] : undefined;
};

/**
 * the commits a branch had at `was` and doesn't at `now`, each matched to
 * what it was remade as - an amend, a rebase, a reword, a fixup, made
 * anywhere: by its change (`git patch-id`), else by its author, date and
 * subject, else by its author and date or by its subject, where exactly one
 * commit on each side has them. Read as the move is seen (serve.ts follows
 * the branches as they move), so it is only ever asked of a move just made
 */
export const matchRewritten = (repo: string, was: string, now: string, limit = 300): Map<string, string> => {
  const format = "%H%x00%an <%ae> %ad%x00%s";
  const commitsIn = (range: string): { sha: string; who: string; subject: string }[] =>
    run(repo, ["log", "-n", String(limit), "--date=raw", `--format=${format}`, range])
      .stdout.split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [sha = "", who = "", subject = ""] = line.split("\u0000");
        return { sha, who, subject };
      });
  const gone = commitsIn(`${now}..${was}`);
  const made = commitsIn(`${was}..${now}`);
  const matched = new Map<string, string>();
  if (gone.length === 0 || made.length === 0) {
    return matched;
  }
  const patchIds = (range: string): Map<string, string> => {
    const log = run(repo, ["log", "-n", String(limit), "-p", "--no-color", "--no-ext-diff", "--format=commit %H", range]);
    const ids = run(repo, ["patch-id", "--stable"], { input: log.stdout });
    return new Map(
      ids.stdout
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [id = "", sha = ""] = line.split(" ");
          return [sha, id] as const;
        }),
    );
  };
  const goneIds = patchIds(`${now}..${was}`);
  const madeIds = patchIds(`${was}..${now}`);
  const taken = new Set<string>();
  const left = (): typeof made => made.filter((commit) => !taken.has(commit.sha));
  const pair = (from: string, to: string): void => {
    matched.set(from, to);
    taken.add(to);
  };
  for (const commit of gone) {
    const id = goneIds.get(commit.sha);
    const same = id === undefined ? undefined : left().find((other) => madeIds.get(other.sha) === id);
    if (same !== undefined) {
      pair(commit.sha, same.sha);
    }
  }
  const unique = (by: (commit: (typeof made)[number]) => string): void => {
    const rest = gone.filter((commit) => !matched.has(commit.sha));
    for (const commit of rest) {
      const mine = rest.filter((other) => by(other) === by(commit));
      const theirs = left().filter((other) => by(other) === by(commit));
      if (mine.length === 1 && theirs.length === 1 && theirs[0] !== undefined) {
        pair(commit.sha, theirs[0].sha);
      }
    }
  };
  unique((commit) => `${commit.who}\u0000${commit.subject}`);
  unique((commit) => commit.who);
  unique((commit) => commit.subject);
  return matched;
};

/** a commit followed through the rewrites seen of it, to the newest - one
    still on `branch`, where one is */
const followedOn = (repo: string, commit: string, branch: string, seen: ReadonlyMap<string, string>): string | undefined => {
  let at = seen.get(commit);
  for (let step = 0; at !== undefined && step < 50; step += 1) {
    if (onBranch(repo, at, branch)) {
      return at;
    }
    at = seen.get(at);
  }
  return undefined;
};

/** what a commit no longer on its branch became there: a rewrite the server
    saw happen, else the commit with its author, date and subject */
export const becameOn = (repo: string, commit: string, branch: string, seen: ReadonlyMap<string, string> = new Map()): string | undefined =>
  followedOn(repo, commit, branch, seen) ?? rewrittenAs(repo, commit, branch);

/** a PR's kept edits whose commit is no longer part of it - rewritten or
    dropped since they were made - with what it became, where that is known,
    and the files they clash with it in */
export type StrandedHold = Held & { branch: string; rewrittenAs?: string; clash: string[] };

/**
 * edits stranded by a commit rewritten anywhere - by an agent, in a
 * terminal - carried onto what it became, where they go onto it cleanly:
 * one ref transaction per PR, the old edits backed up. What can't be carried
 * stays, and is returned, for the page to show against the old version.
 * `seen` is what the server saw commits rewritten as, as it happened
 * (matchRewritten); `moved` says, by branch, which commit each carried set
 * was made at and is now at
 */
export const carryStranded = (
  repo: string,
  layers: string[],
  seen: ReadonlyMap<string, string> = new Map(),
): { carried: string[]; stranded: StrandedHold[]; moved: { branch: string; from: string; to: string }[] } => {
  const carried: string[] = [];
  const stranded: StrandedHold[] = [];
  const moved: { branch: string; from: string; to: string }[] = [];
  for (const branch of layers) {
    if (refValue(repo, `refs/heads/${branch}`) === undefined) {
      continue;
    }
    const replaced = new Map<string, string>();
    const left: Held[] = [];
    for (const held of holdsOn(repo, branch)) {
      if (onBranch(repo, held.anchor, branch)) {
        continue;
      }
      const onto = becameOn(repo, held.anchor, branch, seen);
      if (onto === undefined) {
        stranded.push({ ...held, branch, clash: [] });
        continue;
      }
      replaced.set(held.anchor, onto);
      left.push(held);
    }
    const commands = carryRefs(repo, [branch], replaced);
    if (commands.length > 0) {
      const done = run(repo, ["update-ref", "--stdin"], { input: ["start", ...commands, "commit", ""].join("\n") });
      if (done.status === 0) {
        carried.push(branch);
        for (const held of left) {
          if (refValue(repo, held.ref) !== held.commit) {
            moved.push({ branch, from: held.anchor, to: replaced.get(held.anchor) ?? held.anchor });
          }
        }
      }
    }
    for (const held of left) {
      if (refValue(repo, held.ref) === held.commit) {
        const onto = replaced.get(held.anchor) ?? "";
        const result = carryHold(repo, held, onto);
        stranded.push({ ...held, branch, rewrittenAs: onto, clash: "clash" in result ? result.clash : [] });
      }
    }
  }
  return { carried, stranded, moved };
};

/** a conflict set up to be resolved in a scratch worktree: the new parent
    checked out, the commit's change merged into it, and each file that
    wouldn't merge left with conflict markers, labelled with what each side is */
export const setUpResolution = (repo: string, conflict: Conflict, dir: string): string[] => {
  git(repo, ["worktree", "add", "--detach", dir, conflict.onto]);
  const [oldParent = ""] = parentsOf(repo, conflict.commit);
  run(dir, ["read-tree", "-m", "-u", "--aggressive", oldParent, conflict.onto, conflict.commit]);
  const stages = new Map<string, Map<string, string>>();
  for (const line of run(dir, ["ls-files", "-u"]).stdout.split("\n").filter((entry) => entry !== "")) {
    const [info = "", path = ""] = line.split("\t");
    const [, blob = "", stage = ""] = info.split(" ");
    stages.set(path, (stages.get(path) ?? new Map()).set(stage, blob));
  }
  const scratch = mkdtempSync(join(tmpdir(), "guided-review-merge-"));
  try {
    for (const [path, byStage] of stages) {
      const side = (stage: string): string => {
        const file = join(scratch, `stage${stage}`);
        const blob = byStage.get(stage);
        writeFileSync(file, blob === undefined ? "" : git(repo, ["cat-file", "blob", blob]));
        return file;
      };
      const merged = run(dir, [
        "merge-file",
        "-p",
        "-L",
        `${conflict.onto.slice(0, 9)} (what it now goes on top of)`,
        "-L",
        "base",
        "-L",
        `${conflict.commit.slice(0, 9)} ${conflict.subject}`,
        side("2"),
        side("1"),
        side("3"),
      ]);
      writeFileSync(join(dir, path), merged.stdout);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return [...stages.keys()];
};

/** a resolution finished in its scratch worktree, recorded for the replay to
    use next time - then the worktree is removed */
export const recordResolution = (repo: string, dir: string, conflict: Conflict): string => {
  const markers = run(dir, ["grep", "-n", "-I", "-E", "^(<<<<<<<|>>>>>>>)( |$)"]).stdout.trim();
  if (markers !== "") {
    throw new Error(`there are still conflict markers in ${dir}:\n${markers}`);
  }
  git(dir, ["add", "-A"]);
  const tree = git(dir, ["write-tree"]).trim();
  const { env, message } = authorOf(repo, conflict.commit);
  const resolution = commitTree(repo, tree, [conflict.onto], message, env);
  git(repo, ["update-ref", resolvedRef(conflict.commit, conflict.onto), resolution]);
  git(repo, ["worktree", "remove", "--force", dir]);
  return resolution;
};
