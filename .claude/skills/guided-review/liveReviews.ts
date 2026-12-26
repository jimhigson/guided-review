/* each review as the server holds it and sends it to the page (liveHub.ts):
   its reading order, its rows and their text, and the change as it is now
   against what was written - the page shows what this says, and works none
   of it out itself.

   - `chapters` and `order`: the reading order, from what it is written in -
     the groups json the build was given - and followed from there. An agent
     writing the groups json again, or running the build again over the same
     page, changes the chapters under every open page, and only the chapters
     that changed: a file moved to another chapter is the same file, the
     same row.
   - `rows`: every row's two sides and its counts, by file key (sideKey), as
     the build read them - and then as they are: a file the checkout has
     that changed on disk, a stop of the commit bar read, a long file asked
     for whole, a file that came into scope. Each is set alone, so one file
     changing is that file's row changing, and nothing else.
   - `scope`: the files the change covers now against the reading order -
     null for a review with no one scope. Set once the review is first
     followed, after its rows: a page waits for it to draw its first paint.
   - `built`: the rest of the payload, for a page switching to a review it
     doesn't carry.

   A review is read in when a page first watches it - from its build's
   payload - and then followed each round while some page watches it. */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";

import { type LiveHub } from "./liveHub.ts";
import { isImagePath } from "./src/imagePaths.ts";
import { type LiveBuilt, type LiveChapters, liveChaptersOf, type LiveRow, type LiveScope } from "./src/liveReview.ts";
import { type ReviewGroup, type ReviewPayload, type ReviewStop, type ShellReview, sideKey, uncommittedRef, workingRef } from "./src/ReviewPayload.ts";

const execFileAsync = promisify(execFile);

/** a file as a row reads it: its path, the commit or stop it is of, and
    where it was renamed from */
type Where = { path: string; commit?: string; from?: string };

/** what the server knows of a review, and how to read its rows - serve.ts */
export type ReviewSource = {
  /** the review as the page is built now, with when it was built */
  built: (id: string) => { builtAt: number; shell: ShellReview; review: ReviewPayload; images: Record<string, string> } | undefined;
  /** what git says now: whether the checkout is this review's, the files
      its scope covers (null where it isn't followed), its commit bar */
  now: (id: string) => Promise<{ editable: boolean; scope: { path: string; status: string; from?: string }[] | null; stops: ReviewStop[] | null } | undefined>;
  /** a file's sha on disk, cheaply (stat-cached) */
  shaOnDisk: (path: string) => string | undefined;
  /** a file as it is on disk, counted against the review's base */
  onDisk: (id: string, path: string) => { after: string; sha: string; added: number; removed: number };
  /** a file at the review's base, and as it is now - the disk's, or the
      head's - counted between them */
  atBase: (id: string, path: string, from: string | undefined, onDisk: boolean) => Required<LiveRow>;
  /** files of a stop of the commit bar - a commit against its parent, the
      index against HEAD, the disk against the index */
  ofStop: (stop: string, files: { path: string; from?: string }[]) => Record<string, Required<LiveRow>>;
  /** the reviews that follow a branch, as the server reads them now */
  following: () => FollowedReview[];
  /** where each review's head and base are now, each branch's head, and
      whether git is part-way through a rebase or merge */
  heads: () => Promise<{ mid: boolean; heads: Record<string, string>; stores: Record<string, { headNow?: string | null; baseNow: string }> }>;
  /** where a branch leaves its base (forkPoint.ts) */
  forkBase: (baseRef: string, head: string) => string | undefined;
  /** each commit of the old range matched to what a rewrite made of it */
  rewritten: (was: At, now: At) => Map<string, string>;
  /** ticks of remade commits, and the groups json naming them, onto what
      they became */
  remapAfterMove: (replaced: Map<string, string>) => void;
  /** the review read at this base and head from now on */
  movedTo: (id: string, base: string, head: string) => void;
  /** each file a range changes, by its path, as `diff --raw` has it */
  rawDiff: (base: string, head: string) => Map<string, string>;
  /** what moved the review's branch last, as the reflog says */
  why: (id: string) => string;
  /** a commit, named */
  nameOf: (sha: string) => { name: string; sha: string };
};

/** where a review's diff is read between: its fork point and its head */
type At = { base: string; head: string };

/** a review that follows a branch: read at this base and head, its head
    the branch `head` - or, for a working tree's review, HEAD against the
    disk. `baseRef` is the base of every PR at once, which its own review
    doesn't carry */
export type FollowedReview = {
  id: string;
  key: string;
  label: string;
  baseSha: string;
  headSha: string;
  head?: string;
  baseRef?: string;
  worktree?: boolean;
  /** it reads its commits as they were authored, not its branch: a move
      remakes them, and reads nothing again */
  commitsOnly?: boolean;
};

/** how long a moved PR's pill pulses at the least */
const pulseMs = 1_500;

/** a groups json as an agent writes it: the whole range at once, or commit
    by commit (reviewAssembly.ts AuthoredGroups) */
type Authored = {
  groups?: ReviewGroup[];
  commits?: { ref: string; pr?: string; groups: ReviewGroup[] }[];
};

type Followed = {
  /** the build this was read from, by its page's mtime */
  builtAt: number;
  groupsFile?: string;
  /** what the groups json was when last read, so it is read again only
      when written */
  groupsStamp: string;
  /** the build's own payload, for what it lists and leaves out */
  review: ReviewPayload;
  /** each row's file */
  where: Map<string, Where>;
  /** the rows as the branch has them - what a row the disk changed goes
      back to when the checkout stops being this review */
  committed: Map<string, LiveRow>;
  /** rows that read the disk now */
  fromDisk: Set<string>;
  /** whether the checkout was this review's, last round */
  editable: boolean | undefined;
  /** the stops a page has read, whose rows are kept as they are */
  stops: Set<string>;
  /** what each stop row was read at - the content id the commit bar gives */
  stopIds: Map<string, string>;
  /** the rows asked for whole: too long for the build to carry */
  whole: Set<string>;
  /** the files read into the last chapter, and what they were read as */
  liveRead: Map<string, string>;
  /** what the rows were read at - the build's base and head, then each
      move's as it is taken in */
  readAt: At | undefined;
  /** rows that couldn't be read - not asked of git again */
  unreadable: Set<string>;
};

const stampOf = (path: string | undefined): string => {
  if (path === undefined || !existsSync(path)) {
    return "-";
  }
  const stat = statSync(path);
  return `${stat.mtimeMs}:${stat.size}`;
};

const sameRow = (a: LiveRow | undefined, b: LiveRow): boolean =>
  a !== undefined && a.before === b.before && a.after === b.after && a.sha === b.sha && a.added === b.added && a.removed === b.removed;

/** a row on disk where the checkout is the review's: a file of the whole
    range, or of what isn't committed yet */
const readsDisk = (where: Where): boolean =>
  where.commit === undefined || where.commit === uncommittedRef || where.commit === workingRef;

export class LiveReviews {
  readonly #hub: LiveHub;
  readonly #repo: string;
  readonly #source: ReviewSource;
  readonly #followed = new Map<string, Followed>();

  constructor(hub: LiveHub, repo: string, source: ReviewSource) {
    this.#hub = hub;
    this.#repo = repo;
    this.#source = source;
  }

  /** pages are reading these: each is read in, the first time */
  watch(reviewIds: readonly string[]): void {
    for (const id of reviewIds) {
      if (!this.#followed.has(id)) {
        this.#takeBuild(id);
      }
    }
  }

  #rowsOf(id: string): Record<string, LiveRow> {
    return (this.#hub.state.reviews[id]?.rows as Record<string, LiveRow> | undefined) ?? {};
  }

  /** rows set, each one only where it changed - the rest stay the objects
      they were */
  #setRows(id: string, changes: Map<string, LiveRow>): void {
    const was = this.#rowsOf(id);
    const changed = [...changes].filter(([key, row]) => !sameRow(was[key], row));
    if (changed.length > 0) {
      this.#hub.setReview(id, "rows", { ...was, ...Object.fromEntries(changed) });
    }
  }

  /** the build of a review, as the page is built now: its chapters and rows */
  #takeBuild(id: string): void {
    const built = this.#source.built(id);
    if (built === undefined) {
      return;
    }
    const { review } = built;
    const was = this.#followed.get(id);
    const where = new Map<string, Where>();
    for (const group of review.groups) {
      for (const item of group.items) {
        const key = sideKey(item.path, group.commit);
        const from = review.renamedFrom?.[key];
        where.set(key, { path: item.path, ...(group.commit === undefined ? {} : { commit: group.commit }), ...(from === undefined ? {} : { from }) });
      }
    }
    const committed = new Map<string, LiveRow>();
    for (const key of new Set([...Object.keys(review.sides), ...Object.keys(review.stats)])) {
      const side = review.sides[key];
      const [added, removed] = review.stats[key] ?? [0, 0];
      committed.set(key, side === undefined ? { added, removed } : { before: side.before, after: side.after, sha: side.sha, added, removed });
    }
    const followed: Followed = {
      builtAt: built.builtAt,
      ...(review.groupsFile === undefined ? {} : { groupsFile: review.groupsFile }),
      // the groups json is read again next round, whatever it is: the build
      // may have read it before it was last written. Read as the build has
      // it, it changes nothing
      groupsStamp: "",
      review,
      where: new Map([...(was?.where ?? []), ...where]),
      committed,
      fromDisk: new Set(),
      editable: was?.editable,
      stops: was?.stops ?? new Set(),
      // a stop's rows are read again: the build has none of them
      stopIds: new Map(),
      whole: was?.whole ?? new Set(),
      liveRead: new Map(),
      readAt: built.shell.headSha === undefined || built.shell.baseSha === undefined ? undefined : { base: built.shell.baseSha, head: built.shell.headSha },
      unreadable: new Set(),
    };
    this.#followed.set(id, followed);
    this.#setChapters(id, liveChaptersOf(review.groups));
    const { groups: _groups, sides: _sides, stats: _stats, ...rest } = review;
    const part: LiveBuilt = { shell: built.shell, payload: rest, images: built.images };
    this.#hub.setReview(id, "built", part);
    // the build's rows, with the disk over them where the checkout was this
    // review's - so a page never sees the branch's content flash by
    const rows = new Map(committed);
    // a row asked for whole is read again: the build left its text out again
    for (const key of followed.whole) {
      const where = followed.where.get(key);
      if (where !== undefined && rows.get(key)?.before === undefined) {
        const row = this.#readWhole(id, where, followed.editable === true);
        if (row !== undefined) {
          rows.set(key, row);
          committed.set(key, row);
        }
      }
    }
    if (followed.editable === true) {
      this.#readDisk(id, followed, rows, rows);
    }
    this.#setRows(id, rows);
  }

  #readWhole(id: string, where: Where, editable: boolean): Required<LiveRow> | undefined {
    const from = where.from === undefined ? {} : { from: where.from };
    try {
      return where.commit === undefined ?
          this.#source.atBase(id, where.path, where.from, editable)
        : this.#source.ofStop(where.commit, [{ path: where.path, ...from }])[where.path];
    } catch {
      return undefined;
    }
  }

  #setChapters(id: string, live: LiveChapters): void {
    // each chapter that is the same as it was stays the same object, so the
    // diff is of the chapters that changed alone
    const was = this.#hub.state.reviews[id]?.chapters as LiveChapters["chapters"] | undefined;
    const chapters = Object.fromEntries(
      Object.entries(live.chapters).map(([key, chapter]) => {
        const old = was?.[key];
        return [key, old !== undefined && JSON.stringify(old) === JSON.stringify(chapter) ? old : chapter];
      }),
    );
    this.#hub.setReview(id, "chapters", chapters);
    this.#hub.setReview(id, "order", live.order);
  }

  /**
   * every review some page watches, looked at again: a page built again
   * gives its chapters and rows afresh, a groups json written since gives
   * its chapters, and git and the disk say what its rows are now
   */
  async follow(): Promise<void> {
    await this.#followMoves();
    const watched = this.#hub.watched();
    for (const [id, followed] of this.#followed) {
      if (!watched.has(id)) {
        continue;
      }
      const built = this.#source.built(id);
      if (built !== undefined && built.builtAt !== followed.builtAt) {
        this.#takeBuild(id);
        continue;
      }
      await this.#followRows(id, followed, await this.#followGroups(id, followed));
    }
  }

  /** the chapters of a groups json written since, to be taken in with the
      rows they name (#followRows): a page takes in no chapter it has no
      rows for */
  async #followGroups(id: string, followed: Followed): Promise<LiveChapters | undefined> {
    const stamp = stampOf(followed.groupsFile);
    if (stamp === followed.groupsStamp || followed.groupsFile === undefined) {
      return undefined;
    }
    followed.groupsStamp = stamp;
    const groups = await this.#readGroups(followed.groupsFile);
    // half written, or not a reading order: the next look reads it again
    if (groups === undefined) {
      followed.groupsStamp = "";
      return undefined;
    }
    const live = liveChaptersOf(groups);
    const was = this.#hub.state.reviews[id];
    if (JSON.stringify(was?.order) !== JSON.stringify(live.order) || JSON.stringify(was?.chapters) !== JSON.stringify(live.chapters)) {
      console.log(`  the reading order changed (${followed.groupsFile}) - its chapters are taken in`);
    }
    return live;
  }

  /** what git and the disk say of the review's rows now, taken in where
      they changed - with the chapters of a groups json written since, in
      the same go: a commit's chapter renamed for what an amend made of it
      comes with its rows and the move, so a page reading it never sees it
      gone between them */
  async #followRows(id: string, followed: Followed, chapters?: LiveChapters): Promise<void> {
    const now = await this.#source.now(id);
    if (this.#followed.get(id) !== followed) {
      return;
    }
    if (now === undefined) {
      if (chapters !== undefined) {
        this.#setChapters(id, chapters);
      }
      return;
    }
    const rows = this.#rowsOf(id);
    const changes = new Map<string, LiveRow>();
    // the branch moved since the rows were read: the files whose diff the
    // move changed are read again, and only those
    const seen = this.#seen.get(id);
    if (seen !== undefined && followed.readAt !== undefined && (seen.base !== followed.readAt.base || seen.head !== followed.readAt.head)) {
      this.#takeMove(id, followed, followed.readAt, seen, rows, changes, now.editable);
      followed.readAt = seen;
    }
    if (followed.editable !== now.editable) {
      followed.editable = now.editable;
      // the last chapter's rows read the disk or the branch, whichever the
      // checkout makes them: read again
      followed.liveRead.clear();
      if (!now.editable) {
        // the branch's own content again, where the disk's was shown
        for (const key of followed.fromDisk) {
          const row = followed.committed.get(key);
          if (row !== undefined) {
            changes.set(key, row);
          }
        }
        followed.fromDisk.clear();
      }
    }
    if (now.editable) {
      this.#readDisk(id, followed, rows, changes);
    }
    const named = chapters?.chapters ?? (this.#hub.state.reviews[id]?.chapters as LiveChapters["chapters"] | undefined) ?? {};
    this.#followScope(id, followed, now.scope, now.editable, rows, changes, named);
    this.#followStops(followed, now.stops, rows, changes);
    this.#readMissing(id, followed, now.editable, rows, changes, named);
    this.#setRows(id, changes);
    if (chapters !== undefined) {
      this.#setChapters(id, chapters);
    }
  }

  /** every file a commit's chapter names has a row: a commit remade since
      the build, its chapter renamed for what it became, is read now. A
      file of the whole range comes in by its scope instead (#followScope) */
  #readMissing(
    id: string,
    followed: Followed,
    editable: boolean,
    rows: Record<string, LiveRow>,
    changes: Map<string, LiveRow>,
    chapters: LiveChapters["chapters"],
  ): void {
    for (const chapter of Object.values(chapters)) {
      if (chapter.commit === undefined) {
        continue;
      }
      for (const item of chapter.items) {
        const key = sideKey(item.path, chapter.commit);
        if (rows[key] !== undefined || changes.has(key) || isImagePath(item.path) || followed.unreadable.has(key)) {
          continue;
        }
        const from = followed.review.renamedFrom?.[key];
        const where: Where = { path: item.path, ...(chapter.commit === undefined ? {} : { commit: chapter.commit }), ...(from === undefined ? {} : { from }) };
        const row = this.#readWhole(id, where, editable);
        if (row === undefined) {
          followed.unreadable.add(key);
          continue;
        }
        changes.set(key, row);
        followed.where.set(key, where);
        if (editable && readsDisk(where)) {
          followed.fromDisk.add(key);
        } else {
          followed.committed.set(key, row);
        }
      }
    }
  }

  /**
   * each review that follows a branch, looked at where it is now: one whose
   * branch or base moved - a commit, an amend, a rebase, made anywhere - is
   * followed there. Its commits remade are matched to what they became, so
   * its ticks and any order authored by commit follow them; it is read at
   * the new base and head from now on; and the files whose own diff the
   * move changed are read again (#takeMove) - a PR rebased onto an amended
   * one, its own diff as it was, has nothing read again. Its pill pulses
   * meanwhile, and nothing else is said. Nothing is built again
   */
  async #followMoves(): Promise<void> {
    const following = this.#source.following();
    if (following.length === 0) {
      this.#settlePulses();
      return;
    }
    const heads = await this.#source.heads();
    // a rebase or merge part-way through: where it ends up is what counts
    if (heads.mid) {
      return;
    }
    for (const review of following) {
      const at = heads.stores[review.id];
      const was = this.#seen.get(review.id) ?? { base: review.baseSha, head: review.headSha };
      const head = review.head === undefined ? (at?.headNow ?? undefined) : heads.heads[review.head];
      if (at === undefined || head === undefined) {
        continue;
      }
      // every PR at once has no base ref of its own to read where it is
      const base =
        review.baseRef === undefined ? at.baseNow
        : head === was.head ? was.base
        : (this.#source.forkBase(review.baseRef, head) ?? was.base);
      const now = { base, head };
      this.#seen.set(review.id, now);
      this.#how.set(review.id, review.worktree === true ? "worktree" : review.commitsOnly === true ? "commits" : "range");
      if (was.base === now.base && was.head === now.head) {
        continue;
      }
      const replaced = this.#source.rewritten(was, now);
      this.#source.remapAfterMove(replaced);
      this.#source.movedTo(review.id, now.base, now.head);
      const remade = this.#remade.get(review.id) ?? new Map<string, string>();
      for (const [old, made] of replaced) {
        remade.set(old, made);
      }
      this.#remade.set(review.id, remade);
      const changed = this.#changedBetween(review.id, was, now);
      const why = this.#source.why(review.id);
      console.log(
        `  ${review.label === "" ? "the branch" : review.label} moved${why === "" ? "" : ` (${why})`} - ${
          review.commitsOnly === true ? `its commits followed (${replaced.size} remade)`
          : changed.length === 0 ? "its own diff is as it was: nothing to read again"
          : `reading again ${changed.length === 1 ? (changed[0] ?? "") : `${changed.length} files`}`
        }`,
      );
      if (changed.length > 0) {
        this.#pulsing.set(review.key, Date.now() + pulseMs);
      }
    }
    this.#settlePulses();
  }

  /** commits remade since the page was built, by what they were, per review */
  readonly #remade = new Map<string, Map<string, string>>();

  /** what a commit the build named is now, after however many rewrites */
  #madeOf(id: string, sha: string): string {
    const remade = this.#remade.get(id);
    let now = sha;
    for (let hops = 0; hops < 100; hops++) {
      const next = remade?.get(now);
      if (next === undefined || next === now) {
        break;
      }
      now = next;
    }
    return now;
  }

  /** what each review that follows a branch was last seen at */
  readonly #seen = new Map<string, At>();
  /** the PRs a move changed the diff of, pulsing on their pills, until when */
  readonly #pulsing = new Map<string, number>();

  #settlePulses(): void {
    const now = Date.now();
    for (const [key, until] of this.#pulsing) {
      if (until <= now) {
        this.#pulsing.delete(key);
      }
    }
    this.#hub.setPage("updating", [...this.#pulsing.keys()].sort());
  }

  /** how each review followed reads its branch: a range's diff, a working
      tree's (HEAD against the disk), or only its commits, as authored */
  readonly #how = new Map<string, "range" | "worktree" | "commits">();

  /** the files whose diff differs between two ranges: what each was and is,
      and where from. A working tree's review reads the disk, not its head,
      so for it every file the base moved over has a new diff; one read
      commit by commit has no diff of the range to change */
  #changedBetween(id: string, was: At, now: At): string[] {
    const how = this.#how.get(id);
    if (how === "commits") {
      return [];
    }
    if (how === "worktree") {
      return [...this.#source.rawDiff(was.base, now.base).keys()];
    }
    const before = this.#source.rawDiff(was.base, was.head);
    const after = this.#source.rawDiff(now.base, now.head);
    return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
  }

  /** a move taken into a review's rows: each row of the range whose diff
      it changed read again at the new base and head - the rest, and every
      commit's own rows, left exactly as they are - and the build's other
      parts brought along: renames, the commits remade, what it is read
      between */
  #takeMove(id: string, followed: Followed, from: At, to: At, rows: Record<string, LiveRow>, changes: Map<string, LiveRow>, editable: boolean): void {
    const now = this.#source.rawDiff(to.base, to.head);
    const changed = this.#changedBetween(id, from, to);
    const renamedFromNow = (path: string): string | undefined => {
      const was = now.get(path)?.split(" ")[3];
      return was === undefined || was === "" ? undefined : was;
    };
    for (const path of changed) {
      const row = rows[path];
      const where = followed.where.get(path);
      if (row === undefined || where?.commit !== undefined || isImagePath(path)) {
        continue;
      }
      // the branch's own content, and the disk's where the checkout is the
      // review's - each kept, for the checkout moving off it or onto it
      let committed: Required<LiveRow>;
      let shown: Required<LiveRow>;
      try {
        committed = this.#source.atBase(id, path, renamedFromNow(path), false);
        shown = editable ? this.#source.atBase(id, path, renamedFromNow(path), true) : committed;
      } catch {
        continue;
      }
      // a row the build carried no text for keeps none, unless asked for whole
      const bare = row.before === undefined && !followed.whole.has(path);
      const textOf = (read: Required<LiveRow>): LiveRow => (bare ? { added: read.added, removed: read.removed } : read);
      changes.set(path, textOf(shown));
      followed.committed.set(path, textOf(committed));
      const was = renamedFromNow(path);
      followed.where.set(path, { path, ...(was === undefined ? {} : { from: was }) });
      if (editable) {
        followed.fromDisk.add(path);
      }
    }
    const part = this.#hub.state.reviews[id]?.built as LiveBuilt | undefined;
    if (part === undefined) {
      return;
    }
    const renamedFrom = { ...part.payload.renamedFrom };
    const moves = { ...part.payload.moves };
    const mechanical = { ...part.payload.mechanical };
    for (const path of changed) {
      const was = renamedFromNow(path);
      if (was === undefined) {
        delete renamedFrom[path];
      } else {
        renamedFrom[path] = was;
      }
      // what was found moved or mechanical in it is of the diff it had
      delete moves[path];
      delete mechanical[path];
    }
    const commits = part.payload.commits?.map((commit) => {
      const made = this.#madeOf(id, commit.sha);
      return made === commit.sha ? commit : (
          { ...commit, sha: made, short: made.slice(0, commit.short.length), ...(commit.refs === undefined ? {} : { refs: { before: this.#source.nameOf(`${made}^`), after: this.#source.nameOf(made) } }) }
        );
    });
    const refs = part.payload.refs === undefined ? undefined : { before: this.#source.nameOf(to.base), after: { ...part.payload.refs.after, sha: to.head } };
    this.#hub.setReview(id, "built", {
      ...part,
      shell: { ...part.shell, baseSha: to.base, headSha: to.head },
      payload: {
        ...part.payload,
        renamedFrom,
        moves,
        mechanical,
        ...(commits === undefined ? {} : { commits }),
        ...(refs === undefined ? {} : { refs }),
      },
    } satisfies LiveBuilt);
  }

  /** every row that reads the disk, read again where the disk changed */
  #readDisk(id: string, followed: Followed, rows: Record<string, LiveRow> | Map<string, LiveRow>, changes: Map<string, LiveRow>): void {
    // a row read again this round - a move taken in - is what the disk is
    // compared with
    const rowOf = (key: string): LiveRow | undefined => changes.get(key) ?? (rows instanceof Map ? rows.get(key) : rows[key]);
    for (const [key, where] of followed.where) {
      const row = rowOf(key);
      // a row with no text - too long for the build, an image - has none to
      // read, until it is asked for whole
      if (row?.before === undefined || !readsDisk(where)) {
        continue;
      }
      const sha = this.#source.shaOnDisk(where.path);
      if (sha === undefined || sha === row.sha) {
        continue;
      }
      try {
        const fresh =
          where.commit === undefined ?
            { before: row.before, ...this.#source.onDisk(id, where.path) }
          : this.#source.ofStop(where.commit, [{ path: where.path, ...(where.from === undefined ? {} : { from: where.from }) }])[where.path];
        if (fresh !== undefined) {
          changes.set(key, fresh);
          followed.fromDisk.add(key);
        }
      } catch {
        // outside the repo: not this review's file to read
      }
    }
  }

  /** the change as it is now against the reading order: what it no longer
      covers, the status of what it does, and what it covers that the
      reading order doesn't list - read into rows of the last chapter */
  #followScope(
    id: string,
    followed: Followed,
    scope: { path: string; status: string; from?: string }[] | null,
    editable: boolean,
    rows: Record<string, LiveRow>,
    changes: Map<string, LiveRow>,
    chapters: LiveChapters["chapters"],
  ): void {
    // a review authored commit by commit has rows that are history: there is
    // no one scope
    if (scope === null || (followed.review.commits ?? []).length > 0) {
      this.#hub.setReview(id, "scope", null);
      return;
    }
    const listed = new Set(
      Object.values(chapters)
        .filter((chapter) => chapter.commit === undefined)
        .flatMap((chapter) => chapter.items.map((item) => item.path)),
    );
    const skipped = new Set(followed.review.leftOut ?? []);
    const inScope = new Map(scope.map((file) => [file.path, file.status]));
    // images have nothing the server can stream into a row yet
    const live = scope.filter((file) => !listed.has(file.path) && !skipped.has(file.path) && !isImagePath(file.path));
    const read: LiveScope["live"] = [];
    for (const file of live) {
      const signature = `${file.status} ${file.from ?? ""}`;
      if (followed.liveRead.get(file.path) !== signature || rows[file.path] === undefined) {
        try {
          changes.set(file.path, this.#source.atBase(id, file.path, file.from, editable));
        } catch {
          continue;
        }
        followed.liveRead.set(file.path, signature);
        followed.where.set(file.path, { path: file.path, ...(file.from === undefined ? {} : { from: file.from }) });
        if (editable) {
          followed.fromDisk.add(file.path);
        }
      }
      read.push({ path: file.path, status: file.status, ...(file.from === undefined ? {} : { from: file.from }) });
    }
    const next: LiveScope = {
      gone: [...listed].filter((path) => !inScope.has(path)).sort(),
      status: Object.fromEntries([...listed].flatMap((path) => (inScope.has(path) ? [[path, inScope.get(path) ?? ""]] : [])).sort()),
      live: read,
    };
    this.#hub.setReview(id, "scope", next);
  }

  /** the rows of every stop a page has read, as the commit bar has it now:
      a commit's once, staged and working again whenever a file of theirs
      changes */
  #followStops(followed: Followed, stops: ReviewStop[] | null, rows: Record<string, LiveRow>, changes: Map<string, LiveRow>): void {
    for (const stop of stops ?? []) {
      if (!followed.stops.has(stop.key)) {
        continue;
      }
      const wanted = stop.files.filter((file) => {
        const key = sideKey(file.path, stop.key);
        return rows[key] === undefined || followed.stopIds.get(key) !== (file.sha ?? "");
      });
      if (wanted.length === 0) {
        continue;
      }
      let read: Record<string, Required<LiveRow>>;
      try {
        read = this.#source.ofStop(stop.key, wanted.map((file) => ({ path: file.path, ...(file.from === undefined ? {} : { from: file.from }) })));
      } catch {
        continue;
      }
      for (const file of wanted) {
        const row = read[file.path];
        if (row === undefined) {
          continue;
        }
        const key = sideKey(file.path, stop.key);
        changes.set(key, row);
        followed.stopIds.set(key, file.sha ?? "");
        followed.where.set(key, { path: file.path, commit: stop.key, ...(file.from === undefined ? {} : { from: file.from }) });
      }
    }
  }

  /** a page reads a stop of the commit bar: its rows, read now, and kept as
      they are from here on */
  async readStop(id: string, stop: string): Promise<void> {
    const followed = this.#followed.get(id);
    if (followed === undefined) {
      return;
    }
    followed.stops.add(stop);
    const now = await this.#source.now(id);
    if (now === undefined) {
      return;
    }
    const changes = new Map<string, LiveRow>();
    this.#followStops(followed, now.stops, this.#rowsOf(id), changes);
    this.#setRows(id, changes);
  }

  /** a row too long for the build to carry, asked for whole: read now, and
      followed like any other from here on */
  showWhole(id: string, path: string, commit: string | undefined, from: string | undefined): boolean {
    const followed = this.#followed.get(id);
    if (followed === undefined) {
      return false;
    }
    const key = sideKey(path, commit);
    const editable = followed.editable === true;
    const where: Where = { path, ...(commit === undefined ? {} : { commit }), ...(from === undefined ? {} : { from }) };
    const row = this.#readWhole(id, where, editable);
    if (row === undefined) {
      return false;
    }
    followed.whole.add(key);
    followed.where.set(key, where);
    if (editable && commit === undefined) {
      followed.fromDisk.add(key);
    } else {
      followed.committed.set(key, row);
    }
    this.#setRows(id, new Map([[key, row]]));
    return true;
  }

  /** a save the page made: the row as it is on disk now, at once - not at
      the next round */
  saved(id: string, path: string): void {
    const followed = this.#followed.get(id);
    if (followed?.editable !== true) {
      return;
    }
    const changes = new Map<string, LiveRow>();
    this.#readDisk(id, followed, this.#rowsOf(id), changes);
    this.#setRows(id, new Map([...changes].filter(([key]) => followed.where.get(key)?.path === path)));
  }

  /** a groups json's chapters, in reading order, each commit an author named
      by its sha, as the build names it - or undefined, where it isn't one */
  async #readGroups(path: string): Promise<ReviewGroup[] | undefined> {
    let authored: Authored;
    try {
      authored = JSON.parse(readFileSync(path, "utf8")) as Authored;
    } catch {
      return undefined;
    }
    if (authored.commits === undefined) {
      return Array.isArray(authored.groups) ? authored.groups : undefined;
    }
    const groups: ReviewGroup[] = [];
    for (const commit of authored.commits) {
      const sha =
        commit.ref === uncommittedRef ? uncommittedRef
        : await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `${commit.ref}^{commit}`], { cwd: this.#repo, encoding: "utf8" })
            .then(({ stdout }) => stdout.trim())
            .catch(() => undefined);
      if (sha === undefined || sha === "") {
        return undefined;
      }
      groups.push(...commit.groups.map((group) => ({ ...group, commit: sha, ...(commit.pr === undefined ? {} : { pr: commit.pr }) })));
    }
    return groups;
  }
}
