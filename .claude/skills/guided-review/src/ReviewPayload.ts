/* the shapes build.ts embeds in the page, and the page reads back out of it.
   No runtime code lives here - build.ts imports these types directly under
   plain node, and a module with side effects (payload.ts reads the DOM) would
   execute on import even when only its types are wanted. */

export type FileStatus = "A" | "D" | "M" | "R";

export type ReviewItem = {
  path: string;
  status: string;
  /** why this file is here and what to look at, as html */
  note?: string;
  /** reviewing a whole stack at once: which of its PRs changed this file, in
      stack order. Absent in a single PR's own review, where every file is
      that PR's by definition */
  layers?: {
    /** its place in the stack, as the page says it: "PR 2/3" */
    label: string;
    /** which PR that is - a number, or the branch of one not pushed yet */
    name: string;
  }[];
};

export type ReviewGroup = {
  title: string;
  /** the page's own last chapter of files that came into scope after the
      review was written - never authored, and rebuilt as the scope changes */
  live?: boolean;
  /** one of the page's own chapters for a stop of the commit bar - the
      reading order filtered to that stop's files - never shown under "all" */
  stop?: boolean;
  /** html */
  blurb?: string;
  items: ReviewItem[];
  /** the commit this chapter reads, when the review is authored per commit -
      the sha of one of the review's own `commits` */
  commit?: string;
  /** which PR of a stack this chapter came from, in the every-PR review -
      what the page bands the reading order by */
  pr?: string;
};

/** the commit bar's last stop, when a review asks for it: what is changed in
    the working tree and not committed at all. Authored as this `ref`, read
    from disk rather than from history - and so the one per-commit view whose
    rows can still be edited */
export const uncommittedRef = "uncommitted";

/** a served review's own last two stops: what is staged (HEAD to the index),
    and what is in the working tree beyond that (the index to the disk) */
export const stagedRef = "staged";
export const workingRef = "working";

/** one stop of a served review's commit bar - a commit of the branch, or the
    staged or working changes - and the files it changes, as the server lists
    them each poll */
export type ReviewStop = {
  key: string;
  /** short: a short sha, or "staged" / "working" */
  label: string;
  subject: string;
  refs: SideRefs;
  files: { path: string; status: string; from?: string; sha?: string }[];
};

/** a PR's held edits, as the server lists them each poll: saved from the
    page into the PR, not committed yet, and held against one of its commits
    (the one being read when they were made) */
export type HeldEdits = {
  branch: string;
  /** the commit they were made against - the commit bar shows them right
      after it - and the commit holding them, which moves with every save */
  anchor: string;
  commit: string;
  short: string;
  subject: string;
  /** held against the PR's last commit, so its whole-PR rows show them */
  tip: boolean;
  files: { path: string; status: string; from?: string }[];
  /** made on a version of the commit the PR no longer has - rewritten or
      dropped since - and not carried onto what it became: what that is,
      where known, and the files where the two edit the same lines */
  stranded?: { rewrittenAs?: string; clash: string[] };
  /** when they were last saved, seconds since the epoch */
  madeAt?: number;
};

/** where a PR's edits made at one of its commits are read on the commit bar
    - a PR can have edits at any number of its commits. ':' can't be in a
    branch name, so the two come apart again */
export const heldKey = (branch: string, anchor: string): string => `held:${anchor}:${branch}`;

export const isHeldKey = (key: string | undefined): boolean => key?.startsWith("held:") === true;

/** a held key's branch and commit - a page from before edits were kept per
    commit named the branch alone */
export const parseHeldKey = (key: string): { branch: string; anchor?: string } | undefined => {
  if (!isHeldKey(key)) {
    return undefined;
  }
  const rest = key.slice("held:".length);
  const keyed = /^(?<anchor>[0-9a-f]{40}):(?<branch>.+)$/.exec(rest)?.groups;
  return keyed?.anchor !== undefined && keyed.branch !== undefined ? { branch: keyed.branch, anchor: keyed.anchor } : { branch: rest };
};

/** the kept edits a held key names, of those listed */
export const heldOfKey = <Held extends { branch: string; anchor: string }>(holds: readonly Held[], key: string): Held | undefined => {
  const named = parseHeldKey(key);
  return named === undefined ? undefined : holds.find((held) => held.branch === named.branch && (named.anchor === undefined || held.anchor === named.anchor));
};

/** one commit of a PR, as its own thing to read */
/** one side of a diff, named the way git names it - a branch, a tag, or
    "main~2" - with the commit it is, so the page can say exactly what it is
    comparing. A sha with no name at all is a commit nothing refers to, and
    shows as just that */
export type SideRef = { name: string; sha: string };

/** what a diff's two sides are */
export type SideRefs = { before: SideRef; after: SideRef };

export type ReviewCommit = {
  sha: string;
  short: string;
  subject: string;
  /** the PR this commit belongs to, in the every-PR review */
  pr?: string;
  /** its parent and itself, named - what its rows' diffs are between */
  refs?: SideRefs;
};

export type ReviewMeta = {
  title: string;
  /** the reader agreed to have the mechanical files ticked as read from the
      start - a review with no ticks yet begins with them ticked */
  preTickMechanical?: boolean;
  headerTitle?: string;
  eyebrow?: string;
  /** html */
  lede?: string;
  /** html, each */
  facts?: string[];
  /** html */
  footer?: string;
};

/** a file's whole before and after, for the diff editor to work from */
export type Side = {
  before: string;
  after: string;
  /** what the modified side hashed to when the review was built */
  sha: string;
  /** a conflict review's incoming side - `before` is then the current side
      and `after` the resolution */
  incoming?: string;
  /** a conflict review's common ancestor of current and incoming */
  ancestor?: string;
  /** where the file was on the current side, when a move on the other side
      means that isn't where the resolution has it */
  currentPath?: string;
  /** likewise for the incoming side */
  incomingPath?: string;
};

/** why a file is in a conflict review: git could not merge it on its own, or
    it merged cleanly (or wasn't touched) and the resolver changed it anyway */
export type ConflictFileKind = "conflicted" | "edited";

export type ConflictSideLabel = {
  /** short, for the pane heading - a branch name or short sha */
  label: string;
  /** what the side is, for the heading's tooltip */
  detail: string;
};

/** a conflict-resolution review: what was being combined, and how */
export type ConflictInfo = {
  operation: string;
  current: ConflictSideLabel;
  incoming: ConflictSideLabel;
  files: Record<string, ConflictFileKind>;
};

/** one comparable version of an image file */
export type ImageVersion = {
  /** short chooser label, eg "production", "main", "branch" */
  label: string;
  /** what the label resolved to, shown as the chooser tooltip */
  description: string;
  /** index into the row's blob block; byte-identical versions share one */
  blob: number;
  bytes: number;
};

/**
 * an image file's comparable versions. The data uris live in their own inert
 * json block (`block` names its element), parsed only when the row needs them,
 * so evaluating the payload never touches image data. An empty `versions`
 * means the image was left out of the page by the --max-images cap.
 */
export type ImageRow = {
  block: string;
  /** oldest first - the chooser's column order */
  versions: ImageVersion[];
  /** index into versions: the default "from" side of the comparison */
  from: number;
  /** index into versions: the default "to" side of the comparison */
  to: number;
};

/**
 * a block of one side of a file that a move accounts for: lines removed from
 * the "before" side that reappear elsewhere, or lines on the "after" side
 * that arrived from elsewhere - where, is `other`. Everything inside it but
 * `edited` is the same code, give or take indentation, so only those lines
 * (and whatever isn't in a run at all) are new to read
 */
export type MovedRun = {
  side: "before" | "after";
  /** 1-based, inclusive, in that side's own numbering */
  start: number;
  end: number;
  /** the other end of the move: the row it is listed under, and the line its
      block starts on in that row's other side */
  other: { path: string; line: number };
  /** lines inside the run that changed on the way */
  edited: number[];
  /** the parts of those edited lines that did come along - a call rewritten
      around arguments that moved, say. 1-based columns, end exclusive */
  fragments?: { line: number; start: number; end: number }[];
};

export type ReviewPayload = {
  id: string;
  meta: ReviewMeta;
  groups: ReviewGroup[];
  sides: Record<string, Side>;
  /** added and removed line counts, per path */
  stats: Record<string, [number, number]>;
  /** what the review's whole-range diffs are between - a commit's own rows
      say theirs on the commit. Absent from a page built before this */
  refs?: SideRefs;
  /** each file's moved code, keyed as `sides` is - absent for a file with
      none, and for a page built before moves were detected */
  moves?: Record<string, MovedRun[]>;
  /** files the change touched only mechanically - imports, reformatting, a
      rename, code moved verbatim - with what made each so, keyed as `sides`
      is. See mechanicalChanges.ts */
  mechanical?: Record<string, string>;
  /** what the mechanical renames asked of the branch, at the commit they
      asked it of - for the stack's next build to keep the review where the
      answers still hold (previousBuild.ts). Of the review's range only */
  renameChecks?: { at: string; used: string[]; unused: string[] };
  /** where each renamed file came from, keyed as `sides` is - absent for a
      page built before renames were followed */
  renamedFrom?: Record<string, string>;
  /** files in the review's scope when it was built that the reading order
      leaves out on purpose - lockfiles, generated code - so a served page,
      showing files that come into scope later, doesn't offer these as new */
  leftOut?: string[];
  links: Record<string, string>;
  images: Record<string, ImageRow>;
  /** absolute path to the repo checkout this review was built from, so a
      file's row can link to a local editor (eg vscode://file/...) */
  repoRoot: string;
  /** the commits this review is read through, oldest first - absent when it
      was authored as one lump, which is every mode but a per-commit PR */
  commits?: ReviewCommit[];
  /** present only for a conflict-resolution review - it is what enables the
      3-way view */
  conflict?: ConflictInfo;
  /** every package holding a file in the review, as its directory (relative
      to the repo root, never the root itself) to the name its package.json
      gives it - so a monorepo's paths read from their package, not the root.
      Absent from a page built before packages were shown */
  packages?: Record<string, string>;
  /** the npm scope (eg "@shop") when every package in the repo shares it -
      the page then leaves it off the package chips, since it tells them
      apart from nothing */
  packageScope?: string;
  /** the groups json the reading order was written in - what a served page
      follows, so an agent writing it again changes the chapters under an
      open page. Absent for a review nobody wrote one for, and a page built
      before this */
  groupsFile?: string;
};

/**
 * one review the page carries - or, in a PR stack, knows of without carrying:
 * a stack sibling whose review nobody has authored yet has no `block`
 */
/** a branch here against the remote's copy of it */
export type PushState = {
  /** the remote's copy, as "origin/<branch>" - absent when it was never pushed */
  remote?: string;
  /** commits here that the remote's copy doesn't have - for a branch never
      pushed, commits on no remote branch at all */
  ahead: number;
  /** commits the remote's copy has that the branch here no longer does: it
      was amended or rebased since the push, so the next push replaces them */
  behind: number;
  /** when this clone last pushed it (ms since the epoch), as the
      remote-tracking ref's reflog remembers - absent if it never did, or
      the reflog has expired */
  pushedAt?: number;
  /** when this clone last saw the remote's copy move at all, by a push or a
      fetch */
  seenAt?: number;
};

export type ShellReview = {
  /** the PR being read left the stack since the page loaded: it stays in
      view, saying so, until another is picked (the page sets this) */
  leftStack?: boolean;
  /** what identifies this review in the page - its block id, the url it
      records, what the stack bar switches to. A PR's number as a string, or a
      local stack branch's name as a slug: a stack of branches nobody has
      pushed has no numbers to go by */
  key: string;
  /** what the stack bar shows for it: "#34" for a PR, the branch for a layer
      that is only local */
  label: string;
  title: string;
  /** the PR page on the forge - empty when there is nothing there yet */
  url: string;
  /** element id of the inert block holding this review's ReviewPayload */
  block?: string;
  /** the review's store id - its ticks and notes directory */
  reviewId?: string;
  /** head branch name, so the server can tell which review edits its checkout */
  head?: string;
  /** the commit this review's diff is measured from - a served page's live
      "did this change" line counts diff against this, not the working
      checkout's index, so they read against the same base the review itself
      does regardless of what else has since been committed there. Absent for
      an uncarried stack sibling, or a page built before this existed */
  baseSha?: string;
  /** what the before side follows, so a served page can keep it current: in
      a PR, the base branch (eg origin/main) the head is measured against at
      their merge base; in a working-tree review, HEAD. When the branch is
      rebased, or a commit lands under a working tree, the server sees the
      base move and the page reads its before side from the new one. Absent
      where the before side is history (a commit) or a page predates it */
  baseRef?: string;
  /** the head commit the review was built at (HEAD, for a working tree) -
      with baseSha, what a served page compares against to know the branch
      has moved and the review needs rebuilding */
  headSha?: string;
  /** read from its branch in this checkout, rather than from the forge -
      what "unpushed" is worked out for */
  local?: boolean;
  /** its branch here has commits its remote doesn't - never pushed, or
      added to since - so the forge's PR (if any) is behind what is read
      here. A served page follows this live */
  unpushed?: boolean;
  /** its branch here against the remote's copy, as built - what the
      "unpushed" label says when hovered. A served page follows this live */
  push?: PushState;
  /** nobody has written a reading order for it yet: its files are in path
      order, one chapter per directory */
  unordered?: boolean;
  /** not on top of the PR below as it is now: that PR was amended, rebased
      or committed to, and this one hasn't been rebased onto it - nor has
      anything above it. A served page follows this live */
  notRebased?: boolean;
  /** an instructions file in the stack directory awaits a contributing agent */
  awaitingContribution?: boolean;
  /** the every-layer-at-once review, which the stack bar offers as a toggle
      rather than as another layer of the chain */
  aggregate?: boolean;
  /** its commits, files and lines - every PR's, reviewed or not. Absent from
      a page built before this, and where the review isn't of a PR */
  size?: ChangeSize;
  /** what its review was made from, hashed (reviewAssembly.ts's
      fingerprintOf): the next build of the stack keeps this review as it is
      where the hash comes out the same, rather than reading it again */
  fingerprint?: string;
};

/** one commit of a PR of the stack, as the edit index lists it */
export type EditCommit = {
  sha: string;
  short: string;
  subject: string;
  /** the `key` of the PR's review in the shell */
  review: string;
  /** its place in that PR: commit `n` of `of`, from 1 */
  n: number;
  of: number;
  /** lines it adds and removes, across all its files */
  added?: number;
  removed?: number;
};

/** how big a PR is, for the stack bar to say on hover */
export type ChangeSize = { commits: number; files: number; added: number; removed: number };

/**
 * which commits of which PRs edit each file - every PR of the stack, reviewed
 * or not, and every commit of each, whether or not its review was authored
 * commit by commit. Indexed by path, so a row finds where else its file is
 * edited by looking up only that file's own edits
 */
export type EditIndex = {
  /** every commit, in stack order, each PR's oldest first */
  commits: EditCommit[];
  /** a path (a renamed file under its new one) to the commits that change
      it, as indices into `commits`, ascending */
  byPath: Record<string, number[]>;
};

/**
 * how a page was built, embedded in it so the server can build it again the
 * same way when the branch or its base moves - a rebuild is the whole review
 * recomputed by the code that built it, not a patch on top of it
 */
export type RebuildRecipe = {
  /** build.ts's arguments as first run, less --groups, --out and --left-out,
      with the head named as its branch and the review's id pinned, so the
      rebuild keeps its notes and ticks */
  args: string[];
  /** the groups json it was built from */
  authored: unknown;
  /** where that groups json is - read again for a rebuild, so a reading
      order written since is the one built */
  groupsFile?: string;
  /** the files the first build found left out of the reading order -
      carried, so a file that came into scope later isn't taken for one */
  leftOut: string[];
  /** which script built it: build.ts (the default) or buildStack.ts, whose
      args name its stack directory and whose authored groups live there */
  kind?: "review" | "stack";
  /** rebuilt whenever the branch or its base moves. Off for a review read
      commit by commit, or a stack - those are rebuilt only when the page
      itself moves their branches (committing held edits, restacking), since
      their commits are named in what was authored */
  follow?: boolean;
};

/**
 * what the page parses before any review: every review it knows about, in
 * stack order (a plain un-stacked review is a list of one), and which to show
 * first
 */
export type ReviewShell = {
  reviews: ShellReview[];
  /** the `key` of the review shown first */
  current: string;
  /** where each file is edited across the PRs and their commits - absent
      where the review isn't of a PR (a working tree, a commit), and from a
      page built before this */
  edits?: EditIndex;
  /** the repo's own page on GitHub (https://github.com/owner/name), from its
      origin remote - where "View on GitHub" sends a commit, or a branch with
      no PR. Absent for a repo on any other forge, or a page built before it */
  forge?: string;
};

/** a file in reading order, carrying where it sits in the document */
export type ReviewFile = ReviewItem & {
  groupIndex: number;
  id: string;
  /** the commit whose diff this row shows, where the review has commits */
  commit?: string;
};

/** where a file's before/after lives: under its commit when the review is
    read per commit, since the same file reads differently in each */
export const sideKey = (path: string, commit: string | undefined): string =>
  commit === undefined ? path : `${commit}:${path}`;

/** what a tick is against: a file of a commit of a review, not just a file -
    the same file read in two commits is two readings */
export const tickKey = (path: string, commit: string | undefined): string =>
  commit === undefined ? path : `${commit}:${path}`;

/** what serve.ts injects into the page; absent when the page is just a file */
export type ReviewServer = {
  token: string;
  /** which page code the server served this page with - a hash of its
      script. The poll says which it serves now; a page whose code is older
      takes the new code in itself (selfUpdate.ts) */
  client?: string;
  /** the review whose head branch the served checkout has on disk - the only
      one whose editors may save back; absent when no carried review matches */
  editableReviewId?: string;
  /** why no review is editable, when none is - eg the checkout is on another
      branch - for the editors to say instead of just refusing input */
  readOnlyReason?: string;
  /** the branch the served checkout has checked out - the stack bar marks
      its PR, and offers to switch to the others. This and the two above
      follow the checkout as it moves (checkoutSync.ts) */
  checkedOut?: string;
};

declare global {
  interface Window {
    __reviewServer?: ReviewServer;
  }
}

/** a rebuild under way, as the server tells an open page: when it began,
    what moved, and how far each review has got - so a reader whose branch
    just moved sees the page is catching up, and with what */
export type RebuildProgress = {
  startedAt: number;
  /** the reflog's word for the move ("commit: ...", "rebase (finish): ...") */
  because: string;
  /** the branches that moved */
  moved: string[];
  /** each review's build, by key: waiting its turn, being read from git
      again, read, or kept as it was - its diff no different. Empty for a
      page of one review */
  layers: Record<string, "waiting" | "reading" | "read" | "kept">;
  /** every review done: the page itself being put together */
  page: boolean;
};

/** what the stack is, to see it changed: its PRs, in order, each at the
    commit it was built at - the server says it each poll, and the page
    takes in a stack that says something else */
export const stackSignature = (reviews: readonly { key?: string; label: string; headSha?: string }[]): string =>
  reviews.map((review) => `${review.key ?? review.label}@${review.headSha ?? ""}`).join(" ");
