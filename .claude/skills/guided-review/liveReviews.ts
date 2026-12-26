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
   - `scope`: the files the change covers now against the reading order.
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
};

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
      await this.#followGroups(id, followed);
      await this.#followRows(id, followed);
    }
  }

  async #followGroups(id: string, followed: Followed): Promise<void> {
    const stamp = stampOf(followed.groupsFile);
    if (stamp === followed.groupsStamp || followed.groupsFile === undefined) {
      return;
    }
    followed.groupsStamp = stamp;
    const groups = await this.#readGroups(followed.groupsFile);
    // half written, or not a reading order: the next look reads it again
    if (groups === undefined) {
      followed.groupsStamp = "";
      return;
    }
    const live = liveChaptersOf(groups);
    const was = this.#hub.state.reviews[id];
    if (JSON.stringify(was?.order) !== JSON.stringify(live.order) || JSON.stringify(was?.chapters) !== JSON.stringify(live.chapters)) {
      console.log(`  the reading order changed (${followed.groupsFile}) - its chapters are taken in`);
    }
    this.#setChapters(id, live);
  }

  /** what git and the disk say of the review's rows now, taken in where
      they changed */
  async #followRows(id: string, followed: Followed): Promise<void> {
    const now = await this.#source.now(id);
    if (now === undefined || this.#followed.get(id) !== followed) {
      return;
    }
    const rows = this.#rowsOf(id);
    const changes = new Map<string, LiveRow>();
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
    this.#followScope(id, followed, now.scope, now.editable, rows, changes);
    this.#followStops(followed, now.stops, rows, changes);
    this.#setRows(id, changes);
  }

  /** every row that reads the disk, read again where the disk changed */
  #readDisk(id: string, followed: Followed, rows: Record<string, LiveRow> | Map<string, LiveRow>, changes: Map<string, LiveRow>): void {
    const rowOf = (key: string): LiveRow | undefined => (rows instanceof Map ? rows.get(key) : rows[key]);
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
  ): void {
    // a review authored commit by commit has rows that are history: there is
    // no one scope
    if (scope === null || (followed.review.commits ?? []).length > 0) {
      this.#hub.setReview(id, "scope", undefined);
      return;
    }
    const chapters = (this.#hub.state.reviews[id]?.chapters as LiveChapters["chapters"] | undefined) ?? {};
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
