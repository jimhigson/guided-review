/* Everything mechanical about collecting one review and assembling the page,
 * shared by build.ts (one review, possibly aware of its stack) and
 * buildStack.ts (every authored review of a stack in one page).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type ConflictRefs, conflictFiles, pathOnSide } from "./conflict.ts";
import { forkBaseOf } from "./forkPoint.ts";
import { findMechanical, type RenameChecks, renameChecksHold } from "./mechanicalChanges.ts";
import { collectDiffLines, findMoves, type MoveScope, movedRunsByRow } from "./moveDetection.ts";
import { parseNameStatus, scopeFiles } from "./scopeFiles.ts";
import { imageMimeOf, isImagePath } from "./src/imagePaths.ts";
import {
  type ConflictFileKind,
  type ChangeSize,
  type EditCommit,
  type EditIndex,
  type ImageRow,
  type ReviewCommit,
  type ImageVersion,
  type MovedRun,
  type PushState,
  type ReviewGroup,
  type SideRef,
  type SideRefs,
  type ReviewMeta,
  type ReviewPayload,
  type ReviewShell,
  sideKey,
  type Side,
  uncommittedRef,
} from "./src/ReviewPayload.ts";

export type Mode = "commit" | "conflict" | "pr" | "worktree";

/** what collecting one review needs to know; build.ts's CLI maps onto this */
export type ReviewOptions = {
  mode: Mode;
  ref?: string;
  base?: string;
  head?: string;
  pr?: string;
  github?: string;
  id?: string;
  maxSideLines: number;
  maxImages: number;
  /** conflict mode's resolved refs - see conflict.ts */
  conflict?: ConflictRefs;
  /** a rebuild's: the first build's left-out files, not this one's */
  leftOut?: string[];
};

const conflictRefsOf = (options: ReviewOptions): ConflictRefs => {
  if (options.conflict === undefined) {
    throw new Error("conflict mode needs its refs resolved first (resolveConflict)");
  }
  return options.conflict;
};

/** the resolution's content: the working tree while the operation is paused,
    or the finished merge commit's */
const resolutionOf = (repo: string, refs: ConflictRefs, path: string): string => {
  if (refs.resolution !== "worktree") {
    return gitShow(repo, `${refs.resolution}:${path}`);
  }
  const onDisk = join(repo, path);
  return existsSync(onDisk) && statSync(onDisk).isFile() ? readFileSync(onDisk, "utf8") : "";
};

export const git = (repo: string, ...args: string[]): string => {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 512 * 1_024 * 1_024 });
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    // diff exits 1 whenever there are differences, which is the normal case here
    if (failure.status === 1) {
      return failure.stdout ?? "";
    }
    throw new Error(`git ${args.join(" ")} failed:\n${failure.stderr ?? ""}`, { cause: error });
  }
};

/**
 * file versions read ahead of a review's rows, by the `rev:path` git show
 * would be asked for: one `git cat-file --batch` for every file and side,
 * where a process each costs a whole stack minutes. Null where the path
 * isn't there at that rev. Kept only while one review is collected
 */
const blobsAhead = new Map<string, Buffer | null>();

const readAhead = (repo: string, specs: string[]): void => {
  const wanted = [...new Set(specs)].filter((spec) => !blobsAhead.has(spec) && !spec.includes("\n"));
  if (wanted.length === 0) {
    return;
  }
  let out: Buffer;
  try {
    out = execFileSync("git", ["cat-file", "--batch"], {
      cwd: repo,
      input: `${wanted.join("\n")}\n`,
      maxBuffer: 4 * 1_024 * 1_024 * 1_024,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    return;
  }
  // each answer is `<oid> <type> <size>` and the object, or `<name> missing`
  let at = 0;
  for (const spec of wanted) {
    const eol = out.indexOf(0x0a, at);
    if (eol === -1) {
      return;
    }
    const header = out.subarray(at, eol).toString("utf8");
    at = eol + 1;
    if (header === `${spec} missing` || header === `${spec} ambiguous`) {
      blobsAhead.set(spec, null);
      continue;
    }
    const [, type, size] = header.split(" ");
    const length = Number(size);
    // an answer this doesn't know how to read: the rest are left for git show
    if (!Number.isSafeInteger(length) || length < 0) {
      return;
    }
    // a tree, or a submodule's commit, is left for git show to say as it does
    if (type === "blob") {
      blobsAhead.set(spec, out.subarray(at, at + length));
    }
    at += length + 1;
  }
};

/** each file's lines added and removed, by path - for a range or a commit,
    one git process for every file of it. Renames aren't paired, as a diff
    of the one path wouldn't pair them */
const numstatOf = (repo: string, args: string[]): Map<string, [number, number]> => {
  const counted = new Map<string, [number, number]>();
  for (const entry of git(repo, ...args, "--numstat", "--no-renames", "-z").split("\0")) {
    const [added = "", removed = "", ...rest] = entry.replace(/^\n+/, "").split("\t");
    if (rest.length === 0) {
      continue;
    }
    counted.set(rest.join("\t"), [added === "-" ? 0 : Number(added), removed === "-" ? 0 : Number(removed)]);
  }
  return counted;
};

/** the content of a path at a rev, or empty when it didn't exist there */
const gitShow = (repo: string, spec: string): string => {
  const ahead = blobsAhead.get(spec);
  if (ahead !== undefined) {
    return ahead === null ? "" : ahead.toString("utf8");
  }
  try {
    return execFileSync("git", ["show", spec], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 512 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
};

export const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** the raw bytes of a path at a rev, or undefined when it didn't exist there */
const gitShowBytes = (repo: string, spec: string): Buffer | undefined => {
  try {
    return execFileSync("git", ["show", spec], {
      cwd: repo,
      maxBuffer: 512 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
};

/** where an image version's bytes come from, per chooser column */
type ImageVersionSource = {
  label: string;
  description: string;
  bytesOf: (path: string) => Buffer | undefined;
};

export const shortRef = (ref: string): string => {
  // the fetched head of a stacked pr reads better as its number
  const pulledPr = /^refs\/review\/pr(?<number>\d+)$/.exec(ref);
  if (pulledPr?.groups?.number !== undefined) {
    return `#${pulledPr.groups.number}`;
  }
  return ref.replace(/^origin\//, "");
};

/**
 * The comparable versions of every image in this review, oldest first, plus
 * which columns a comparison starts on. The production column is the latest
 * release tag wherever one exists; the rest follow the mode - a pr compares
 * its base to its head, a commit its parent to itself, and a working tree
 * HEAD to the index and the disk.
 */
const imageVersionSources = (
  repo: string,
  options: ReviewOptions,
): { sources: ImageVersionSource[]; fromLabel: string; toLabel: string } => {
  const sources: ImageVersionSource[] = [];
  const atRef =
    (ref: string) =>
    (path: string): Buffer | undefined =>
      gitShowBytes(repo, `${ref}:${path}`);

  const [productionTag] = git(repo, "tag", "--sort=-v:refname").split("\n").filter(Boolean);
  if (productionTag !== undefined) {
    sources.push({
      label: "production",
      description: `the latest release tag (${productionTag})`,
      bytesOf: atRef(productionTag),
    });
  }

  if (options.mode === "conflict") {
    const refs = conflictRefsOf(options);
    const onSide =
      (side: "current" | "incoming" | "ancestor") =>
      (path: string): Buffer | undefined =>
        atRef(refs[side])(pathOnSide(repo, refs, side, path));
    sources.push(
      {
        label: "ancestor",
        description: `the common ancestor (${refs.ancestor.slice(0, 9)})`,
        bytesOf: onSide("ancestor"),
      },
      {
        label: "current",
        description: `${refs.info.current.label} - ${refs.info.current.detail}`,
        bytesOf: onSide("current"),
      },
      {
        label: "incoming",
        description: `${refs.info.incoming.label} - ${refs.info.incoming.detail}`,
        bytesOf: onSide("incoming"),
      },
      {
        label: "resolution",
        description: refs.resolution === "worktree" ? "the resolution on disk" : "the merge commit",
        bytesOf(path) {
          if (refs.resolution !== "worktree") {
            return gitShowBytes(repo, `${refs.resolution}:${path}`);
          }
          const onDisk = join(repo, path);
          return existsSync(onDisk) && statSync(onDisk).isFile() ? readFileSync(onDisk) : undefined;
        },
      },
    );
    return { sources, fromLabel: "current", toLabel: "resolution" };
  }

  if (options.mode === "pr") {
    const base = options.base ?? "";
    const head = options.head ?? "";
    sources.push(
      {
        label: shortRef(base),
        description: `the pr base (${base})`,
        bytesOf: atRef(base),
      },
      {
        label: "branch",
        description: `the pr head (${head})`,
        bytesOf: atRef(head),
      },
    );
    return { sources, fromLabel: shortRef(base), toLabel: "branch" };
  }

  // origin/main earns a column of its own in the modes whose scope doesn't
  // already include it
  if (git(repo, "rev-parse", "--verify", "--quiet", "origin/main").trim() !== "") {
    sources.push({
      label: "main",
      description: "the local origin/main ref",
      bytesOf: atRef("origin/main"),
    });
  }

  if (options.mode === "commit") {
    const ref = options.ref ?? "";
    sources.push(
      {
        label: "parent",
        description: `the commit's parent (${ref}^)`,
        bytesOf: atRef(`${ref}^`),
      },
      {
        label: "commit",
        description: `the reviewed commit (${ref})`,
        bytesOf: atRef(ref),
      },
    );
    return { sources, fromLabel: "parent", toLabel: "commit" };
  }

  sources.push(
    { label: "head", description: "the HEAD commit", bytesOf: atRef("HEAD") },
    {
      label: "stage",
      description: "the git index (staged content)",
      bytesOf: (path) => gitShowBytes(repo, `:${path}`),
    },
    {
      label: "working",
      description: "the file on disk in the working tree",
      bytesOf(path) {
        const onDisk = join(repo, path);
        return existsSync(onDisk) && statSync(onDisk).isFile() ? readFileSync(onDisk) : undefined;
      },
    },
  );
  return { sources, fromLabel: "head", toLabel: "working" };
};

/**
 * one image's chooser columns and their distinct blobs: byte-identical
 * versions share a blob, so a version that didn't change costs nothing extra
 */
const imageRowFor = (
  sources: ImageVersionSource[],
  fromLabel: string,
  toLabel: string,
  path: string,
  blockId: string,
): { row: ImageRow; blobs: Buffer[] } => {
  const blobs: Buffer[] = [];
  const versions: ImageVersion[] = [];
  for (const source of sources) {
    const bytes = source.bytesOf(path);
    if (bytes === undefined || bytes.length === 0) {
      continue;
    }
    const existing = blobs.findIndex((blob) => blob.equals(bytes));
    versions.push({
      label: source.label,
      description: source.description,
      blob: existing === -1 ? blobs.push(bytes) - 1 : existing,
      bytes: bytes.length,
    });
  }

  const indexOfLabel = (label: string): number =>
    versions.findIndex((version) => version.label === label);
  const explicitTo = indexOfLabel(toLabel);
  // a deleted file has no newest version; the last one it did have stands in
  const to = explicitTo !== -1 ? explicitTo : versions.length - 1;
  const explicitFrom = indexOfLabel(fromLabel);
  const from =
    explicitFrom !== -1 && explicitFrom !== to ? explicitFrom
    : to > 0 ? to - 1
    : to;

  return { row: { block: blockId, versions, from, to }, blobs };
};

/** the commit this review's diff is measured from, pinned to a sha so a
    served page's live "did this change" check stays anchored to it even as
    the ref it came from (eg a branch) moves on */
const resolveBaseSha = (repo: string, options: ReviewOptions): string => {
  if (options.mode === "conflict") {
    return conflictRefsOf(options).current;
  }
  // a PR is measured from where it left its base, as the three-dot diff and
  // the forge's own Files-changed view are - not from wherever the base
  // branch has got to since
  if (options.mode === "pr") {
    return mergeBaseOf(repo, options.base ?? "", options.head ?? "");
  }
  return git(repo, "rev-parse", options.mode === "commit" ? `${options.ref}^` : "HEAD").trim();
};

const mergeBases = new Map<string, string>();

/** where a head left its base - its fork point, where the base branch was
    rewritten under it (see forkPoint.ts) - asked once per pair, since every
    file asks */
const mergeBaseOf = (repo: string, base: string, head: string): string => {
  const pair = `${repo}\u0000${base}\u0000${head}`;
  const known = mergeBases.get(pair) ?? forkBaseOf(repo, base, head);
  mergeBases.set(pair, known);
  return known;
};

/** what a served page's before side follows - see ShellReview.baseRef */
export const baseRefOf = (options: ReviewOptions): string | undefined =>
  options.mode === "pr" ? options.base
  : options.mode === "worktree" ? "HEAD"
  : undefined;

/**
 * the branch a review's head is, where it is one - what lets a served page
 * stay editable through commits and rebases on it, which a sha can't.
 * `HEAD` is the branch checked out; a sha is the one local branch whose tip
 * it is, if exactly one is. Anything else is kept as given
 */
export const headBranchOf = (repo: string, head: string): string => {
  const named = git(repo, "rev-parse", "--abbrev-ref", head).trim();
  if (named !== "" && named !== "HEAD" && !/^[0-9a-f]{7,40}$/.test(head)) {
    return head === "HEAD" ? named : head;
  }
  const tips = git(repo, "branch", "--points-at", head, "--format=%(refname:short)")
    .split("\n")
    .filter((branch) => branch !== "");
  return tips.length === 1 ? (tips[0] ?? head) : head;
};

const diffFor = (repo: string, options: ReviewOptions, path: string, status: string): string => {
  if (options.mode === "commit") {
    return git(repo, "show", options.ref ?? "", "--", path);
  }
  if (options.mode === "pr") {
    return git(repo, "diff", mergeBaseOf(repo, options.base ?? "", options.head ?? ""), options.head ?? "", "--", path);
  }
  if (options.mode === "conflict") {
    // measured from the current side, as the 2-way view shows it
    const refs = conflictRefsOf(options);
    if (refs.resolution === "worktree" && git(repo, "ls-files", "--", path).trim() === "") {
      // created by the resolver and never staged - diffed against nothing, as
      // worktree mode diffs an untracked file
      return git(repo, "diff", "--no-index", "--", "/dev/null", path);
    }
    // a file moved on the incoming side is at its old path on the current one,
    // and the rename is only found with both paths in the pathspec
    const paths = [...new Set([pathOnSide(repo, refs, "current", path), path])];
    return refs.resolution === "worktree" ?
        git(repo, "diff", "-M", refs.current, "--", ...paths)
      : git(repo, "diff", "-M", refs.current, refs.resolution, "--", ...paths);
  }
  // worktree: untracked files have no index entry, so diff them against nothing
  if (status.startsWith("A") && git(repo, "ls-files", "--", path).trim() === "") {
    return git(repo, "diff", "--no-index", "--", "/dev/null", path);
  }
  return git(repo, "diff", "--", path);
};

/** the file's whole before and after, for monaco's diff editor to work from */
const sidesFor = (
  repo: string,
  options: ReviewOptions,
  path: string,
): Pick<Side, "before" | "after" | "incoming" | "ancestor" | "currentPath" | "incomingPath"> => {
  if (options.mode === "conflict") {
    const refs = conflictRefsOf(options);
    const currentPath = pathOnSide(repo, refs, "current", path);
    const incomingPath = pathOnSide(repo, refs, "incoming", path);
    return {
      before: gitShow(repo, `${refs.current}:${currentPath}`),
      after: resolutionOf(repo, refs, path),
      incoming: gitShow(repo, `${refs.incoming}:${incomingPath}`),
      ancestor: gitShow(repo, `${refs.ancestor}:${pathOnSide(repo, refs, "ancestor", path)}`),
      ...(currentPath === path ? {} : { currentPath }),
      ...(incomingPath === path ? {} : { incomingPath }),
    };
  }
  if (options.mode === "commit") {
    return {
      before: gitShow(repo, `${options.ref}^:${path}`),
      after: gitShow(repo, `${options.ref}:${path}`),
    };
  }
  if (options.mode === "pr") {
    return {
      before: gitShow(repo, `${mergeBaseOf(repo, options.base ?? "", options.head ?? "")}:${path}`),
      after: gitShow(repo, `${options.head}:${path}`),
    };
  }
  const onDisk = join(repo, path);
  return {
    before: gitShow(repo, `HEAD:${path}`),
    after: existsSync(onDisk) && statSync(onDisk).isFile() ? readFileSync(onDisk, "utf8") : "",
  };
};

/**
 * the package each reviewed file is in: its nearest directory holding a
 * package.json, read as the review sees it (the after side, or the before
 * side for a file the change deletes). The repo root is never a package here -
 * in a monorepo its package.json is the workspace, and naming it on every
 * root file would say nothing
 */
/** what sidesFor reads for these paths, in the modes it reads from history */
const sideSpecsOf = (repo: string, options: ReviewOptions, paths: string[]): string[] => {
  if (options.mode === "pr") {
    const fork = mergeBaseOf(repo, options.base ?? "", options.head ?? "");
    return paths.flatMap((path) => [`${fork}:${path}`, `${options.head}:${path}`]);
  }
  if (options.mode === "commit") {
    return paths.flatMap((path) => [`${options.ref}^:${path}`, `${options.ref}:${path}`]);
  }
  return [];
};

/** fn, with every side of these paths read ahead in one git process */
const withSidesAhead = <T,>(repo: string, options: ReviewOptions, paths: string[], fn: () => T): T => {
  readAhead(repo, sideSpecsOf(repo, options, paths));
  try {
    return fn();
  } finally {
    blobsAhead.clear();
  }
};

const packagesFor = (
  repo: string,
  options: ReviewOptions,
  paths: string[],
): Record<string, string> =>
  // every directory above every file may hold a package.json: all of them
  // asked at once
  withSidesAhead(
    repo,
    options,
    [...new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, index, segments) => `${segments.slice(0, index + 1).join("/")}/package.json`)))],
    () => packagesAt(repo, options, paths),
  );

const packagesAt = (
  repo: string,
  options: ReviewOptions,
  paths: string[],
): Record<string, string> => {
  const nameByDir = new Map<string, string | undefined>();
  const packageAt = (dir: string): string | undefined => {
    if (!nameByDir.has(dir)) {
      const { before, after } = sidesFor(repo, options, `${dir}/package.json`);
      const text = after === "" ? before : after;
      let name: string | undefined;
      if (text !== "") {
        try {
          const parsed = JSON.parse(text) as { name?: unknown };
          name = typeof parsed.name === "string" && parsed.name !== "" ? parsed.name : dir;
        } catch {
          // a package.json that doesn't parse still makes its directory a package
          name = dir;
        }
      }
      nameByDir.set(dir, name);
    }
    return nameByDir.get(dir);
  };

  const packages: Record<string, string> = {};
  for (const path of paths) {
    const segments = path.split("/").slice(0, -1);
    for (let depth = segments.length; depth > 0; depth--) {
      const dir = segments.slice(0, depth).join("/");
      const name = packageAt(dir);
      if (name !== undefined) {
        packages[dir] = name;
        break;
      }
    }
  }
  return packages;
};

/** every file in the tree the review reads as its "after" side */
const filesAfter = (repo: string, options: ReviewOptions): string[] => {
  const tree =
    options.mode === "commit" ? options.ref
    : options.mode === "pr" ? options.head
    : options.mode === "conflict" && options.conflict?.resolution !== "worktree" ?
      options.conflict?.resolution
    : undefined;
  const listing =
    tree === undefined ?
      git(repo, "ls-files", "--cached", "--others", "--exclude-standard")
    : git(repo, "ls-tree", "-r", "--name-only", tree);
  return listing.split("\n").filter((line) => line !== "");
};

/**
 * the npm scope every package in the repo shares, if they all share one - not
 * just the packages this review touches, so a scope is only dropped where it
 * really does say nothing anywhere in the monorepo
 */
const sharedPackageScope = (repo: string, options: ReviewOptions): string | undefined => {
  const manifests = filesAfter(repo, options).filter(
    (path) => path.endsWith("/package.json") && !path.split("/").includes("node_modules"),
  );
  return withSidesAhead(repo, options, manifests, () => scopeOf(repo, options, manifests));
};

const scopeOf = (repo: string, options: ReviewOptions, manifests: string[]): string | undefined => {
  const scopes = new Set(
    manifests.map((path) => {
      try {
        const { name } = JSON.parse(sidesFor(repo, options, path).after) as { name?: unknown };
        return typeof name === "string" ? (/^(@[^/]+)\//.exec(name)?.[1] ?? "") : "";
      } catch {
        return "";
      }
    }),
  );
  const [only] = scopes;
  return scopes.size === 1 && only !== "" ? only : undefined;
};

/** what is changed in the working tree and not committed: against HEAD for a
    tracked file, against nothing for one git has never seen */
const uncommittedDiff = (repo: string, path: string): string =>
  git(repo, "ls-files", "--", path).trim() === "" ?
    git(repo, "diff", "--no-index", "--", "/dev/null", path)
  : git(repo, "diff", "HEAD", "--", path);

const onDisk = (repo: string, path: string): string => {
  const file = join(repo, path);
  return existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : "";
};

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

/**
 * what this review *is*, as a directory name.
 *
 * Derived from the scope rather than from where the html happens to be written,
 * so the same review rebuilt tomorrow - a fresh scratchpad, another port - finds
 * the ticks and notes it already has. The scope deliberately excludes the file
 * list: a pr picking up another commit is still that pr, and the reader's
 * progress through it should survive
 */
export const reviewId = (repo: string, options: ReviewOptions): string => {
  if (options.id !== undefined) {
    return options.id;
  }

  const conflictScope = (): string => {
    const refs = conflictRefsOf(options);
    // a rebase stops once per conflicting commit, and each stop is its own review
    return `conflict-${refs.incoming.slice(0, 9)}-${refs.current.slice(0, 9)}`;
  };
  const scope =
    options.mode === "conflict" ? conflictScope()
    : options.mode === "commit" ? `commit-${options.ref}`
    : options.mode === "pr" ?
      options.pr !== undefined ?
        `pr-${options.pr}`
      : `pr-${options.base}-${options.head}`
    : `worktree-${git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim()}`;

  // the repository, not this checkout of it: a pr reviewed from a worktree and
  // from the main checkout is the same review, and should resume as one
  const common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
  const home = common === "" ? resolve(repo) : dirname(common);

  // the hash disambiguates two repos of the same name; the readable half is for
  // whoever is looking at the directory
  const name = home.slice(home.lastIndexOf("/") + 1);
  return `${slug(name)}-${slug(scope)}-${sha256(`${home}|${scope}`).slice(0, 8)}`;
};

/** the repo's own page on GitHub (https://github.com/owner/name), from its
    origin remote - undefined for a repo with no origin, or one on any other
    forge: every other forge lays its pages out differently, and no link is
    better than a wrong one */
export const githubRepoUrl = (repo: string): string | undefined => {
  if (!git(repo, "remote").split("\n").includes("origin")) {
    return undefined;
  }
  const remote = git(repo, "remote", "get-url", "origin").trim();
  // git@host:owner/name.git, https://host/owner/name.git, ssh://git@host/owner/name
  const match = /(?:@|\/\/)(?<host>[^/:]+)[/:](?<owner>[^/]+)\/(?<name>.+?)(?:\.git)?$/.exec(remote);
  if (match?.groups === undefined || !match.groups.host?.includes("github")) {
    return undefined;
  }
  return `https://${match.groups.host}/${match.groups.owner}/${match.groups.name}`;
};

/** where this change can be read on the forge, from the origin remote */
export const webUrl = (repo: string, options: ReviewOptions): string | undefined => {
  if (options.github === "none" || options.mode === "worktree") {
    return undefined;
  }
  // a paused operation has nothing on the forge yet; a finished merge is a commit
  const mergeCommit =
    options.mode === "conflict" && options.conflict?.resolution !== "worktree" ?
      options.conflict?.resolution
    : undefined;
  if (options.mode === "conflict" && mergeCommit === undefined) {
    return undefined;
  }
  if (options.github !== undefined) {
    return options.github;
  }

  const base = githubRepoUrl(repo);
  if (base === undefined) {
    return undefined;
  }
  if (options.pr !== undefined) {
    return `${base}/pull/${options.pr}/files`;
  }
  if (options.mode === "commit" || mergeCommit !== undefined) {
    return `${base}/commit/${mergeCommit ?? options.ref}`;
  }
  return `${base}/compare/${options.base}...${options.head}`;
};

/** a trailing newline ends the last line rather than starting an empty one */
const linesOf = (text: string): string[] => {
  const lines = text.split("\n");
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
};

/** drop everything before the first hunk - the path is already on the row */
const stripHeader = (diff: string): string => {
  const lines = linesOf(diff);
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
  if (firstHunk !== -1) {
    return lines.slice(firstHunk).join("\n");
  }
  // no hunks (mode change, pure rename): keep whatever git said
  return lines.filter((line) => !line.startsWith("index ")).join("\n");
};

const counts = (diff: string): [number, number] => {
  const lines = linesOf(diff);
  return [
    lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length,
    lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length,
  ];
};

/** json escaped to sit inside an inline script block: no literal `<` survives,
    so a reviewed file can never close the block early or inject into it */
export const jsonBlock = (elementId: string, value: unknown): string =>
  `<script type="application/json" id="${elementId}">${JSON.stringify(value).replaceAll("<", "\\u003c")}</script>`;

/** one commit of a PR, as the groups json authors it: which commit, and the
    chapters for reading that commit on its own */
export type AuthoredCommit = {
  /** anything git resolves - a sha, usually */
  ref: string;
  /** which PR it belongs to, when several PRs' commits are read as one */
  pr?: string;
  groups: ReviewGroup[];
};

export type AuthoredGroups = {
  meta?: ReviewMeta;
  /** a review read as one lump: every file of the whole range, once */
  groups?: ReviewGroup[];
  /** or read commit by commit, which is what grows the commit bar. The two
      are alternatives; authoring both is a mistake worth refusing */
  commits?: AuthoredCommit[];
};

/** the groups a build works from, whichever way they were authored: every
    chapter in reading order, each tagged with the commit it reads */
export const authoredGroups = (authored: AuthoredGroups): ReviewGroup[] => {
  if (authored.commits !== undefined && authored.groups !== undefined) {
    throw new Error(
      "a groups json has either `groups` (the whole range at once) or `commits` (read commit by commit), not both",
    );
  }
  if (authored.commits === undefined) {
    return authored.groups ?? [];
  }
  return authored.commits.flatMap((commit) =>
    commit.groups.map((group) => ({
      ...group,
      commit: commit.ref,
      ...(commit.pr === undefined ? {} : { pr: commit.pr }),
    })),
  );
};

/**
 * a reading order for a PR nobody has written one for: every file it
 * changes, in path order, one chapter per directory, with no notes. Not a
 * guided review - the stack bar says so - but the PR is read in the page
 * like any other, never sent off to the forge, which a PR that has never
 * been pushed doesn't even have
 */
/** (titled by the caller with the PR's branch: a title would be a commit
    subject for a layer nobody has pushed, and the branch is what a PR of a
    stack is called in the page - see src/prName.ts) */
export const pathOrderOf = (repo: string, title: string, base: string, head: string): AuthoredGroups => ({
  meta: {
    title,
    lede: "No reading order has been written for this PR yet, so its files are in path order, one chapter per directory.",
  },
  groups: byDirectory(scopeFiles(repo, forkBaseOf(repo, base, head), head)),
});

/** the same, commit by commit: what the every-PR review reads such a PR
    through when the other PRs were authored commit by commit */
export const pathOrderByCommitOf = (repo: string, base: string, head: string): AuthoredCommit[] =>
  git(repo, "rev-list", "--reverse", "--no-merges", `${forkBaseOf(repo, base, head)}..${head}`)
    .split("\n")
    .filter((sha) => sha !== "")
    .map((sha) => ({ ref: sha, groups: byDirectory(parseNameStatus(git(repo, "show", "--format=", "--name-status", "-M", sha))) }))
    .filter((commit) => commit.groups.length > 0);

/** files in path order, a chapter per directory */
const byDirectory = (files: { path: string; status: string }[]): ReviewGroup[] => {
  const chapters = new Map<string, ReviewGroup["items"]>();
  for (const { path, status } of [...files].sort((a, b) =>
    a.path < b.path ? -1
    : a.path > b.path ? 1
    : 0,
  )) {
    const directory = dirname(path);
    chapters.set(directory, [...(chapters.get(directory) ?? []), { path, status }]);
  }
  return [...chapters].map(([directory, items]) => ({ title: directory === "." ? "the top level" : directory, items }));
};

export type CollectedReview = {
  payload: ReviewPayload;
  /** one inert block per embedded image, ids under `imageBlockPrefix` */
  imageBlocks: string[];
  forge: string | undefined;
  /** paths whose diff came back empty - usually a stale path in the groups */
  empty: string[];
  imageBytes: number;
  imagesOmitted: number;
  /** the commit this review's diff is measured from - see resolveBaseSha */
  baseSha: string;
};

/** each file may be listed once per commit. The page keys a file's tick,
    stats and before/after by its path and the commit it is read in, so a
    second listing within one commit would be a second row sharing all of that
    with the first - both tick together, and the header's count can never
    reach its total. The same file in two commits is a different matter: that
    is the same file read twice, which is the point of reading per commit */
export const rejectRepeatedPaths = (groups: ReviewGroup[]): void => {
  const chaptersByPath = new Map<string, string[]>();
  groups.forEach((group, index) => {
    for (const { path } of group.items) {
      const key = group.commit === undefined ? path : `${path} in ${group.commit}`;
      chaptersByPath.set(key, [
        ...(chaptersByPath.get(key) ?? []),
        `chapter ${index + 1} ("${group.title}")`,
      ]);
    }
  });
  const repeated = [...chaptersByPath].filter(([, chapters]) => chapters.length > 1);
  if (repeated.length > 0) {
    throw new Error(
      [
        `${repeated.length} file(s) listed more than once in the groups json - keep each in the one chapter it belongs to:`,
        ...repeated.map(([path, chapters]) => `  ${path}: ${chapters.join(", ")}`),
      ].join("\n"),
    );
  }
};

/** a commit as git would name it: a branch or tag it is the tip of, or how
    far behind one it is ("main~2"). Review refs fetched under refs/review,
    and held edits, backups and the like under refs/guided-review, are the
    skill's own bookkeeping, not names anyone gave it */
export const nameOfCommit = (repo: string, rev: string): SideRef => {
  const sha = git(repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).trim();
  if (sha === "") {
    return { name: rev, sha: "" };
  }
  let name = "";
  try {
    name = execFileSync(
      "git",
      [
        "name-rev",
        "--name-only",
        "--no-undefined",
        "--exclude=refs/review/*",
        "--exclude=refs/guided-review/*",
        "--exclude=refs/stash",
        sha,
      ],
      { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    name = "";
  }
  return { name: name === "" ? sha.slice(0, 9) : name.replace(/^remotes\//, "").replace(/^tags\//, ""), sha };
};

/** every commit from base to head, oldest first, with the paths each one
    changes (a rename under its new path) - one git call for the lot */
const historyOf = (
  repo: string,
  base: string,
  head: string,
): { sha: string; short: string; subject: string; files: string[] }[] =>
  git(repo, "log", "--reverse", "-M", "--name-only", "--format=%x00%H%x00%h%x00%s", `${base}..${head}`)
    .split("\u0000")
    .slice(1)
    .reduce<string[][]>((records, field, index) => {
      if (index % 3 === 0) {
        records.push([]);
      }
      records.at(-1)?.push(field);
      return records;
    }, [])
    .map(([sha = "", short = "", rest = ""]) => {
      const [subject = "", ...files] = rest.split("\n");
      return { sha, short, subject, files: files.filter((file) => file !== "") };
    });

/** each commit's added and removed lines, base to head - one git call */
const lineCountsOf = (repo: string, base: string, head: string): Map<string, [number, number]> =>
  new Map(
    git(repo, "log", "--reverse", "--shortstat", "--format=%x00%H", `${base}..${head}`)
      .split("\u0000")
      .slice(1)
      .map((record): [string, [number, number]] => {
        const [sha = "", ...rest] = record.split("\n");
        const stat = rest.join(" ");
        return [sha, [Number(/(\d+) insertion/.exec(stat)?.[1] ?? 0), Number(/(\d+) deletion/.exec(stat)?.[1] ?? 0)]];
      }),
  );

/** a PR's commits, files and lines, as its own diff counts them - from where
    it left its base */
export const sizeOf = (repo: string, base: string, head: string): ChangeSize | undefined => {
  try {
    return sizeBetween(repo, base, head);
  } catch {
    // a sibling never fetched, or offline: the bar just says less about it
    return undefined;
  }
};

const sizeBetween = (repo: string, base: string, head: string): ChangeSize => {
  const from = mergeBaseOf(repo, base, head);
  const stat = git(repo, "diff", "--shortstat", from, head);
  return {
    commits: Number(git(repo, "rev-list", "--count", `${from}..${head}`).trim()),
    files: Number(/(\d+) files? changed/.exec(stat)?.[1] ?? 0),
    added: Number(/(\d+) insertion/.exec(stat)?.[1] ?? 0),
    removed: Number(/(\d+) deletion/.exec(stat)?.[1] ?? 0),
  };
};

/** one PR whose commits go into the edit index: its review's key, and the
    refs its range runs between */
export type EditLayer = { key: string; base: string; head: string };

/**
 * where every file is edited across these PRs, each commit by commit. A PR
 * whose range can't be read - a sibling never fetched, offline - is left out
 * with a warning, rather than failing a build that is otherwise fine
 */
export const editIndexOf = (repo: string, layers: EditLayer[]): EditIndex => {
  const commits: EditCommit[] = [];
  const byPath: Record<string, number[]> = {};
  for (const layer of layers) {
    let history: ReturnType<typeof historyOf>;
    let lines: Map<string, [number, number]>;
    try {
      const from = mergeBaseOf(repo, layer.base, layer.head);
      history = historyOf(repo, from, layer.head);
      lines = lineCountsOf(repo, from, layer.head);
    } catch {
      console.error(`warning: couldn't read the commits of ${layer.key}; rows won't say where it edits them`);
      continue;
    }
    for (const [index, { sha, short, subject, files }] of history.entries()) {
      const at = commits.length;
      const [added = 0, removed = 0] = lines.get(sha) ?? [];
      commits.push({ sha, short, subject, review: layer.key, n: index + 1, of: history.length, added, removed });
      for (const path of files) {
        (byPath[path] ??= []).push(at);
      }
    }
  }
  return { commits, byPath };
};

const refExists = (repo: string, ref: string): boolean =>
  git(repo, "rev-parse", "--verify", "--quiet", ref).trim() !== "";

/** whether `ancestor` is in `of`'s history - git says so by exit status
    alone, which `git()` can't tell from an empty answer */
const isAncestor = (repo: string, ancestor: string, of: string): boolean => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, of], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** a layer's own branch, here in this checkout - the stack as the reader has
    it, which is what is reviewed whenever there is one: pushed or not, ahead
    of its PR or not. A fork's PR can share a branch name with something
    unrelated here, so it never counts */
const localBranchOf = (repo: string, entry: StackEntry): string | undefined =>
  entry.fork !== true && refExists(repo, `refs/heads/${entry.head}`) ? entry.head : undefined;

/** the ref a stack layer's head is read from: its local branch where this
    checkout has one, else - a PR nobody has checked out here - its head as
    fetched from the forge (resolvePr.sh's convention) */
export const stackHeadRef = (repo: string, entry: StackEntry): string =>
  localBranchOf(repo, entry) ?? (entry.number === undefined ? entry.head : `refs/review/pr${entry.number}`);

/**
 * of the candidate bases, the one whose fork point with `head` is nearest to
 * it - so a three-dot diff from it holds only the head's own commits. The
 * trunk is usually best read from the remote (a local main left behind
 * would count every commit since as the head's), but a branch the head was
 * rebased onto locally is best read locally (its remote copy, behind, would
 * count the branch's unpushed commits as the head's)
 */
export const nearestBase = (repo: string, candidates: string[], head: string): string | undefined => {
  const found = candidates.filter((ref) => refExists(repo, ref));
  let best: { ref: string; at: string } | undefined;
  for (const ref of found) {
    const at = git(repo, "merge-base", ref, head).trim();
    if (at === "") {
      continue;
    }
    if (best === undefined || (at !== best.at && isAncestor(repo, best.at, at))) {
      best = { ref, at };
    }
  }
  return best?.ref ?? found[0];
};

/** the trunk a stack's bottom layer sits on: the remote's copy or the local
    branch, whichever the bottom layer forks from nearer its head - a stack
    nobody has pushed only has the local branch */
export const stackTrunkRef = (repo: string, trunk: string, bottomHead?: string): string => {
  // a local-only stack usually has no remote at all; fetching anyway would
  // print git's "'origin' does not appear to be a git repository" over a
  // build that is going fine
  if (git(repo, "remote").split("\n").includes("origin")) {
    try {
      git(repo, "fetch", "--quiet", "origin", `${trunk}:refs/remotes/origin/${trunk}`);
    } catch {
      try {
        git(repo, "fetch", "--quiet", "origin", trunk);
      } catch {
        /* offline - whatever was fetched before is what there is */
      }
    }
  }
  const candidates = [`origin/${trunk}`, trunk];
  if (bottomHead !== undefined) {
    return nearestBase(repo, candidates, bottomHead) ?? trunk;
  }
  return refExists(repo, `origin/${trunk}`) ? `origin/${trunk}` : trunk;
};

/**
 * makes every layer's head readable where stackHeadRef reads it. A layer
 * with a branch here is read from it - nothing to fetch. One without is a PR
 * fetched from the forge: strict, one that can't be had is an error;
 * otherwise a warning, for a build that only wants the layer for its edit
 * index
 */
export const fetchStackRefs = (repo: string, entries: StackEntry[], strict: boolean): void => {
  const fail = (message: string, cause?: unknown): void => {
    if (strict) {
      throw new Error(message, { cause });
    }
    console.error(`warning: ${message}`);
  };
  for (const entry of entries) {
    if (localBranchOf(repo, entry) !== undefined) {
      continue;
    }
    if (entry.number === undefined) {
      fail(`${entry.head} is not a branch here - a local stack is reviewed from its own checkout`);
      continue;
    }
    const ref = stackHeadRef(repo, entry);
    try {
      git(repo, "fetch", "--quiet", "--force", "origin", `refs/pull/${entry.number}/head:${ref}`);
    } catch (error) {
      // offline is survivable if an earlier fetch left the ref behind
      if (!refExists(repo, ref)) {
        fail(`could not fetch pr ${entry.number} and no ${ref} exists locally`, error);
        continue;
      }
      console.error(`warning: fetching pr ${entry.number} failed; using the existing local ref`);
    }
  }
};

const quietGit = (repo: string, ...args: string[]): string | undefined => {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
};

/**
 * where a branch here was pushed to - the remote's copy of it. That is the
 * branch `git push` would update, or failing that the remote's branch of the
 * same name. Not the upstream as such: a branch started from origin/main
 * tracks origin/main, and is not pushed there
 */
const remoteCopyOf = (repo: string, branch: string): string | undefined => {
  const push = quietGit(repo, "rev-parse", "--symbolic-full-name", `${branch}@{push}`);
  const upstream = quietGit(repo, "rev-parse", "--symbolic-full-name", `${branch}@{upstream}`);
  return [
    push,
    upstream !== undefined && upstream.startsWith("refs/remotes/") && upstream.endsWith(`/${branch}`) ? upstream : undefined,
    `refs/remotes/origin/${branch}`,
  ].find((ref): ref is string => ref !== undefined && ref !== "" && refExists(repo, ref));
};

/**
 * a branch here against its remote's copy: what isn't pushed, what the
 * remote has that the branch no longer does (it was amended or rebased since
 * the push), and when this clone last pushed it, as the remote-tracking
 * ref's reflog remembers. Undefined where there is no such branch here to
 * ask about (a PR read from the forge is, by definition, what was pushed)
 */
export const pushStateOf = (repo: string, branch: string | undefined): PushState | undefined => {
  if (branch === undefined || !refExists(repo, `refs/heads/${branch}`)) {
    return undefined;
  }
  const remote = remoteCopyOf(repo, branch);
  if (remote === undefined) {
    return { ahead: Number(git(repo, "rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes").trim()), behind: 0 };
  }
  const [behind = "0", ahead = "0"] = git(repo, "rev-list", "--left-right", "--count", `${remote}...refs/heads/${branch}`)
    .trim()
    .split(/\s+/);
  // newest first: `<ref>@{<epoch seconds>}`, then what moved it
  const moves = (quietGit(repo, "log", "-g", "--date=unix", "--format=%gd%x00%gs", remote) ?? "")
    .split("\n")
    .flatMap((line) => {
      const [selector = "", subject = ""] = line.split("\0");
      const seconds = /@\{(\d+)\}$/.exec(selector)?.[1];
      return seconds === undefined ? [] : [{ at: Number(seconds) * 1_000, push: subject.startsWith("update by push") }];
    });
  const pushedAt = moves.find((move) => move.push)?.at;
  const seenAt = moves[0]?.at;
  return {
    remote: remote.replace(/^refs\/remotes\//, ""),
    ahead: Number(ahead),
    behind: Number(behind),
    ...(pushedAt === undefined ? {} : { pushedAt }),
    ...(seenAt === undefined ? {} : { seenAt }),
  };
};

/** a push state that the forge is behind: commits here not on the remote's copy, or no copy at all */
export const isBehindHere = (state: PushState | undefined): boolean =>
  state !== undefined && (state.remote === undefined || state.ahead > 0);

/** a shell entry's push fields, for a PR read from its branch here */
export const pushFieldsOf = (repo: string, branch: string | undefined): { unpushed?: true; push?: PushState } => {
  const push = pushStateOf(repo, branch);
  return push === undefined ? {} : { push, ...(isBehindHere(push) ? { unpushed: true as const } : {}) };
};

/**
 * whether a branch has commits its remote doesn't: never pushed at all, or
 * pushed and then added to - which is a PR the forge shows behind what is
 * reviewed here. Undefined where there is no such branch here to ask about
 */
export const isUnpushed = (repo: string, branch: string | undefined): boolean | undefined => {
  const state = pushStateOf(repo, branch);
  return state === undefined ? undefined : isBehindHere(state);
};

/**
 * what a review of a PR is made from, as one hash: its range's diff, as
 * `git diff --raw` names each file by blob (so not the commits it is in, nor
 * where the range starts), the package.json files either side (which name
 * its rows' packages), its reading order and what it leaves out, and the
 * build's options. Two builds with the same fingerprint make the same review,
 * but for what names commits - see previousBuild.ts. Undefined for anything
 * but a PR, which is only ever built afresh
 */
export const fingerprintOf = (
  repo: string,
  options: ReviewOptions,
  authored: AuthoredGroups,
  imageBlockPrefix: string,
  version: string,
): string | undefined => {
  if (options.mode !== "pr" || options.head === undefined) {
    return undefined;
  }
  const fork = mergeBaseOf(repo, options.base ?? "", options.head);
  const manifests = (rev: string): string[] =>
    git(repo, "ls-tree", "-r", "-z", rev)
      .split("\0")
      .filter((entry) => {
        const path = entry.split("\t")[1] ?? "";
        return /(^|\/)package\.json$/.test(path) && !path.split("/").includes("node_modules");
      });
  return sha256(
    JSON.stringify({
      version,
      base: options.base,
      head: options.head,
      pr: options.pr ?? null,
      id: options.id ?? null,
      github: options.github ?? null,
      leftOut: options.leftOut ?? null,
      maxSideLines: options.maxSideLines,
      maxImages: options.maxImages,
      imageBlockPrefix,
      repo: resolve(repo),
      authored,
      diff: git(repo, "diff", "--raw", "-M", "--no-abbrev", "-z", fork, options.head),
      manifests: [manifests(fork), manifests(options.head)],
    }),
  );
};

/** a kept review with what names commits worked out again: where its range
    starts and ends, as its diff editors' headers say */
export const refreshedPayload = (repo: string, options: ReviewOptions, payload: ReviewPayload): ReviewPayload | undefined => {
  const checks = payload.renameChecks;
  const head = git(repo, "rev-parse", `${options.head ?? "HEAD"}^{commit}`).trim();
  // its renames were checked against the branch as it was: where the branch
  // moved under them, they are checked against it as it is
  if (checks !== undefined && !renameChecksHold(repo, checks, checks.at, head)) {
    return undefined;
  }
  const refs = sideRefsOf(repo, options);
  return {
    ...payload,
    ...(refs === undefined ? {} : { refs }),
    ...(checks === undefined ? {} : { renameChecks: { ...checks, at: head } }),
  };
};

/** the commit a review's before side is read at */
export const baseShaOf = (repo: string, options: ReviewOptions): string => resolveBaseSha(repo, options);

/** what a scope's diffs are between, named. A branch given by name keeps
    that name, where name-rev might pick another ref at the same commit */
const sideRefsOf = (repo: string, options: ReviewOptions): SideRefs | undefined => {
  if (options.mode === "commit") {
    return { before: nameOfCommit(repo, `${options.ref}^`), after: nameOfCommit(repo, options.ref ?? "HEAD") };
  }
  if (options.mode === "pr") {
    const head = nameOfCommit(repo, options.head ?? "HEAD");
    const branch = headBranchOf(repo, options.head ?? "HEAD");
    return {
      before: nameOfCommit(repo, mergeBaseOf(repo, options.base ?? "", options.head ?? "")),
      after: /^[0-9a-f]{7,40}$/.test(branch) ? head : { name: shortRef(branch), sha: head.sha },
    };
  }
  if (options.mode === "worktree") {
    return { before: nameOfCommit(repo, "HEAD"), after: { name: "working tree", sha: "" } };
  }
  const refs = options.conflict;
  return refs === undefined ? undefined : (
      {
        before: { name: refs.info.current.label, sha: refs.current },
        after: { name: refs.resolution === "worktree" ? "resolution (working tree)" : "resolution", sha: refs.resolution === "worktree" ? "" : refs.resolution },
      }
    );
};

/** what to look for moved code across: the review's own range, or the one
    commit a chapter reads. A conflict's resolution moves nothing of its own */
const moveScopeOf = (options: ReviewOptions, commit: string | undefined): MoveScope | undefined =>
  commit === uncommittedRef ? { mode: "worktree" }
  : commit !== undefined ? { mode: "commit", ref: commit }
  : options.mode === "commit" ? { mode: "commit", ref: options.ref ?? "HEAD" }
  : options.mode === "pr" ? { mode: "pr", base: options.base ?? "", head: options.head ?? "" }
  : options.mode === "worktree" ? { mode: "worktree" }
  : undefined;

/** where each file the scope renamed came from, by the path it has now */
const renamesIn = (repo: string, scope: MoveScope): Map<string, string> => {
  const listing =
    scope.mode === "commit" ? git(repo, "show", "--format=", "--name-status", "-M", scope.ref)
    : scope.mode === "pr" ? git(repo, "diff", "--name-status", "-M", mergeBaseOf(repo, scope.base, scope.head), scope.head)
    : git(repo, "diff", "--name-status", "-M", "HEAD");
  const renames = new Map<string, string>();
  for (const line of linesOf(listing)) {
    const [status = "", from, to] = line.split("\t");
    if (status.startsWith("R") && from !== undefined && to !== undefined) {
      renames.set(to, from);
    }
  }
  return renames;
};

/** the rev a scope's "before" side is read at */
const beforeRevOf = (repo: string, scope: MoveScope): string =>
  scope.mode === "commit" ? `${scope.ref}^`
  : scope.mode === "pr" ? mergeBaseOf(repo, scope.base, scope.head)
  : "HEAD";

/** a renamed file's diff, followed from its old path - diffed under its new
    path alone it reads as all new */
const renamedDiff = (repo: string, scope: MoveScope, from: string, to: string): string =>
  scope.mode === "commit" ? git(repo, "show", "--format=", "-M", scope.ref, "--", from, to)
  : scope.mode === "pr" ? git(repo, "diff", "-M", mergeBaseOf(repo, scope.base, scope.head), scope.head, "--", from, to)
  : git(repo, "diff", "-M", "HEAD", "--", from, to);

/** each listed file's moved code, keyed as its sides are. Found across the
    whole scope, not just the listed files, so a block moved out of a file the
    review leaves out still marks where it landed */
const movesFor = (
  repo: string,
  options: ReviewOptions,
  groups: ReviewGroup[],
): {
  moves: Record<string, MovedRun[]>;
  mechanical: Record<string, string>;
  renameChecks?: ReviewPayload["renameChecks"];
} => {
  const moves: Record<string, MovedRun[]> = {};
  const mechanical: Record<string, string> = {};
  let renameChecks: ReviewPayload["renameChecks"];
  for (const commit of new Set(groups.map((group) => group.commit))) {
    const scope = moveScopeOf(options, commit);
    if (scope === undefined) {
      continue;
    }
    const lines = collectDiffLines(repo, scope);
    const found = findMoves(lines.removed, lines.added);
    const byRow = movedRunsByRow(found);
    // the branch as the scope reads it, for whether a renamed name is gone
    const at = scope.mode === "commit" ? scope.ref : scope.mode === "pr" ? scope.head : undefined;
    // a PR's range is read at its head, which a rebase moves under the same
    // diff: what its renames found is kept, to be checked again then
    const checks: RenameChecks | undefined = commit === undefined && scope.mode === "pr" ? { used: [], unused: [] } : undefined;
    const plain = findMechanical(repo, lines, found, at, checks);
    if (checks !== undefined && at !== undefined && checks.used.length + checks.unused.length > 0) {
      renameChecks = { at: git(repo, "rev-parse", `${at}^{commit}`).trim(), ...checks };
    }
    for (const group of groups.filter((candidate) => candidate.commit === commit)) {
      for (const { path } of group.items) {
        const runs = byRow[path];
        if (runs !== undefined) {
          moves[sideKey(path, commit)] = runs;
        }
        const reason = plain[path];
        if (reason !== undefined) {
          mechanical[sideKey(path, commit)] = reason;
        }
      }
    }
  }
  return { moves, mechanical, ...(renameChecks === undefined ? {} : { renameChecks }) };
};

/** every mechanical part of one review: diffs, sides, stats, links, images */
export const collectReview = (
  repo: string,
  options: ReviewOptions,
  authored: AuthoredGroups,
  /** unique per review in the page, so image block ids can't collide */
  imageBlockPrefix: string,
): CollectedReview => {
  // one commit's chapters read that commit alone; `git show` is the whole of
  // what that means, whatever range the review as a whole covers
  const commits: ReviewCommit[] = (authored.commits ?? []).map((authoredCommit) => {
    if (authoredCommit.ref === uncommittedRef) {
      return {
        sha: uncommittedRef,
        short: "uncommitted",
        subject: "changed here, not committed yet",
        refs: { before: nameOfCommit(repo, "HEAD"), after: { name: "working tree", sha: "" } },
        ...(authoredCommit.pr === undefined ? {} : { pr: authoredCommit.pr }),
      };
    }
    const sha = git(repo, "rev-parse", `${authoredCommit.ref}^{commit}`).trim();
    const [short = "", subject = ""] = git(repo, "log", "-1", "--format=%h%x00%s", sha)
      .trim()
      .split("\u0000");
    return {
      sha,
      short,
      subject,
      refs: { before: nameOfCommit(repo, `${sha}^`), after: nameOfCommit(repo, sha) },
      ...(authoredCommit.pr === undefined ? {} : { pr: authoredCommit.pr }),
    };
  });
  const shaOfRef = new Map(
    (authored.commits ?? []).map((authoredCommit, index) => [
      authoredCommit.ref,
      commits[index]?.sha ?? authoredCommit.ref,
    ]),
  );

  const groups = authoredGroups(authored).map((group) =>
    group.commit === undefined ? group : (
      { ...group, commit: shaOfRef.get(group.commit) ?? group.commit }
    ),
  );
  rejectRepeatedPaths(groups);
  const meta = authored.meta ?? { title: "guided review" };

  const sides: Record<string, ReviewPayload["sides"][string]> = {};
  const renamedFrom: Record<string, string> = {};
  const renamesByCommit = new Map<string | undefined, Map<string, string>>();
  const renamesFor = (commit: string | undefined): Map<string, string> => {
    const scope = moveScopeOf(options, commit);
    if (scope === undefined) {
      return new Map();
    }
    const known = renamesByCommit.get(commit) ?? renamesIn(repo, scope);
    renamesByCommit.set(commit, known);
    return known;
  };
  const stats: Record<string, [number, number]> = {};
  const links: Record<string, string> = {};
  const images: Record<string, ImageRow> = {};
  const imageBlocks: string[] = [];
  const empty: string[] = [];
  let imagesOmitted = 0;
  let imageBytes = 0;
  const forge = webUrl(repo, options);
  const imageSources = imageVersionSources(repo, options);
  const conflictKinds: Record<string, ConflictFileKind> =
    options.mode === "conflict" ?
      Object.fromEntries(
        conflictFiles(repo, conflictRefsOf(options)).map(({ path, kind }) => [path, kind]),
      )
    : {};

  // every side of every row read in one go, and every row's counts from one
  // diff of the range (or of each commit) - not a git process per file
  const fork = options.mode === "pr" ? mergeBaseOf(repo, options.base ?? "", options.head ?? "") : undefined;
  readAhead(
    repo,
    groups.flatMap((group) =>
      group.items.flatMap(({ path }) => {
        if (isImagePath(path)) {
          return [];
        }
        const scope = moveScopeOf(options, group.commit);
        const from = renamesFor(group.commit).get(path);
        const renamed = from !== undefined && scope !== undefined ? [`${beforeRevOf(repo, scope)}:${from}`] : [];
        return (
          group.commit === undefined ?
            options.mode === "pr" ? [`${fork}:${path}`, `${options.head}:${path}`, ...renamed]
            : options.mode === "commit" ? [`${options.ref}^:${path}`, `${options.ref}:${path}`, ...renamed]
            : []
          : group.commit === uncommittedRef ? [`HEAD:${path}`]
          : [`${group.commit}^:${path}`, `${group.commit}:${path}`, ...renamed]
        );
      }),
    ),
  );
  const rangeCounts = options.mode === "pr" ? numstatOf(repo, ["diff", fork ?? "", options.head ?? ""]) : undefined;
  const commitCounts = new Map<string, Map<string, [number, number]>>();
  const countsIn = (commit: string): Map<string, [number, number]> => {
    const known = commitCounts.get(commit) ?? numstatOf(repo, ["show", "--format=", commit]);
    commitCounts.set(commit, known);
    return known;
  };

  try {
  for (const group of groups) {
    const { commit } = group;
    for (const item of group.items) {
      const { path, status } = item;
      const key = sideKey(path, commit);

      if (isImagePath(path)) {
        stats[key] = [0, 0];
        if (forge !== undefined) {
          links[key] = `${forge}#diff-${sha256(path)}`;
        }
        if (imageBlocks.length >= options.maxImages) {
          imagesOmitted += 1;
          images[path] = { block: "", versions: [], from: 0, to: 0 };
          continue;
        }
        const blockId = `${imageBlockPrefix}-${imageBlocks.length}`;
        const { row, blobs } = imageRowFor(
          imageSources.sources,
          imageSources.fromLabel,
          imageSources.toLabel,
          path,
          blockId,
        );
        images[path] = row;
        const uris = blobs.map(
          (blob) => `data:${imageMimeOf(path)};base64,${blob.toString("base64")}`,
        );
        imageBytes += blobs.reduce((sum, blob) => sum + blob.length, 0);
        imageBlocks.push(jsonBlock(blockId, uris));
        continue;
      }

      const scope = moveScopeOf(options, commit);
      const from = renamesFor(commit).get(path);
      if (from !== undefined) {
        renamedFrom[key] = from;
      }
      // counted from the range's (or the commit's) one diff where there is
      // one - a file it doesn't list has no diff at all
      const listedIn =
        from !== undefined ? undefined
        : commit === undefined ? rangeCounts
        : commit === uncommittedRef ? undefined
        : countsIn(commit);
      if (listedIn !== undefined) {
        const counted = listedIn.get(path);
        if (counted === undefined) {
          empty.push(commit === undefined ? path : `${path} in ${commit.slice(0, 9)}`);
        }
        stats[key] = counted ?? [0, 0];
      } else {
        const body = stripHeader(
          from !== undefined && scope !== undefined ? renamedDiff(repo, scope, from, path)
          : commit === undefined ? diffFor(repo, options, path, status)
          : commit === uncommittedRef ? uncommittedDiff(repo, path)
          : git(repo, "show", commit, "--", path),
        );
        if (body.trim() === "") {
          empty.push(commit === undefined ? path : `${path} in ${commit.slice(0, 9)}`);
        }
        stats[key] = counts(body);
      }

      // whole-file sides feed monaco's diff editor; past the cap the row says
      // to read the file in the tree instead
      const followed =
        commit === undefined ? sidesFor(repo, options, path)
        : commit === uncommittedRef ?
          {
            before: gitShow(repo, `HEAD:${path}`),
            after: onDisk(repo, path),
          }
        : {
            before: gitShow(repo, `${commit}^:${path}`),
            after: gitShow(repo, `${commit}:${path}`),
          };
      // a renamed file's before is whatever it was called then
      const side =
        from !== undefined && scope !== undefined ?
          { ...followed, before: gitShow(repo, `${beforeRevOf(repo, scope)}:${from}`) }
        : followed;
      const longest = Math.max(
        ...[side.before, side.after, side.incoming ?? ""].map((text) => text.split("\n").length - 1),
      );
      if (longest <= options.maxSideLines) {
        // the hash lets a served page refuse to save over a file that moved on
        // disk after the review was built
        sides[key] = { ...side, sha: sha256(side.after) };
      }

      if (forge !== undefined) {
        links[key] = `${forge}#diff-${sha256(path)}`;
      }
    }
  }
  } finally {
    blobsAhead.clear();
  }

  // what the scope held that the reading order leaves out - only where a
  // served page follows the scope at all (see baseRefOf)
  const baseSha = resolveBaseSha(repo, options);
  const sideRefs = sideRefsOf(repo, options);
  const analysed = movesFor(repo, options, groups);
  const listed = new Set(groups.flatMap((group) => group.items.map((item) => item.path)));
  const leftOut =
    options.leftOut !== undefined ? options.leftOut
    : commits.length === 0 && baseRefOf(options) !== undefined ?
      scopeFiles(repo, baseSha, options.mode === "pr" ? options.head : undefined)
        .map((file) => file.path)
        .filter((path) => !listed.has(path))
    : [];

  return {
    payload: {
      id: reviewId(repo, options),
      meta,
      groups,
      sides,
      stats,
      moves: analysed.moves,
      mechanical: analysed.mechanical,
      ...(analysed.renameChecks === undefined ? {} : { renameChecks: analysed.renameChecks }),
      ...(sideRefs === undefined ? {} : { refs: sideRefs }),
      renamedFrom,
      ...(leftOut.length === 0 ? {} : { leftOut }),
      links,
      images,
      repoRoot: resolve(repo),
      ...(commits.length === 0 ? {} : { commits }),
      packages: packagesFor(
        repo,
        options,
        groups.flatMap((group) => group.items.map((item) => item.path)),
      ),
      packageScope: sharedPackageScope(repo, options),
      ...(options.conflict === undefined ?
        {}
      : { conflict: { ...options.conflict.info, files: conflictKinds } }),
    },
    imageBlocks,
    forge,
    empty,
    imageBytes,
    imagesOmitted,
    baseSha,
  };
};

/** one layer of a stack, as resolveStack.ts prints it. A layer that is only
    local - its branch exists, nobody has pushed a PR for it - has no `number`
    and no `url`; everything downstream keys off `key` instead, so a stack can
    be reviewed long before any of it reaches a forge */
export type StackEntry = {
  /** identity: a PR's number as a string, else the branch as a slug */
  key: string;
  /** how the stack bar names it: "#34", else the branch */
  label: string;
  /** the PR number, where there is a PR */
  number?: number;
  title: string;
  /** the PR page, empty for a local-only layer */
  url: string;
  /** the branch this layer sits on - the layer below's head, or the trunk */
  base: string;
  /** this layer's own branch */
  head: string;
  /** a PR from another repo: its branch name says nothing about any branch
      here, so it is always read from the forge */
  fork?: boolean;
};

/** resolveStack.ts's output - the stack file both builders read */
export type ResolvedStack = {
  /** the `key` of the layer the stack was resolved from */
  current: string;
  entries: StackEntry[];
  /** resolveStack.ts's own arguments - `--stack`, or the PR it started from -
      so the server can resolve the stack again while the page is served.
      Absent from a stack.json written before this */
  resolvedWith?: string[];
};

export const readResolvedStack = (path: string): ResolvedStack =>
  JSON.parse(readFileSync(path, "utf8")) as ResolvedStack;

/** the tab icon: the same mark the header links to the game with, inlined
    like everything else the page needs, so a review opened straight from disk
    has it too - a served /favicon.ico would leave the file form blank */
const faviconDataUri = (): string => {
  const iconPath = join(dirname(fileURLToPath(import.meta.url)), "src", "favicon.png");
  return `data:image/png;base64,${readFileSync(iconPath).toString("base64")}`;
};

export const page = (
  shell: ReviewShell,
  /** the carried reviews' payload blocks, each followed by its image blocks */
  reviewBlocks: string[],
  script: string,
  css: string,
): string =>
  [
    // without the charset (and utf-8 in and out of every file here) a file://
    // open guesses windows-1252, and every dash and arrow turns to mojibake
    `<meta charset="utf-8" />`,
    `<title>guided review</title>`,
    `<link rel="icon" href="${faviconDataUri()}" />`,
    `<style>${css}</style>`,
    `<div id="app"></div>`,
    // serve.ts replaces this with the page's window.__reviewServer bootstrap
    `<!--REVIEW_SERVER-->`,
    jsonBlock("shell", shell),
    // review payloads and image data stay out of the executable script, one
    // inert block each, parsed only when needed
    ...reviewBlocks,
    `<script type="module">${script}</script>`,
    "",
  ].join("\n");

/** the block element id a carried review's payload lives at */
export const reviewBlockId = (key: string): string => `review-${key}`;

/** a branch name as a review key: usable in an element id and a url */
export const branchKey = (branch: string): string =>
  branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "branch";

/** the contents tree's file-type icons come from this skill's own
    bootstrap-icons install - a dependency, so its absence is a build failure */
export const readIconFont = (): string => {
  const iconFontPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "node_modules",
    "bootstrap-icons",
    "font",
    "fonts",
    "bootstrap-icons.woff2",
  );
  if (!existsSync(iconFontPath)) {
    throw new Error(
      `bootstrap-icons is not installed at ${iconFontPath} - run \`pnpm install --ignore-workspace\` in the skill directory`,
    );
  }
  return readFileSync(iconFontPath).toString("base64");
};

/** fills the icon-font placeholder the stylesheet carries */
export const finishCss = (css: string): string => css.replace("ICONFONT_B64", readIconFont());
