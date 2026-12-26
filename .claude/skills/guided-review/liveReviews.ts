/* each review's reading order, as the server holds it and sends it to the
   page (liveHub.ts): its chapters, from what they are written in - the
   groups json the build was given - and followed from there. An agent
   rewriting the reading order, by writing the groups json again or by
   running the build again over the same page, changes the chapters under
   every open page, and only the chapters that changed: a file moved to
   another chapter is still the same file, with the same row.

   A review is read in when a page first watches it - its build's payload,
   for what the build wrote - and then whenever what it is read from moves:
   the page built again (the html), or its groups json written. */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";

import { type LiveHub } from "./liveHub.ts";
import { type LiveChapters, liveChaptersOf } from "./src/liveReview.ts";
import { type ReviewGroup, uncommittedRef } from "./src/ReviewPayload.ts";

const execFileAsync = promisify(execFile);

/** the part of a review's payload the reading order is read from */
export type BuiltReview = {
  groups: ReviewGroup[];
  /** the groups json it was built from - absent for a review nobody wrote
      one for, and for a page built before this */
  groupsFile?: string;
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
};

const stampOf = (path: string | undefined): string => {
  if (path === undefined || !existsSync(path)) {
    return "-";
  }
  const stat = statSync(path);
  return `${stat.mtimeMs}:${stat.size}`;
};

export class LiveReviews {
  readonly #hub: LiveHub;
  readonly #repo: string;
  /** a review's payload as the page is built now, with the page's mtime */
  readonly #built: (reviewId: string) => { builtAt: number; review: BuiltReview } | undefined;
  readonly #followed = new Map<string, Followed>();

  constructor(hub: LiveHub, repo: string, built: (reviewId: string) => { builtAt: number; review: BuiltReview } | undefined) {
    this.#hub = hub;
    this.#repo = repo;
    this.#built = built;
  }

  /** pages are reading these: each is read in, the first time */
  watch(reviewIds: readonly string[]): void {
    for (const id of reviewIds) {
      if (!this.#followed.has(id)) {
        this.#takeBuild(id);
      }
    }
  }

  /** the build of a review, as the page is built now: its chapters */
  #takeBuild(id: string): void {
    const built = this.#built(id);
    if (built === undefined) {
      return;
    }
    const { groupsFile } = built.review;
    // the groups json is read again next round, whatever it is: the build
    // may have read it before it was last written. Read as the build has it,
    // it changes nothing
    this.#followed.set(id, { builtAt: built.builtAt, ...(groupsFile === undefined ? {} : { groupsFile }), groupsStamp: "" });
    this.#setChapters(id, liveChaptersOf(built.review.groups));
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
   * what each review is read from, looked at again: a page built again
   * gives its chapters afresh, and a groups json written since gives its
   * own. Cheap where nothing moved - a stat each
   */
  async follow(): Promise<void> {
    for (const [id, followed] of this.#followed) {
      const built = this.#built(id);
      if (built !== undefined && built.builtAt !== followed.builtAt) {
        this.#takeBuild(id);
        continue;
      }
      const stamp = stampOf(followed.groupsFile);
      if (stamp === followed.groupsStamp || followed.groupsFile === undefined) {
        continue;
      }
      followed.groupsStamp = stamp;
      const groups = await this.#readGroups(followed.groupsFile);
      // half written, or not a reading order: the next look reads it again
      if (groups === undefined) {
        followed.groupsStamp = "";
        continue;
      }
      const live = liveChaptersOf(groups);
      const was = this.#hub.state.reviews[id];
      if (JSON.stringify(was?.order) !== JSON.stringify(live.order) || JSON.stringify(was?.chapters) !== JSON.stringify(live.chapters)) {
        console.log(`  the reading order changed (${followed.groupsFile}) - its chapters are taken in`);
      }
      this.#setChapters(id, live);
    }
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
