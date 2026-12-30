/* Reads the page's shell and the active review's payload out of the DOM.
 *
 * The page can carry several reviews (a PR stack); exactly one is active at a
 * time. These exports are live bindings onto the active review: selectReview
 * reassigns them, and main.tsx remounts the whole App keyed by review,
 * so every component re-reads them on the next render. Nothing may cache them
 * across a switch.
 *
 * Served, the page carries only the review it opened on: a stack's other
 * reviews stay on the server until the page switches to one, and come in
 * the socket's state then (followReview.ts loadReview), since the whole of a
 * stack can be tens of megabytes. A file opened without a server carries
 * every one of them.
 */

import {
  type HeldEdits,
  heldKey,
  type ReviewCommit,
  type ReviewFile,
  type ReviewPayload,
  type ReviewShell,
  type ReviewStop,
  type ShellReview,
  sideKey,
  tickKey,
  uncommittedRef,
  workingRef,
} from "./ReviewPayload.ts";
import { identitiesOf, identityOf, rewrittenTo } from "./rewrites.ts";
import { commitKeyFromUrl, recordCommitInUrl, recordReviewInUrl, reviewKeyFromUrl } from "./urlState.ts";
import { chapterKeysOf, groupsOfLive, type LiveChapters } from "./liveReview.ts";

const parseBlock = <Parsed,>(elementId: string): Parsed => {
  const element = document.getElementById(elementId);
  if (element === null) {
    throw new Error(`the page carries no ${elementId} block - rebuild it with the current build.ts`);
  }
  return JSON.parse(element.textContent ?? "{}") as Parsed;
};

export const shell = parseBlock<ReviewShell>("shell");

export const server = window.__reviewServer;

/** an inert json block, made or replaced */
export const putBlock = (id: string, text: string): void => {
  const existing = document.getElementById(id);
  const block = existing ?? Object.assign(document.createElement("script"), { type: "application/json", id });
  block.textContent = text;
  if (existing === null) {
    document.body.append(block);
  }
};

/** whether the page holds this review's payload now */
export const reviewLoaded = (key: string): boolean => {
  const block = shell.reviews.find((review) => review.key === key)?.block;
  return block !== undefined && document.getElementById(block) !== null;
};

const carriedReview = (key: string): { review: ShellReview; block: string } => {
  const review = shell.reviews.find((candidate) => candidate.key === key);
  if (review === undefined || review.block === undefined) {
    throw new Error(`the page carries no review ${key}`);
  }
  return { review, block: review.block };
};

export let activeReview: ShellReview;
export let payload: ReviewPayload;
export let reviewId: string;
export let meta: ReviewPayload["meta"];
export let groups: ReviewPayload["groups"];
export let sides: ReviewPayload["sides"];
export let stats: ReviewPayload["stats"];
export let moves: ReviewPayload["moves"];
export let renamedFrom: ReviewPayload["renamedFrom"];
export let leftOut: ReviewPayload["leftOut"];
export let links: ReviewPayload["links"];
export let images: ReviewPayload["images"];
export let repoRoot: ReviewPayload["repoRoot"];
export let conflict: ReviewPayload["conflict"];
export let packages: ReviewPayload["packages"];
export let packageScope: ReviewPayload["packageScope"];
export let files: ReviewFile[];
/** each chapter in view's key, by index - the same chapter keeps it as
    others come and go, so what was folded or open stays with it */
export let groupKeys: string[] = [];
export let total: number;
/** every commit of this review, oldest first - empty unless it was authored
    commit by commit */
export let commits: ReviewCommit[] = [];
/** the commit being read, or undefined for all of them, which is the default:
    a stack of commits is still one change, and reading it whole is the usual
    way round */
export let selectedCommit: string | undefined;
/** which commits touch a path, so ticking it while reading them all can tick
    it in each */
let commitsByPath = new Map<string, string[]>();

/** where a file's before/after, stats, link and image live */
export const fileKey = (file: { path: string; commit?: string }): string =>
  sideKey(file.path, file.commit);

/** what ticking this row marks as read */
export const tickKeyOf = (file: { path: string; commit?: string }): string =>
  tickKey(file.path, file.commit);

/** every row of a commit bar's stop - a commit, what is staged, what
    isn't, review edits - by tick key, with the key of the same file read
    whole. A file ticked whole is ticked in each of them (ticks.ts) */
let stopRows: { of: ReviewPayload["groups"]; whole: Map<string, string> } | undefined;
export const stopRowsWhole = (): Map<string, string> => {
  if (stopRows?.of !== allGroups) {
    const whole = new Map<string, string>();
    for (const group of allGroups) {
      if (group.stop === true && group.commit !== undefined) {
        for (const item of group.items) {
          whole.set(tickKey(item.path, group.commit), tickKey(item.path, undefined));
        }
      }
    }
    stopRows = { of: allGroups, whole };
  }
  return stopRows.whole;
};

/** every key ticking this row should mark: reading all the commits at once,
    a file read in one of them is read in all of them. Unticked in one stop,
    a file isn't read whole either - else it would stay ticked there */
export const tickKeysOf = (file: ReviewFile, on = true): string[] => {
  const whole = on ? undefined : stopRowsWhole().get(tickKeyOf(file));
  if (whole !== undefined) {
    return [tickKeyOf(file), whole];
  }
  if (file.commit === undefined || selectedCommit !== undefined) {
    return [tickKeyOf(file)];
  }
  return (commitsByPath.get(file.path) ?? [file.commit]).map((commit) =>
    tickKey(file.path, commit),
  );
};

/** the files a served checkout can keep in step: a commit's diff is history,
    and nothing on disk is that file as that commit had it */
export const diskSyncPaths = (): string[] =>
  files
    .filter((file) => file.commit === undefined || file.commit === uncommittedRef || file.commit === workingRef)
    .map((file) => file.path);

/** every chapter of the review; `groups` is only the ones in view */
let allGroups: ReviewPayload["groups"] = [];

const countCommitsByPath = (): void => {
  commitsByPath = new Map();
  for (const group of allGroups) {
    if (group.commit === undefined || group.stop === true) {
      continue;
    }
    for (const item of group.items) {
      commitsByPath.set(item.path, [...(commitsByPath.get(item.path) ?? []), group.commit]);
    }
  }
};

/** the chapters in view and their files, as last drawn, by key and id: one
    the same as it was is kept as the very object it was, so a memoized
    chapter or row is drawn again only for a change of its own */
let inView = new Map<string, ReviewPayload["groups"][number]>();
let filesById = new Map<string, ReviewFile>();

const sameAs = <Value,>(was: Value | undefined, now: Value): Value =>
  was !== undefined && JSON.stringify(was) === JSON.stringify(now) ? was : now;

/** the reading order as the server has it now (followReview.ts): the
    review's own chapters replaced, the page's own - the live one, the
    commit bar's - made again over them */
export const takeChapters = (live: LiveChapters): void => {
  // a file the page has no row for yet - named in the reading order since
  // the review was built - waits for one
  const hasRow = (path: string, commit: string | undefined): boolean => {
    const key = sideKey(path, commit);
    return sides[key] !== undefined || images[key] !== undefined || stats[key] !== undefined;
  };
  const chapters = groupsOfLive(live).flatMap((group) => {
    const items = group.items.filter((item) => hasRow(item.path, group.commit));
    return (
      items.length === group.items.length ? [group]
      : items.length === 0 ? []
      : [{ ...group, items }]
    );
  });
  allGroups = [...chapters, ...allGroups.filter((group) => group.live === true)];
  countCommitsByPath();
  composeStops();
};

export const selectReview = (key: string): void => {
  const { review, block } = carriedReview(key);
  activeReview = review;
  payload = parseBlock<ReviewPayload>(block);
  ({
    id: reviewId,
    meta,
    groups,
    sides,
    stats,
    moves,
    renamedFrom,
    leftOut,
    links,
    images,
    repoRoot,
    conflict,
    packages,
    packageScope,
  } = payload);
  allGroups = payload.groups;
  commits = payload.commits ?? [];
  countCommitsByPath();
  inView = new Map();
  filesById = new Map();
  recordReviewInUrl(key);
  const asked = commitKeyFromUrl();
  // a commit rewritten since the url named it: what it became
  const wanted = asked === undefined ? undefined : rewrittenTo(asked);
  selectCommit(wanted !== undefined && commits.some((commit) => commit.sha === wanted) ? wanted : undefined);
};

/** a PR's entry in the page made what the server says it is now, in place:
    what it no longer says goes - a flag the build stopped setting, as
    `unordered` once a reading order is written for it - rather than staying
    from before. Only what the page says of it itself (`leftStack`) stays */
export const takeEntry = (target: ShellReview, entry: ShellReview): ShellReview => {
  for (const key of Object.keys(target) as (keyof ShellReview)[]) {
    if (!(key in entry) && key !== "leftStack") {
      delete target[key];
    }
  }
  return Object.assign(target, entry);
};

/** the review's build as the server has it now (followReview.ts): what the
    payload says beyond its chapters and rows - its refs, moved code, links,
    images, commits - taken in over what the page had. Its rows and chapters
    are state of their own, and stay as they are */
export const takeBuilt = (shellEntry: ShellReview, built: Omit<ReviewPayload, "groups" | "sides" | "stats">): void => {
  takeEntry(activeReview, shellEntry);
  payload = { ...built, groups: payload.groups, sides, stats };
  ({ meta, moves, renamedFrom, leftOut, links, images, repoRoot, conflict, packages, packageScope } = payload);
  composeStops();
};

/* the change as it is now, for the review's own whole-range rows: a listed
   file it no longer covers - reverted, deleted after being added, renamed
   away - is left out of view, and comes back to its place if it returns; a
   listed file reads with the status it has now, so a modification since
   deleted says D */
let notInScope = new Set<string>();
let statusNow = new Map<string, string>();

export const setScopeNow = (gone: Set<string>, status: Map<string, string>): void => {
  notInScope = gone;
  statusNow = status;
  selectCommit(selectedCommit);
};

/** every file the reading order lists for the whole range, in view or not */
export const listedPaths = (): Set<string> =>
  new Set(
    allGroups
      .filter((group) => group.commit === undefined && group.live !== true && group.stop !== true)
      .flatMap((group) => group.items.map((item) => item.path)),
  );

/** every file a row of the review as a whole shows - its chapters when
    every commit is read at once, the ones the PR's own pill is made of. A
    comment on any other file is in none of them, even one whose file still
    has a row in a commit read on its own */
export const pathsWithRows = (): Set<string> =>
  new Set(
    allGroups
      .filter((group) => group.stop !== true)
      .flatMap((group) =>
        group.items.filter((item) => group.commit !== undefined || !notInScope.has(item.path)).map((item) => item.path),
      ),
  );

/** read one commit of this review, or all of them (undefined) */
export const selectCommit = (sha: string | undefined): void => {
  selectedCommit = sha;
  // a stop's chapters are that stop's alone: "all" is the review as written.
  // A chapter authored for a commit is the commit's by identity: renamed for
  // what an amend made of it a moment before the commit bar is (or after),
  // it is still the one being read
  const chosen =
    sha === undefined ?
      allGroups.filter((group) => group.stop !== true)
    : allGroups.filter(
        (group) => group.commit === sha || (group.stop !== true && group.commit !== undefined && identityOf(group.commit) === identityOf(sha)),
      );
  // each chapter's key: what it is, not where it sits (liveReview.ts) - the
  // commit it reads by its identity: a commit rewritten under the page is
  // the same one (rewrites.ts)
  const identity = identitiesOf(chosen.flatMap((group) => (group.commit === undefined ? [] : [group.commit])));
  const named = (commit: string | undefined): string | undefined => (commit === undefined ? undefined : (identity.get(commit) ?? commit));
  const keys = chapterKeysOf(chosen, (commit) => named(commit) ?? commit);
  const inViewKeyed = chosen
    .map((group, index) => {
      const key = keys[index] ?? String(index);
      const now =
        group.commit !== undefined ? group : (
          {
            ...group,
            items: group.items
              .filter((item) => !notInScope.has(item.path))
              .map((item) => {
                const status = statusNow.get(item.path);
                return status === undefined || status === item.status ? item : { ...item, status };
              }),
          }
        );
      return { key, group: sameAs(inView.get(key), now) };
    })
    .filter(({ group }) => group.items.length > 0);
  inView = new Map(inViewKeyed.map(({ key, group }) => [key, group]));
  groupKeys = inViewKeyed.map(({ key }) => key);
  groups = inViewKeyed.map(({ group }) => group);
  files = groups.flatMap((group, groupIndex) =>
    group.items.map((item) => {
      // by what it is, not where it sits: rows leaving and rejoining the view
      // mustn't move open diffs and folds onto their neighbours - nor a
      // commit rewritten under it make it another row
      const id = sideKey(item.path, named(group.commit));
      return sameAs(filesById.get(id), {
        ...item,
        groupIndex,
        id,
        ...(group.commit === undefined ? {} : { commit: group.commit }),
      });
    }),
  );
  filesById = new Map(files.map((file) => [file.id, file]));
  total = files.length;
  recordCommitInUrl(sha);
};

const isCarried = (key: string): boolean =>
  shell.reviews.find((review) => review.key === key)?.block !== undefined;

// a url naming a carried review wins - it's what a reload or a shared link
// asks for. Otherwise stacks read base-first, from the first PR someone wrote
// a reading order for - a PR in path order is there to be read, but isn't
// where a review starts (and a PR's own page carries its siblings that way).
// shell.current is just the build's anchor
const initialReviewKey = (): string => {
  const requested = reviewKeyFromUrl();
  if (requested !== undefined && isCarried(requested)) {
    return requested;
  }
  const first = shell.reviews.find(
    (review) => review.block !== undefined && review.unordered !== true && review.aggregate !== true,
  );
  const [base] = shell.reviews;
  return (
    first?.key ??
    (base !== undefined && base.block !== undefined ? base.key : shell.current)
  );
};

/** the commit the url asked for as the page loaded, or a link has asked for
    since - kept, because a served review's stops (its commits, staged,
    working) only arrive with the next poll, and selecting the review clears a
    commit it doesn't know of yet from the url */
export let commitAskedFor = commitKeyFromUrl();

/** read this commit once the commit bar knows it - or, called with nothing,
    once it is known, forget it was asked for */
export const askForCommit = (sha: string | undefined): void => {
  commitAskedFor = sha;
};

/** the commit asked for, where the review's own chapters read it: come
    with the server's build or chapters since the page was built - a commit
    an amend remade, say - it is read now. A stop of the commit bar is
    stopSync.ts's, once its sides are in. True where it was */
export const readAskedCommit = (): boolean => {
  const asked = commitAskedFor === undefined ? undefined : carriedStop(commitAskedFor);
  if (asked === undefined || asked === selectedCommit || !allGroups.some((group) => group.commit === asked && group.stop !== true)) {
    return false;
  }
  commitAskedFor = undefined;
  selectCommit(asked);
  return true;
};

// served, the page holds only the review it opened on - the one the server
// chose the same way. Should they ever differ, that one is shown, and the
// url's is switched to once it is loaded (main.tsx)
export const askedReviewKey = initialReviewKey();
selectReview(
  reviewLoaded(askedReviewKey) ? askedReviewKey : (
    (shell.reviews.find((review) => review.key !== undefined && reviewLoaded(review.key))?.key ?? askedReviewKey)
  ),
);

export const liveChapterTitle = "CATCH ALL";

/** the served review's commit bar, as the server last listed it */
export let stops: ReviewStop[] = [];

/** every PR's held edits, as the server last listed them */
export let holds: HeldEdits[] = [];

/** the held edits this review shows: its own PR's - or, reading every PR,
    all of them */
export const holdsHere = (): HeldEdits[] =>
  activeReview.aggregate === true ? holds : holds.filter((held) => held.branch === activeReview.head);

/** a PR's held edits as a stop of the commit bar */
const heldStop = (held: HeldEdits): ReviewStop => ({
  key: heldKey(held.branch, held.anchor),
  label: held.stranded === undefined ? "review edits" : "earlier edits",
  subject:
    held.stranded === undefined ?
      `on ${held.short}, not committed into the PR yet`
    : `made on an older version of ${held.short} "${held.subject}" - the PR has a rewritten one now`,
  refs: { before: { name: held.short, sha: held.anchor }, after: { name: "review edits", sha: "" } },
  files: held.files,
});

/**
 * the stops of the commit bar - a served review's commits, staged and
 * working, and any held edits - as chapters: each reads as the reading order
 * filtered to the files it changes, the review's own chapters in its own
 * order, with whatever it changes beyond them in a chapter of its own. Their
 * sides are the server's to fill, when a stop is first looked at
 */
const composeStops = (): void => {
  allGroups = allGroups.filter((group) => group.stop !== true);
  const authored = allGroups.filter((group) => group.commit === undefined && group.live !== true);
  for (const stop of [...stops, ...holdsHere().map(heldStop)]) {
    const changed = new Map(stop.files.map((file) => [file.path, file]));
    for (const group of authored) {
      const items = group.items.filter((item) => changed.has(item.path));
      if (items.length > 0) {
        allGroups = [
          ...allGroups,
          {
            ...group,
            commit: stop.key,
            stop: true,
            items: items.map((item) => ({ ...item, status: changed.get(item.path)?.status ?? item.status })),
          },
        ];
        for (const item of items) {
          changed.delete(item.path);
        }
      }
    }
    if (changed.size > 0) {
      allGroups = [
        ...allGroups,
        {
          title: "Not in the reading order",
          blurb: "Changed here, but the review as written doesn't read it.",
          commit: stop.key,
          stop: true,
          items: [...changed.values()].map((file) => ({ path: file.path, status: file.status })),
        },
      ];
    }
    for (const file of stop.files) {
      if (file.from !== undefined) {
        renamedFrom = { ...renamedFrom, [sideKey(file.path, stop.key)]: file.from };
      }
    }
  }
  const listed: ReviewCommit[] =
    (payload.commits ?? []).length > 0 ?
      (payload.commits ?? [])
    : stops.map((stop) => ({ sha: stop.key, short: stop.label, subject: stop.subject, refs: stop.refs }));
  // held edits sit right after the commit they were made against
  commits = holdsHere().reduce((bar, held) => {
    const entry = { ...heldStop(held), sha: heldKey(held.branch, held.anchor), short: held.stranded === undefined ? "review edits" : "earlier edits" };
    const at = bar.findIndex((commit) => commit.sha === held.anchor);
    return at === -1 ? [...bar, entry] : [...bar.slice(0, at + 1), entry, ...bar.slice(at + 1)];
  }, listed);
  selectCommit(carriedStop(selectedCommit));
};

/** the stop being read, as the commit bar is now: itself, or - where it is
    gone - what it was rewritten as, or for review edits discarded, the
    commit they were made at. Else every commit */
export const carriedStop = (key: string | undefined): string | undefined => {
  const listed = (sha: string): boolean => commits.some((commit) => commit.sha === sha);
  if (key === undefined || listed(key)) {
    return key;
  }
  const became = rewrittenTo(key);
  if (listed(became)) {
    return became;
  }
  const anchor = /^held:([0-9a-f]+):/.exec(key)?.[1];
  return anchor !== undefined && listed(anchor) ? anchor : undefined;
};

export const setStops = (next: ReviewStop[]): void => {
  stops = next;
  composeStops();
};

export const setHolds = (next: HeldEdits[]): void => {
  holds = next;
  composeStops();
};

/**
 * the files that came into the review's scope after it was written, as the
 * page's own last chapter - replaced whole each time, since it is the scope
 * now and not something anyone authored. Their sides and counts must already
 * be in `sides`/`stats`; renamed ones say where from
 */
export const setLiveFiles = (live: { path: string; status: string; from?: string }[]): void => {
  allGroups = allGroups.filter((group) => group.live !== true);
  for (const file of live) {
    if (file.from !== undefined) {
      renamedFrom = { ...renamedFrom, [file.path]: file.from };
    }
  }
  if (live.length > 0) {
    allGroups = [
      ...allGroups,
      {
        title: liveChapterTitle,
        blurb:
          "Not in the reading order yet - the agent hears about each one, and can place it. " +
          "The diffs are live, the same as every other file's.",
        live: true,
        items: live.map((file) => ({ path: file.path, status: file.status })),
      },
    ];
  }
  selectCommit(selectedCommit);
};

/** the active review's rows as its build read them - the branch's own
    content, not the disk's - for a row that stops being saved to disk */
export const committedSides = (): Record<string, { after: string; sha: string; counts: [number, number] }> => {
  const built = parseBlock<ReviewPayload>(carriedReview(activeReview.key).block);
  return Object.fromEntries(
    Object.entries(built.sides).map(([key, side]) => [key, { after: side.after, sha: side.sha, counts: built.stats[key] ?? [0, 0] }]),
  );
};

/** whether the active review's editors may write to the served checkout */
export const activeReviewIsEditable = (): boolean =>
  server !== undefined && server.editableReviewId === reviewId;

/** git's own words for its diff status letters (eg `git diff --diff-filter`) -
    so the single-letter chip and the full-word chip always agree, since the
    letter is just this word's initial */
export const statusLabel: Record<string, string> = {
  A: "Added",
  M: "Modified",
  D: "Deleted",
  R: "Renamed",
};

export const filesInGroup = (groupIndex: number): ReviewFile[] =>
  files.filter((file) => file.groupIndex === groupIndex);
