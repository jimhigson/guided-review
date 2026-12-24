#!/usr/bin/env node
/* Serve a built guided review, with save-back, note and tick persistence.
 *
 * The page build.ts / buildStack.ts writes is static and read-only. Served
 * through here it gains three things: the modified side of each Monaco diff
 * becomes editable with a Save button that writes to the working tree, and
 * review notes and ticks persist to json files instead of localStorage.
 *
 *   node serve.ts --html <scratchpad>/review.html [--repo .] [--port 0] [--open]
 *
 * A page can carry several reviews (a PR stack); each keeps its own files, in
 * a directory named after its review id, beside the html:
 *
 *   <scratchpad>/<review id>/{ticks.json, notes.json, notes.md, token}
 *
 * so rebuilding the same review anywhere picks up the progress it already
 * has. The shell is re-read when the html changes on disk, so a stack review
 * contributed later (rebuild in place) gets its store without a restart.
 *
 * Only the review whose head branch the --repo checkout has on disk may save
 * back - the others' editors are read-only, their notes and ticks still live.
 * Localhost only, and every write is gated on a token kept beside the review
 * plus the sha256 the page was built from - a file that moved on disk since
 * then is a 409, not a silent clobber.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/* the notes file is hand-editable and written while it is being read, so what
   comes off disk is described as what it may actually be rather than as what
   the page writes */

type NoteMessage = { from?: string; text?: string; asking?: boolean };

type Note = {
  line?: number;
  /** the single-text shape a note started as */
  text?: string;
  messages?: NoteMessage[];
  /** how many messages an agent has confirmed seeing - see ackNote.ts */
  ackedThrough?: number;
  /** how many messages it had when the reviewer closed it - see src/notes.ts */
  closedThrough?: number;
};

type Notes = Record<string, Note[]>;

/** the slice of the page's shell this server routes on */
type ShellReview = {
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
};

/** the slice of a review's payload this server reads */
type PayloadSlice = {
  groups: { commit?: string; live?: boolean; items: { path: string }[] }[];
  leftOut?: string[];
};

/** a git command's trimmed output, or undefined when it fails */
const gitOut = (repo: string, ...args: string[]): string | undefined => {
  try {
    return execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
};

import { forkBaseOf } from "./forkPoint.ts";
import { ActionOutputReader } from "./actionOutputs.ts";
import { requireInstalled } from "./installed.ts";
import { commentOnPr, fetchPrComments, replyToThread } from "./github.ts";
import { type ActionOutputs } from "./src/actionTypes.ts";
import { type GithubReview } from "./src/githubTypes.ts";
import { changeIdOf } from "./src/sinceTicked.ts";
import { isBehindHere, nameOfCommit, pushStateOf } from "./reviewAssembly.ts";
import {
  applyPlan,
  changedBetween,
  commitHoldRefs,
  type Conflict,
  countsBetween,
  discardHold,
  EditRefused,
  fileAt,
  heldOn,
  planCommitHold,
  planRestack,
  restackRefs,
  checkoutChanged,
  foldIntoHold,
  renamesBetween,
  saveToHold,
  staleAbove,
  subjectOf,
} from "./stackEdit.ts";
import { parseNameStatus, type ScopeFile, scopeFiles, untrackedFiles } from "./scopeFiles.ts";
import { type EditIndex, type PushState, type RebuildProgress, type RebuildRecipe, type ReviewStop, stagedRef, uncommittedRef, workingRef } from "./src/ReviewPayload.ts";

const marker = "<!--REVIEW_SERVER-->";
const shellPattern = /<script type="application\/json" id="shell">(?<json>[\s\S]*?)<\/script>/;

/* monaco is served from this skill's own install - the page has no other
   source for it, so its absence is a startup failure, not a degraded mode */
const skillDir = dirname(fileURLToPath(import.meta.url));
const monacoDir = join(skillDir, "node_modules", "monaco-editor", "min", "vs");
requireInstalled(skillDir);
if (!existsSync(join(monacoDir, "loader.js"))) {
  throw new Error(
    `monaco is not installed at ${monacoDir} - run \`pnpm install --ignore-workspace\` in ${skillDir}`,
  );
}

const monacoMimes: Record<string, string> = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".ttf": "font/ttf",
  ".json": "application/json",
};

const serveMonaco = (path: string, response: ServerResponse): void => {
  const target = join(monacoDir, path.slice("/vs/".length));
  const inside = relative(monacoDir, target);
  if (inside.startsWith("..") || !existsSync(target) || !statSync(target).isFile()) {
    respondJson(response, 404, { error: `no such monaco file: ${path}` });
    return;
  }
  const body = readFileSync(target);
  response.writeHead(200, {
    "Content-Type": monacoMimes[extname(target)] ?? "application/octet-stream",
    "Content-Length": body.length,
    // versioned by the monaco install itself; the browser can keep it
    "Cache-Control": "max-age=86400",
  });
  response.end(body);
};

/* mermaid draws the charts a CI output can carry (ActionOutputs.tsx). It is
   only ever loaded by a page showing one, so it is served the way monaco is,
   from this install, but its absence costs nothing more than the charts */
const mermaidDir = join(skillDir, "node_modules", "mermaid", "dist");

const serveMermaid = (path: string, response: ServerResponse): void => {
  const target = join(mermaidDir, path.slice("/mermaid/".length));
  const inside = relative(mermaidDir, target);
  if (inside.startsWith("..") || !existsSync(target) || !statSync(target).isFile()) {
    respondJson(response, 404, { error: `no such mermaid file: ${path}` });
    return;
  }
  const body = readFileSync(target);
  response.writeHead(200, {
    "Content-Type": target.endsWith(".mjs") || target.endsWith(".js") ? "text/javascript" : "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": "max-age=86400",
  });
  response.end(body);
};

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

type Options = { html: string; repo: string; port: number; open: boolean; actionsEvery: number };

const parseOptions = (): Options => {
  const { values } = parseArgs({
    options: {
      html: { type: "string" },
      repo: { type: "string", default: process.cwd() },
      port: { type: "string", default: "0" },
      open: { type: "boolean", default: false },
      // how often to read the CI outputs .guidedReview/config.json asks for
      "actions-every": { type: "string", default: "60" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help === true || values.html === undefined) {
    console.log("serve.ts --html <review.html> [--repo .] [--port 0] [--open] [--actions-every 60]");
    process.exit(values.html === undefined ? 1 : 0);
  }
  return {
    html: resolve(values.html),
    repo: resolve(values.repo),
    port: Number(values.port),
    open: values.open,
    actionsEvery: Math.max(1, Number(values["actions-every"]) || 60),
  };
};

/** a note is a thread; the single-text shape it started as reads as its first
    message. Never raises: a half-written or hand-edited note file must not take
    the server down mid-review */
const normalise = (note: Note): Note => {
  if (Array.isArray(note.messages)) {
    return note;
  }
  const first: NoteMessage[] =
    note.text === undefined ? [] : [{ from: "reviewer", text: note.text }];
  return { line: note.line ?? 1, messages: first };
};

const flatten = (notes: Notes): Set<string> =>
  new Set(
    Object.entries(notes).flatMap(([path, forPath]) =>
      forPath
        .map(normalise)
        .flatMap((note) =>
          (note.messages ?? []).map(
            (message) => `${path}:${note.line} ${message.from}: ${message.text}`,
          ),
        ),
    ),
  );

const asMarkdown = (notes: Notes): string => {
  const thread = (raw: Note): string => {
    const note = normalise(raw);
    const messages = note.messages ?? [];
    const [first, ...rest] = messages;
    if (first === undefined) {
      return "";
    }
    // closed, nothing more is wanted on it - until something is said after
    const closed = note.closedThrough !== undefined && note.closedThrough >= messages.length;
    const head = `- L${note.line}${closed ? " (closed by the reviewer)" : ""}: ${first.text ?? ""}`;
    const replies = rest.map((message) => `  - ${message.from ?? "?"}: ${message.text ?? ""}`);
    return replies.length > 0 ? `${head}\n${replies.join("\n")}` : head;
  };

  return Object.entries(notes)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([path, forPath]) => {
      const threads = forPath.map(thread).filter((line) => line !== "");
      return threads.length > 0 ? `### ${path}\n${threads.join("\n")}` : "";
    })
    .filter((section) => section !== "")
    .join("\n\n");
};

/** one review's persistence: its ticks and notes files, named by its id */
class ReviewStore {
  id: string;
  /** how this review is named in the server's own output */
  label: string;
  /** the commit this review's diff is measured from - live line counts diff
      against this, never the working checkout's index, so they always read
      against the same base the review itself does. Moves when `baseRef`
      does: the page is rebuilt when it moves, and this follows the page */
  baseSha: string;
  /** the head commit the page was built at - see ShellReview.headSha */
  headSha: string | undefined;
  /** what the before side follows (ShellReview.baseRef), and the head it is
      measured against - absent where the before side is history */
  baseRef: string | undefined;
  head: string | undefined;
  /** what moved the branch last, as the reflog put it ("rebase (finish)…") */
  movedBecause = "";
  /** a rebuild is running, or failed for this head and base - not retried
      until one of them moves again */
  rebuilding = false;
  /** when the running rebuild began */
  rebuildStartedAt = 0;
  failedFor = "";
  /** why the last rebuild failed, for the page to say - cleared by one that works */
  failure = "";
  /** the files the reading order lists, and those it leaves out on purpose -
      what a file coming into scope is new against */
  listed = new Set<string>();
  leftOut = new Set<string>();
  /** read commit by commit: its rows are history, and the scope isn't followed */
  perCommit = false;
  /** what has been said about the scope already, so each is said once */
  #announced = new Set<string>();
  notesFile: string;
  notesMarkdown: string;
  ticksFile: string;
  /** what prComments.ts last read off the forge for this review */
  githubFile: string;
  /** what each tick was of, both sides, by the tick's own id - so a file that
      changes after it was read can show which of its changes were read */
  tickedDir: string;
  #seen: Set<string>;

  constructor(
    htmlDir: string,
    id: string,
    label: string,
    baseSha: string,
    baseRef: string | undefined,
    head: string | undefined,
  ) {
    this.id = id;
    this.label = label;
    this.baseSha = baseSha;
    this.baseRef = baseRef;
    this.head = head;
    const dir = join(htmlDir, id);
    mkdirSync(dir, { recursive: true });
    this.notesFile = join(dir, "notes.json");
    this.notesMarkdown = join(dir, "notes.md");
    this.ticksFile = join(dir, "ticks.json");
    this.githubFile = join(dir, "github.json");
    this.tickedDir = join(dir, "ticked");
    this.#seen = flatten(this.readNotes());
  }

  /** says, once each, what has come into scope since the reading order was
      written and what in it no longer differs - for the agent watching this
      output to place in the groups json */
  announceScope(scope: ScopeFile[]): void {
    const inScope = new Set(scope.map((file) => file.path));
    const said: string[] = [];
    for (const file of scope) {
      if (!this.listed.has(file.path) && !this.leftOut.has(file.path)) {
        said.push(
          `new in scope: ${file.path} (${file.status}${file.from === undefined ? "" : ` from ${file.from}`}) - not in the reading order`,
        );
      }
    }
    for (const path of this.listed) {
      if (!inScope.has(path)) {
        said.push(`not in the change any more: ${path}`);
      }
    }
    for (const line of said.filter((entry) => !this.#announced.has(entry))) {
      console.log(`  ${this.label === "" ? "" : `${this.label} `}${line}`);
    }
    this.#announced = new Set(said);
  }

  static read(path: string): string {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "";
  }

  /** same tolerance as the notes: a half-written or hand-edited file must not
      take the server down mid-review */
  /** each a key, or {key, sha} - what the tick was of (see ticks.ts) */
  readTicks(): unknown[] {
    try {
      const read: unknown = JSON.parse(ReviewStore.read(this.ticksFile) || "[]");
      return Array.isArray(read) ? (read as string[]) : [];
    } catch {
      return [];
    }
  }

  writeTicks(ticked: unknown[]): void {
    writeFileSync(this.ticksFile, JSON.stringify(ticked, null, 2), "utf8");
  }

  /** a tick's id is the page's own, of any shape - named on disk by its hash */
  #tickedFile(id: string): string {
    return join(this.tickedDir, `${sha256(id)}.json`);
  }

  /** the diff a tick was of, as the page had it when ticked. The same diff
      ticked twice is the same file, so a write over one changes nothing */
  writeTicked(id: string, sides: { before: string; after: string }): void {
    mkdirSync(this.tickedDir, { recursive: true });
    writeFileSync(this.#tickedFile(id), JSON.stringify(sides), "utf8");
  }

  readTicked(id: string): { before: string; after: string } | undefined {
    try {
      const read = JSON.parse(ReviewStore.read(this.#tickedFile(id)) || "null") as { before?: unknown; after?: unknown } | null;
      return typeof read?.before === "string" && typeof read.after === "string" ?
          { before: read.before, after: read.after }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** the PR's comments, when prComments.ts has read them - undefined when it
      hasn't run, or the review has no PR behind it at all */
  readGithub(): GithubReview | undefined {
    const raw = ReviewStore.read(this.githubFile);
    if (raw === "") {
      return undefined;
    }
    try {
      return JSON.parse(raw) as GithubReview;
    } catch {
      // written while being read, like the notes - the next poll gets it whole
      return undefined;
    }
  }

  readNotes(): Notes {
    // requests are served concurrently, so the notes file can be read while
    // another request is part-way through writing it. Reading no notes for one
    // request is recoverable; taking the server down mid-review is not
    let raw: Notes;
    try {
      raw = JSON.parse(ReviewStore.read(this.notesFile) || "{}") as Notes;
    } catch {
      return {};
    }
    return Object.fromEntries(
      Object.entries(raw).map(([path, forPath]) => [path, forPath.map(normalise)]),
    );
  }

  writeNotes(notes: Notes): void {
    writeFileSync(this.notesFile, JSON.stringify(notes, null, 2), "utf8");
    // the markdown twin is what a person or an agent actually reads
    writeFileSync(this.notesMarkdown, asMarkdown(notes), "utf8");
    const now = flatten(notes);
    for (const line of [...now].filter((entry) => !this.#seen.has(entry)).sort()) {
      console.log(`  note ${this.label} ${line}`);
    }
    this.#seen = now;
  }

  /** put the notes where the agent running the skill will find them */
  handOff(notes: Notes): number {
    this.writeNotes(notes);
    const count = flatten(notes).size;
    console.log(`\n=== ${count} review note(s) handed off (${this.label}) ===`);
    console.log(`    read ${this.notesMarkdown}`);
    console.log(asMarkdown(notes));
    console.log("=== end of notes ===\n");
    return count;
  }
}

class ReviewPage {
  html: string;
  repo: string;
  token: string;
  #stores = new Map<string, ReviewStore>();
  #shellMtimeMs = -1;
  #reviews: ShellReview[] = [];
  /** which PR each commit of the stack belongs to - see EditIndex */
  #edits: EditIndex | undefined;
  /** how the page was built, for building it again - see RebuildRecipe */
  #recipe: RebuildRecipe | undefined;

  constructor(html: string, repo: string) {
    this.html = html;
    this.repo = resolve(repo);
    this.#refreshShell();
    const [firstStore] = this.#stores.values();
    if (firstStore === undefined) {
      throw new Error(`${html} carries no reviews - rebuild it with the current build.ts`);
    }
    this.token = ReviewPage.stableToken(join(dirname(html), firstStore.id, "token"));
  }

  /** kept across restarts, so a page left open in a tab keeps working.
      Its job is only to stop some other page in the browser posting to this
      port behind your back - it is not protecting the review from you, and
      losing notes to a restart would be a far worse failure than the one it
      guards against */
  static stableToken(tokenFile: string): string {
    if (existsSync(tokenFile)) {
      return readFileSync(tokenFile, "utf8").trim();
    }
    const token = randomBytes(24).toString("base64url");
    writeFileSync(tokenFile, token, "utf8");
    chmodSync(tokenFile, 0o600);
    return token;
  }

  /** the html is rebuilt in place as stack reviews are contributed; the shell
      (and so the store list) follows it without a restart */
  #refreshShell(): void {
    const { mtimeMs } = statSync(this.html);
    if (mtimeMs === this.#shellMtimeMs) {
      return;
    }
    this.#shellMtimeMs = mtimeMs;
    const found = shellPattern.exec(readFileSync(this.html, "utf8"));
    if (found?.groups?.json === undefined) {
      throw new Error(`${this.html} carries no shell - rebuild it with the current build.ts`);
    }
    const shell = JSON.parse(found.groups.json) as { reviews: ShellReview[]; edits?: EditIndex };
    this.#reviews = shell.reviews;
    this.#edits = shell.edits;
    const carried = shell.reviews.filter(
      (review): review is ShellReview & { reviewId: string } => review.reviewId !== undefined,
    );
    const labelled = carried.length > 1;
    const html = readFileSync(this.html, "utf8");
    this.#recipe = ReviewPage.payloadOf(html, "recipe") as RebuildRecipe | undefined;
    for (const review of carried) {
      if (!this.#stores.has(review.reviewId)) {
        this.#stores.set(
          review.reviewId,
          new ReviewStore(
            dirname(this.html),
            review.reviewId,
            labelled ? review.label : "",
            // a page built before baseSha existed falls back to HEAD - the old,
            // less exact comparison, rather than failing to serve at all
            review.baseSha ?? "HEAD",
            review.baseRef,
            review.head,
          ),
        );
      }
      const store = this.#stores.get(review.reviewId);
      // a rebuild writes a new page: the store follows what it was built at
      if (store !== undefined) {
        store.baseSha = review.baseSha ?? store.baseSha;
        store.headSha = review.headSha;
        store.baseRef = review.baseRef;
        store.head = review.head;
      }
      const payload = review.block === undefined ? undefined : ReviewPage.payloadOf(html, review.block);
      if (store !== undefined && payload !== undefined) {
        store.listed = new Set(
          payload.groups
            .filter((group) => group.commit === undefined && group.live !== true)
            .flatMap((group) => group.items.map((item) => item.path)),
        );
        store.leftOut = new Set(payload.leftOut ?? []);
        store.perCommit = payload.groups.some((group) => group.commit !== undefined);
      }
    }
  }

  /** the part of a review's inert payload block this server routes on */
  static payloadOf(html: string, block: string): PayloadSlice | undefined {
    const start = html.indexOf(`<script type="application/json" id="${block}">`);
    if (start === -1) {
      return undefined;
    }
    const from = html.indexOf(">", start) + 1;
    const to = html.indexOf("</script>", from);
    try {
      return JSON.parse(html.slice(from, to)) as PayloadSlice;
    } catch {
      return undefined;
    }
  }

  stores(): ReviewStore[] {
    this.#refreshShell();
    return [...this.#stores.values()];
  }

  store(reviewIdParam: null | string): ReviewStore | undefined {
    this.#refreshShell();
    if (reviewIdParam !== null) {
      return this.#stores.get(reviewIdParam);
    }
    // a page built before stacks sends no review param; with one store there
    // is nothing to disambiguate
    const all = [...this.#stores.values()];
    const [only] = all;
    return all.length === 1 ? only : undefined;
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
    this.#refreshShell();
    const carried = this.#reviews.filter((review) => review.reviewId !== undefined);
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
        : { reason: `the checkout is on the review edits of ${editing.branch}, after ${editing.anchor.slice(0, 9)}` };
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

  editableReviewId(): string | undefined {
    return this.editable().reviewId;
  }

  /** what the checkout is now, for an open page to notice a switch made
      outside it - none while git is part-way through a rebase or merge, as
      the detached steps of one are no switch */
  checkoutNow(): { branch: string | null; head: string | null; editableReviewId: string | null; readOnlyReason?: string } | null {
    if (this.#midOperation()) {
      return null;
    }
    const { reviewId, reason } = this.editable();
    return {
      branch: this.checkedOutBranch() ?? null,
      head: gitOut(this.repo, "rev-parse", "HEAD") ?? null,
      editableReviewId: reviewId ?? null,
      // an open page takes a switch in where it is, and says why it can't save
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
    };
  }

  #pushesFor = "";
  #pushes: Record<string, PushState> = {};

  /** each of the page's PRs' branches against its remote's copy - worked
      out again only when a branch or a remote-tracking ref moves (a commit,
      a push, a fetch), which one cheap git call can tell */
  pushes(): Record<string, PushState> {
    this.#refreshShell();
    const refs = gitOut(this.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes") ?? "";
    if (refs === this.#pushesFor) {
      return this.#pushes;
    }
    this.#pushesFor = refs;
    this.#pushes = Object.fromEntries(
      this.#reviews.flatMap((review) => {
        if (review.local !== true || review.head === undefined) {
          return [];
        }
        const state = pushStateOf(this.repo, review.head);
        return state === undefined ? [] : [[review.head, state] as const];
      }),
    );
    return this.#pushes;
  }

  /** the branches of the page's PRs that have commits their remote doesn't */
  unpushed(): string[] {
    return Object.entries(this.pushes()).flatMap(([branch, state]) => (isBehindHere(state) ? [branch] : []));
  }

  /** the reviews the page carries, in order - what an open page compares
      with its own, to know the stack has changed under it */
  stackNow(): string {
    this.#refreshShell();
    return this.#reviews.map((review) => review.key ?? review.label).join(" ");
  }

  /** the stack.json this page was built from, where it was built from one */
  #stackFile(): string | undefined {
    const recipe = this.#recipe;
    if (recipe === undefined) {
      return undefined;
    }
    const at = recipe.args.indexOf(recipe.kind === "stack" ? "--dir" : "--stack");
    const named = at === -1 ? undefined : recipe.args[at + 1];
    return named === undefined ? undefined : recipe.kind === "stack" ? join(named, "stack.json") : named;
  }

  #following = false;

  /**
   * the stack resolved again, as it was first resolved (resolveStack.ts with
   * the arguments it recorded): a PR that joined it, left it or moved in it
   * rewrites stack.json and rebuilds the page, which open pages then load.
   * A stack.json from before resolveStack.ts recorded how it was made can't
   * be followed, and isn't
   */
  async followStack(): Promise<void> {
    const file = this.#stackFile();
    if (this.#following || file === undefined || !existsSync(file) || this.#midOperation()) {
      return;
    }
    const before = JSON.parse(readFileSync(file, "utf8")) as {
      entries: { key: string; head: string; base: string; number?: number }[];
      resolvedWith?: string[];
    };
    if (before.resolvedWith === undefined) {
      return;
    }
    this.#following = true;
    try {
      const resolved = await new Promise<string | undefined>((done) => {
        const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "resolveStack.ts"), ...(before.resolvedWith ?? [])], {
          cwd: this.repo,
          stdio: ["ignore", "pipe", "ignore"],
        });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        child.on("close", (code) => done(code === 0 ? out : undefined));
      });
      if (resolved === undefined) {
        // offline, or gh unavailable: the stack as it was is still a stack
        return;
      }
      const after = JSON.parse(resolved) as typeof before;
      const shape = (stack: typeof before): string =>
        JSON.stringify(stack.entries.map((entry) => [entry.key, entry.head, entry.base, entry.number ?? null]));
      if (after.entries.length < 2 || shape(after) === shape(before)) {
        return;
      }
      const keys = (stack: typeof before): string[] => stack.entries.map((entry) => entry.key);
      const joined = keys(after).filter((key) => !keys(before).includes(key));
      const left = keys(before).filter((key) => !keys(after).includes(key));
      writeFileSync(file, `${JSON.stringify(after, null, 2)}\n`, "utf8");
      console.log(
        `  the stack changed: ${[
          ...joined.map((key) => `${key} joined it (no review yet - author ${join(dirname(file), `${key}.groups.json`)} to add one)`),
          ...left.map((key) => `${key} left it`),
          ...(joined.length === 0 && left.length === 0 ? ["its PRs moved"] : []),
        ].join("; ")} - rebuilding the page`,
      );
      this.rebuildNow();
    } catch (error) {
      console.log(`  following the stack failed: ${(error as Error).message}`);
    } finally {
      this.#following = false;
    }
  }

  /** how often to resolve the stack again: a local gh stack is cheap to
      read; a stack of PRs is asked of the forge, so less often */
  followEveryMs(): number | undefined {
    const file = this.#stackFile();
    if (file === undefined || !existsSync(file)) {
      return undefined;
    }
    const resolvedWith = (JSON.parse(readFileSync(file, "utf8")) as { resolvedWith?: string[] }).resolvedWith;
    return resolvedWith === undefined ? undefined : resolvedWith.includes("--stack") ? 10_000 : 60_000;
  }

  /** the branch the served checkout is on, or undefined when it is on none */
  checkedOutBranch(): string | undefined {
    const branch = gitOut(this.repo, "rev-parse", "--abbrev-ref", "HEAD");
    return branch === undefined || branch === "HEAD" ? undefined : branch;
  }

  /**
   * checks out another PR of the stack in the served checkout, the way the
   * reader would from a terminal: `gh stack checkout <branch>`. Only a branch
   * the page's own stack names - the page asks by name, and nothing else is
   * ever run - and not while git is part-way through a rebase or merge. What
   * `gh` says when it can't (uncommitted changes in the way, say) is the error
   */
  switchTo(branch: string): void {
    this.#refreshShell();
    if (!this.#reviews.some((review) => review.head === branch)) {
      throw new Error(`${branch} is not a branch of this stack`);
    }
    if (this.#midOperation()) {
      throw new Error("git is part-way through a rebase or merge here - finish or abort it first");
    }
    try {
      execFileSync("gh", ["stack", "checkout", branch], {
        cwd: this.repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      });
    } catch (error) {
      const failure = error as { stderr?: string; stdout?: string; message?: string };
      const said = `${failure.stderr ?? ""}${failure.stdout ?? ""}`.trim();
      throw new Error(said === "" ? (failure.message ?? "gh stack checkout failed") : said, { cause: error });
    }
  }

  /** where the review's before side should be read from now: where its head
      left its base ref - which a rebase, or merging the base in, moves; the
      base's old head where the base was rewritten under it (forkPoint.ts) -
      or the base ref itself where there is no head (HEAD, under a working
      tree) */
  baseNow(store: ReviewStore): string {
    if (store.baseRef === undefined) {
      return store.baseSha;
    }
    const base =
      store.head === undefined ?
        gitOut(this.repo, "rev-parse", store.baseRef)
      : forkBaseOf(this.repo, store.baseRef, store.head);
    return base === undefined || base === "" ? store.baseSha : base;
  }

  /** git is part-way through rewriting the branch: a rebase stops at every
      conflict, and the review waits for it to finish rather than rebuilding
      at each step */
  #midOperation(): boolean {
    return ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"].some((name) => {
      const at = gitOut(this.repo, "rev-parse", "--git-path", name);
      return at !== undefined && existsSync(resolve(this.repo, at));
    });
  }

  /**
   * the branch or its base has moved since the page was built - a commit, a
   * rebase, an amend, merging the base in: build the review again, the same
   * way it was first built, so that everything worked out from them (sides,
   * counts, moved code, renames, images) is as a fresh build would make it.
   * Notes and ticks are the review's own files, kept by its pinned id. The
   * page notices the new build on its next poll and takes it in
   */
  maybeRebuild(store: ReviewStore): void {
    const recipe = this.#recipe;
    if (recipe === undefined || recipe.follow === false || store.rebuilding || store.headSha === undefined || this.#midOperation()) {
      return;
    }
    const head = gitOut(this.repo, "rev-parse", store.head ?? "HEAD");
    const base = this.baseNow(store);
    const now = `${head ?? ""} ${base}`;
    if (head === undefined || (head === store.headSha && base === store.baseSha) || now === store.failedFor) {
      return;
    }
    store.rebuilding = true;
    store.rebuildStartedAt = Date.now();
    store.movedBecause = gitOut(this.repo, "reflog", "-1", "--format=%gs", store.head ?? "HEAD") ?? "";
    console.log(
      `  the branch moved${store.movedBecause === "" ? "" : ` (${store.movedBecause})`} - rebuilding the review`,
    );
    // a rebase remakes every commit: their rows' ticks, and any authored
    // order naming them, follow each commit to what it became
    const replaced = this.#rewritten(store.baseSha, store.headSha, base, head);
    if (replaced.size > 0) {
      this.#remapTicks(replaced);
    }
    const dir = join(dirname(this.html), store.id);
    const groups = join(dir, "rebuild-groups.json");
    const leftOut = join(dir, "rebuild-left-out.json");
    writeFileSync(groups, JSON.stringify(this.#remapAuthored(recipe.authored, replaced), null, 2), "utf8");
    writeFileSync(leftOut, JSON.stringify(recipe.leftOut), "utf8");
    const build = join(dirname(fileURLToPath(import.meta.url)), "build.ts");
    const child = spawn(
      process.execPath,
      [build, ...recipe.args, "--groups", groups, "--left-out", leftOut, "--out", this.html],
      { cwd: this.repo, stdio: ["ignore", "ignore", "pipe"] },
    );
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      store.rebuilding = false;
      if (code === 0) {
        store.failedFor = "";
        store.failure = "";
        console.log(`  rebuilt the review at ${head.slice(0, 9)}`);
      } else {
        store.failedFor = now;
        const lines = errors.trim().split("\n");
        const last = lines.slice(-5);
        // the thrown error's own line, not the stack trace or object dump after it
        store.failure =
          lines.find((line) => /^\s*(\w*Error|error|fatal):/.test(line))?.trim() ?? last[last.length - 1] ?? "build.ts failed";
        console.log(`  rebuilding the review failed:\n${last.join("\n")}`);
      }
    });
  }

  /** one carried review as the page has it now: its shell entry, payload and
      image blocks, raw - what a page takes in after a rebuild */
  built(store: ReviewStore): { review: ShellReview; payload: string; images: Record<string, string> } | undefined {
    this.#refreshShell();
    const review = this.#reviews.find((candidate) => candidate.reviewId === store.id);
    if (review?.block === undefined) {
      return undefined;
    }
    const html = readFileSync(this.html, "utf8");
    const raw = (id: string): string | undefined => {
      const start = html.indexOf(`<script type="application/json" id="${id}">`);
      if (start === -1) {
        return undefined;
      }
      const from = html.indexOf(">", start) + 1;
      return html.slice(from, html.indexOf("</script>", from));
    };
    const payload = raw(review.block);
    if (payload === undefined) {
      return undefined;
    }
    const blocks = (JSON.parse(payload) as { images?: Record<string, { block: string }> }).images ?? {};
    const images: Record<string, string> = {};
    for (const { block } of Object.values(blocks)) {
      const content = block === "" ? undefined : raw(block);
      if (content !== undefined) {
        images[block] = content;
      }
    }
    return { review, payload, images };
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
  stops(store: ReviewStore, onDisk: boolean): ReviewStop[] | undefined {
    if (store.baseRef === undefined || store.perCommit || this.#recipe === undefined || this.#recipe.follow === false) {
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
      ].map((file) => ({ ...file, sha: sha256(ReviewStore.read(join(this.repo, file.path))) }));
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

  /** a stop's files, both sides and their counts: a commit against its
      parent, the index against HEAD, the disk against the index */
  stopSides(
    stop: string,
    files: { path: string; from?: string }[],
  ): Record<string, { before: string; after: string; sha: string; added: number; removed: number }> {
    const sides: ReturnType<ReviewPage["stopSides"]> = {};
    for (const { path, from } of files) {
      this.resolveInRepo(path);
      const was = from ?? path;
      const paths = from === undefined ? [path] : [from, path];
      let before: string;
      let after: string;
      let numstat: string;
      if (stop === stagedRef) {
        before = this.#show(`HEAD:${was}`);
        after = this.#show(`:${path}`);
        numstat = gitOut(this.repo, "diff", "--cached", "--numstat", "-M", "--", ...paths) ?? "";
      } else if (stop === workingRef) {
        before = this.#show(`:${was}`);
        after = ReviewStore.read(this.resolveInRepo(path));
        numstat = gitOut(this.repo, "diff", "--numstat", "-M", "--", ...paths) ?? "";
      } else if (stop === uncommittedRef) {
        before = this.#show(`HEAD:${was}`);
        after = ReviewStore.read(this.resolveInRepo(path));
        numstat = gitOut(this.repo, "diff", "HEAD", "--numstat", "-M", "--", ...paths) ?? "";
      } else {
        before = this.#show(`${stop}^:${was}`);
        after = this.#show(`${stop}:${path}`);
        numstat = gitOut(this.repo, "diff", "--numstat", "-M", `${stop}^`, stop, "--", ...paths) ?? "";
      }
      const [added, removed] = numstat.split(/\s+/);
      const counted = added !== undefined && /^\d+$/.test(added) && removed !== undefined;
      sides[path] = {
        before,
        after,
        sha: sha256(after),
        // an untracked file has no diff for git to count: all of it is new
        added: counted ? Number(added) : after.split("\n").filter((line, index, all) => index < all.length - 1 || line !== "").length,
        removed: counted ? Number(removed) : 0,
      };
    }
    return sides;
  }

  /** the files the review's scope covers now, for the page to show any that
      came into it since the review was written - measured from the current
      base to the disk when the checkout is this review, or to its head */
  scopeNow(store: ReviewStore, onDisk: boolean): ScopeFile[] | undefined {
    if (store.baseRef === undefined || store.perCommit) {
      return undefined;
    }
    // a PR's files are those since where it leaves its base now: the PR
    // below amended, and this one rebased onto it, moves that - and until the
    // rebuild is in, the build's own base would count the PR below's new
    // work as this one's
    const scope = scopeFiles(this.repo, store.head === undefined ? store.baseSha : this.baseNow(store), onDisk ? undefined : store.head);
    store.announceScope(scope);
    return scope;
  }

  /** a file as it is at the review's current base - followed from where it
      was then, for a file the review shows renamed - and its line counts
      against what the page's after side is: the disk when the checkout is
      this review, the head otherwise */
  before(
    store: ReviewStore,
    path: string,
    from: string | undefined,
    onDisk: boolean,
  ): { before: string; after: string; sha: string; added: number; removed: number } {
    const base = store.baseSha;
    const was = from ?? path;
    const before = this.#show(`${base}:${was}`);
    const after = onDisk ? [] : [store.head ?? "HEAD"];
    const paths = from === undefined ? [path] : [from, path];
    const numstat = gitOut(this.repo, "diff", "--numstat", "-M", base, ...after, "--", ...paths) ?? "";
    const [added, removed] = numstat.split(/\s+/);
    const current = onDisk ? ReviewStore.read(this.resolveInRepo(path)) : this.#show(`${store.head ?? "HEAD"}:${path}`);
    return {
      before,
      after: current,
      sha: sha256(current),
      ...(added !== undefined && /^\d+$/.test(added) && removed !== undefined ?
        { added: Number(added), removed: Number(removed) }
      : onDisk ? this.lineCounts(path, base)
      : { added: 0, removed: 0 }),
    };
  }

  /** a blob's content as is (not trimmed, as gitOut's is), or empty where
      the path didn't exist at that commit */
  #show(spec: string): string {
    try {
      return execFileSync("git", ["show", spec], {
        cwd: this.repo,
        encoding: "utf8",
        maxBuffer: 512 * 1_024 * 1_024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "";
    }
  }

  /* ---- editing any PR: held edits, committing them, restacking ---------- */

  /** the stack's PRs, trunk end first, as their branches - a review of one
      PR is a stack of one */
  layers(): string[] {
    this.#refreshShell();
    return this.#reviews
      .filter((review) => review.aggregate !== true && review.head !== undefined)
      .map((review) => review.head ?? "");
  }

  /** the branch a row's edits belong to: the PR the commit is from, or the
      review's own branch for a row read across the whole PR */
  branchOf(store: ReviewStore, commit: string | undefined): string | undefined {
    if (commit !== undefined && this.#edits !== undefined) {
      const found = this.#edits.commits.find((entry) => entry.sha === commit);
      const review = this.#reviews.find((candidate) => candidate.key === found?.review);
      if (review?.head !== undefined) {
        return review.head;
      }
    }
    return store.head;
  }

  /**
   * where the checkout is, when it is on a PR's review edits: detached at
   * them, or - before there are any - at one of the PR's own commits. Not
   * while git is part-way through anything, and never on a branch: a branch
   * checked out is edited the ordinary way, its changes left uncommitted
   */
  reviewEditsAt(): { branch: string; anchor: string; tip: boolean } | undefined {
    if (gitOut(this.repo, "symbolic-ref", "-q", "HEAD") !== undefined || this.#midOperation()) {
      return undefined;
    }
    const head = gitOut(this.repo, "rev-parse", "HEAD");
    if (head === undefined) {
      return undefined;
    }
    const tipOf = (branch: string): boolean => gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === head;
    const layers = this.layers();
    for (const branch of layers) {
      const held = heldOn(this.repo, branch);
      if (held?.commit === head) {
        return { branch, anchor: held.anchor, tip: gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === held.anchor };
      }
    }
    // a commit of the PR: the edit index knows which PR each commit is from
    const review = this.#reviews.find((candidate) => candidate.key === this.#edits?.commits.find((commit) => commit.sha === head)?.review);
    const branch = review?.head ?? layers.find(tipOf);
    if (branch === undefined || !layers.includes(branch)) {
      return undefined;
    }
    const held = heldOn(this.repo, branch);
    // review edits made after another commit of it are the PR's one place
    // for edits: this checkout isn't on them
    return held !== undefined && held.anchor !== head ? undefined : { branch, anchor: head, tip: tipOf(branch) };
  }

  #lastChange = "";

  /**
   * the checkout's changes, folded into the review edits it is on - from
   * the poll, once its files have stood still for a tick (so an edit being
   * written is taken whole), or at once (`now`) before anything that reads
   * or moves the review edits
   */
  foldCheckout(now = false): void {
    const editing = this.reviewEditsAt();
    if (editing === undefined) {
      this.#lastChange = "";
      return;
    }
    // checked out at the commit the PR's review edits follow, rather than at
    // them: onto them, carrying anything already changed
    const held = heldOn(this.repo, editing.branch);
    if (held !== undefined && gitOut(this.repo, "rev-parse", "HEAD") === held.anchor) {
      const joined = gitOut(this.repo, "checkout", "-q", "--detach", held.commit);
      console.log(
        joined === undefined ?
          `  couldn't put the checkout onto the review edits of ${editing.branch} - changes in it are in the way`
        : `  put the checkout onto the review edits of ${editing.branch}`,
      );
      if (joined === undefined) {
        return;
      }
    }
    const status = gitOut(this.repo, "status", "--porcelain", "--untracked-files=all") ?? "";
    if (status.trim() === "") {
      this.#lastChange = "";
      return;
    }
    const change = `${status}${status
      .split("\n")
      .map((line) => {
        const at = join(this.repo, line.slice(3).replace(/^.* -> /, ""));
        return existsSync(at) ? String(statSync(at).mtimeMs) : "-";
      })
      .join(" ")}`;
    if (!now && change !== this.#lastChange) {
      this.#lastChange = change;
      return;
    }
    this.#lastChange = "";
    try {
      const { folded } = foldIntoHold(this.repo, editing.branch, editing.anchor);
      if (folded.length > 0) {
        console.log(`  folded ${folded.join(", ")} into the review edits of ${editing.branch}`);
      }
    } catch (error) {
      console.log(`  couldn't fold the checkout into the review edits of ${editing.branch}: ${(error as Error).message}`);
    }
  }

  /** every PR's held edits, with what the page needs to show them */
  holds(): {
    branch: string;
    anchor: string;
    commit: string;
    short: string;
    subject: string;
    tip: boolean;
    files: { path: string; status: string; from?: string }[];
  }[] {
    return this.layers().flatMap((branch) => {
      const held = heldOn(this.repo, branch);
      if (held === undefined) {
        return [];
      }
      return [
        {
          branch,
          anchor: held.anchor,
          commit: held.commit,
          short: held.anchor.slice(0, 7),
          subject: subjectOf(this.repo, held.anchor),
          tip: gitOut(this.repo, "rev-parse", `refs/heads/${branch}`) === held.anchor,
          files: renamesBetween(this.repo, held.anchor, held.commit),
        },
      ];
    });
  }

  /** the held edits' files: what they were at the commit held against, and
      what they are held as */
  heldSides(branch: string, paths: string[]): Record<string, { before: string; after: string; sha: string; added: number; removed: number }> {
    const held = heldOn(this.repo, branch);
    const sides: ReturnType<ReviewPage["heldSides"]> = {};
    if (held === undefined) {
      return sides;
    }
    for (const path of paths) {
      this.resolveInRepo(path);
      const after = fileAt(this.repo, held.commit, path);
      const [added, removed] = countsBetween(this.repo, held.anchor, held.commit, path);
      sides[path] = { before: fileAt(this.repo, held.anchor, path), after, sha: sha256(after), added, removed };
    }
    return sides;
  }

  /**
   * a save from any PR's row, into that PR's held edits. `commit` is the
   * commit the row reads, or absent for a row read across the whole PR,
   * whose edits are held against the PR's last commit. The counts that come
   * back are against what the row diffs from: the commit's parent, the
   * review's base, or - on the held edits' own row - the commit they are
   * held against
   */
  saveHeld(
    store: ReviewStore,
    body: { commit?: string; row?: string; path: string; content: string; sha: string },
  ): { sha: string; added: number; removed: number; checkout: ReturnType<ReviewPage["checkoutNow"]> } {
    this.resolveInRepo(body.path);
    const branch = this.branchOf(store, body.commit);
    if (branch === undefined) {
      throw new EditRefused("this review isn't of a branch - there is no PR to hold edits for");
    }
    const anchor = body.commit ?? gitOut(this.repo, "rev-parse", `refs/heads/${branch}`);
    if (anchor === undefined) {
      throw new EditRefused(`${branch} is not a branch here`);
    }
    const saved =
      this.#checkoutTo(branch, anchor) ?
        this.#saveThroughCheckout(branch, anchor, body.path, body.content, body.sha)
      : saveToHold(this.repo, branch, anchor, body.path, body.content, body.sha);
    console.log(`  held ${body.path} on ${branch}${saved.held ? "" : " (back as it was - nothing held)"}`);
    const now = heldOn(this.repo, branch)?.commit ?? anchor;
    const from = body.row === "held" ? anchor : body.commit === undefined ? store.baseSha : (gitOut(this.repo, "rev-parse", `${anchor}^`) ?? anchor);
    const [added, removed] = countsBetween(this.repo, from, now, body.path);
    // the checkout may have moved onto the review edits for this: the page
    // takes that as its own doing, not a switch to reload for
    return { sha: saved.sha, added, removed, checkout: this.checkoutNow() };
  }

  /**
   * puts the checkout on the PR's review edits after `anchor`, so the
   * reader's edits land where an agent's do - in its files. Already there,
   * or moved there when it holds nothing of its own (no uncommitted changes,
   * git not part-way through anything); otherwise - the reader is in the
   * middle of something - false, and the edit is held without it
   */
  #checkoutTo(branch: string, anchor: string): boolean {
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    if (editing !== undefined) {
      return editing.branch === branch && editing.anchor === anchor;
    }
    const held = heldOn(this.repo, branch);
    if (this.#midOperation() || checkoutChanged(this.repo) || held !== undefined && held.anchor !== anchor) {
      return false;
    }
    gitOut(this.repo, "checkout", "-q", "--detach", held?.commit ?? anchor);
    console.log(`  checked out the review edits of ${branch}, after ${anchor.slice(0, 9)}`);
    return this.reviewEditsAt()?.branch === branch;
  }

  /** a save into the checkout's files, folded at once into the review edits
      it is on - refused, as a held save is, when the file isn't what the
      page was editing */
  #saveThroughCheckout(branch: string, anchor: string, path: string, content: string, expected: string): { sha: string; held: boolean } {
    const file = this.resolveInRepo(path);
    if (sha256(existsSync(file) ? readFileSync(file, "utf8") : "") !== expected) {
      throw new EditRefused(`${path} isn't what this page was editing - it changed since; reload to see it`);
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    foldIntoHold(this.repo, branch, anchor);
    return { sha: sha256(content), held: heldOn(this.repo, branch) !== undefined };
  }

  /** off the review edits, back onto the PR's branch - once they are
      committed, amended or discarded, there is nothing to be detached for */
  #leaveReviewEdits(branch: string, was: { branch: string } | undefined): void {
    if (was?.branch !== branch) {
      return;
    }
    const moved = gitOut(this.repo, "checkout", "-q", branch);
    console.log(moved === undefined ? `  couldn't check ${branch} out again - the checkout stays detached` : `  checked ${branch} out again`);
  }

  /** what moving branches has to bring along: every review's ticks against
      the commits that were remade, the authored groups naming them, and the
      page itself, rebuilt */
  #afterMove(replaced: Map<string, string>): void {
    this.#remapTicks(replaced);
    this.rebuildNow(replaced);
  }

  /** every review's ticks of a commit's rows moved onto what that commit was
      remade as - whether the diff a row shows is still the one ticked is the
      page's to judge, by what it changes */
  #remapTicks(replaced: Map<string, string>): void {
    const remapKey = (key: string): string => {
      const colon = key.indexOf(":");
      const commit = colon === -1 ? undefined : key.slice(0, colon);
      const now = commit === undefined ? undefined : replaced.get(commit);
      return now === undefined ? key : `${now}${key.slice(colon)}`;
    };
    for (const store of this.stores()) {
      const ticks = store.readTicks();
      const moved = ticks.map((entry) =>
        typeof entry === "string" ? remapKey(entry)
        : typeof entry === "object" && entry !== null && "key" in entry ? { ...entry, key: remapKey(String((entry as { key: unknown }).key)) }
        : entry,
      );
      if (JSON.stringify(moved) !== JSON.stringify(ticks)) {
        store.writeTicks(moved);
      }
    }
  }

  /**
   * each commit between an old base and head matched to what a rewrite made
   * of it - a rebase, an amend - by what it changes: the lines it takes out
   * and puts in, file by file, without the lines around them or where they
   * sit. A commit rebased onto an upstream edit near its own is still
   * itself. The rest are matched by subject, where one commit on each side
   * has it - a commit whose change git had to redo in the rebase is still
   * that commit, and its rows' ticks say which of its changes are new
   */
  #rewritten(oldBase: string, oldHead: string, newBase: string, newHead: string): Map<string, string> {
    const commitsOf = (base: string, head: string): string[] =>
      (gitOut(this.repo, "rev-list", "--reverse", `${base}..${head}`) ?? "").split("\n").filter((sha) => sha !== "");
    const changeOf = (sha: string): string =>
      sha256(
        (gitOut(this.repo, "show", "--format=", "-U0", "--no-color", "--no-ext-diff", sha) ?? "")
          .split("\n")
          .filter((line) => line.startsWith("diff --git") || line.startsWith("+") || line.startsWith("-"))
          .join("\n"),
      );
    const subjectOf = (sha: string): string => gitOut(this.repo, "log", "-1", "--format=%s", sha) ?? "";
    const was = commitsOf(oldBase, oldHead);
    const now = commitsOf(newBase, newHead).filter((sha) => !was.includes(sha));
    const replaced = new Map<string, string>();
    const left = was.filter((sha) => !now.includes(sha));
    const byChange = new Map<string, string[]>();
    for (const sha of now) {
      const change = changeOf(sha);
      byChange.set(change, [...(byChange.get(change) ?? []), sha]);
    }
    const unmatched: string[] = [];
    for (const sha of left) {
      const candidates = byChange.get(changeOf(sha)) ?? [];
      const match = candidates.shift();
      if (match === undefined) {
        unmatched.push(sha);
      } else {
        replaced.set(sha, match);
      }
    }
    const taken = new Set(replaced.values());
    const rest = now.filter((sha) => !taken.has(sha));
    for (const sha of unmatched) {
      const subject = subjectOf(sha);
      const same = rest.filter((other) => subjectOf(other) === subject);
      if (same.length === 1 && unmatched.filter((other) => subjectOf(other) === subject).length === 1 && same[0] !== undefined) {
        replaced.set(sha, same[0]);
      }
    }
    return replaced;
  }

  /** an authored groups json with every commit it names that was remade
      named as what it became */
  #remapAuthored(authored: unknown, replaced: Map<string, string>): unknown {
    const groups = authored as { commits?: { ref: string }[] } | null;
    if (groups?.commits === undefined) {
      return authored;
    }
    return {
      ...groups,
      commits: groups.commits.map((commit) => {
        const sha = gitOut(this.repo, "rev-parse", "--verify", "--quiet", `${commit.ref}^{commit}`);
        const now = sha === undefined ? undefined : replaced.get(sha);
        return now === undefined ? commit : { ...commit, ref: now };
      }),
    };
  }

  /** builds the page again, now, the way it was first built - so a reload
      shows the branches where they are */
  rebuildNow(replaced: Map<string, string> = new Map()): void {
    const recipe = this.#recipe;
    if (recipe === undefined) {
      console.log("  this page has no rebuild recipe - rebuild it by hand to see the moved branches");
      return;
    }
    const scripts = dirname(fileURLToPath(import.meta.url));
    if (recipe.kind === "stack") {
      this.#remapStackGroups(recipe, replaced);
      execFileSync(process.execPath, [join(scripts, "buildStack.ts"), ...recipe.args, "--out", this.html], {
        cwd: this.repo,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } else {
      const dir = join(dirname(this.html), this.stores()[0]?.id ?? "rebuild");
      const groups = join(dir, "rebuild-groups.json");
      const leftOut = join(dir, "rebuild-left-out.json");
      writeFileSync(groups, JSON.stringify(this.#remapAuthored(recipe.authored, replaced), null, 2), "utf8");
      writeFileSync(leftOut, JSON.stringify(recipe.leftOut), "utf8");
      execFileSync(
        process.execPath,
        [join(scripts, "build.ts"), ...recipe.args, "--groups", groups, "--left-out", leftOut, "--out", this.html],
        { cwd: this.repo, stdio: ["ignore", "ignore", "pipe"] },
      );
    }
    console.log("  rebuilt the review for the moved branches");
  }

  /** every layer's authored groups in the stack directory, with the commits
      they name that were remade named as what they became */
  #remapStackGroups(recipe: RebuildRecipe, replaced: Map<string, string>): void {
    if (replaced.size === 0) {
      return;
    }
    const dir = recipe.args[recipe.args.indexOf("--dir") + 1] ?? "";
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".groups.json"))) {
      const path = join(dir, name);
      const authored = JSON.parse(readFileSync(path, "utf8")) as unknown;
      const remapped = this.#remapAuthored(authored, replaced);
      if (remapped !== authored) {
        writeFileSync(path, `${JSON.stringify(remapped, null, 2)}\n`, "utf8");
      }
    }
  }

  /** a stack page's own rebuild is under way, or failed for these heads -
      not tried again until one of them moves again */
  #stackRebuilding = false;
  #stackFailedFor = "";
  /** how far the stack's rebuild has got, as buildStack.ts reports it */
  #stackProgress: RebuildProgress | undefined;

  /** a rebuild under way, for an open page to show: the stack's, PR by PR,
      or the one review's */
  rebuildProgress(store: ReviewStore): RebuildProgress | null {
    if (this.#stackProgress !== undefined) {
      return this.#stackProgress;
    }
    if (!store.rebuilding) {
      return null;
    }
    return { startedAt: store.rebuildStartedAt, because: store.movedBecause, moved: store.head === undefined ? [] : [store.head], layers: {}, page: false };
  }

  /**
   * a stack page: a layer read from its branch here whose branch moved since
   * the page was built - a commit, an amend, a rebase, made anywhere - builds
   * the whole page again, in the background, the way it was first built. So
   * the stack is always read as it is here, with no push needed to see a
   * commit. Each moved layer's commits are matched to what they became first,
   * so ticks, and any order authored commit by commit, follow them. Every
   * review says it is rebuilding meanwhile, and an open page takes the new
   * build in on its next poll
   */
  maybeRebuildStack(): void {
    const recipe = this.#recipe;
    if (recipe?.kind !== "stack" || this.#stackRebuilding || this.#midOperation()) {
      return;
    }
    this.#refreshShell();
    const heads = new Map(
      (gitOut(this.repo, "for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads") ?? "")
        .split("\n")
        .map((line) => line.split(" ") as [string, string]),
    );
    const moved = this.#reviews.flatMap((review) => {
      if (review.aggregate === true || review.local !== true || review.head === undefined || review.headSha === undefined) {
        return [];
      }
      const now = heads.get(review.head);
      return now === undefined || now === review.headSha ? [] : [{ review, now }];
    });
    const signature = moved.map(({ now }) => now).join(" ");
    if (moved.length === 0 || signature === this.#stackFailedFor) {
      return;
    }
    const replaced = new Map<string, string>();
    for (const { review, now } of moved) {
      const oldHead = review.headSha ?? now;
      const oldBase = review.baseSha ?? oldHead;
      const newBase = review.baseRef === undefined ? oldBase : forkBaseOf(this.repo, review.baseRef, now);
      for (const [was, is] of this.#rewritten(oldBase, oldHead, newBase, now)) {
        replaced.set(was, is);
      }
    }
    this.#remapTicks(replaced);
    this.#remapStackGroups(recipe, replaced);
    const [first] = moved;
    const because = first === undefined ? "" : (gitOut(this.repo, "reflog", "-1", "--format=%gs", `refs/heads/${first.review.head ?? ""}`) ?? "");
    const stores = this.stores();
    for (const store of stores) {
      store.rebuilding = true;
      store.movedBecause = because;
    }
    this.#stackRebuilding = true;
    const progress: RebuildProgress = {
      startedAt: Date.now(),
      because,
      moved: moved.flatMap(({ review }) => (review.head === undefined ? [] : [review.head])),
      layers: Object.fromEntries(this.#reviews.flatMap((review) => (review.block === undefined ? [] : [[review.key, "waiting"] as const]))),
      page: false,
    };
    this.#stackProgress = progress;
    console.log(
      `  ${moved.map(({ review }) => review.head).join(", ")} moved${because === "" ? "" : ` (${because})`} - rebuilding the stack`,
    );
    const child = spawn(
      process.execPath,
      [join(dirname(fileURLToPath(import.meta.url)), "buildStack.ts"), ...recipe.args, "--out", this.html],
      { cwd: this.repo, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GR_BUILD_PROGRESS: "1" } },
    );
    // each PR as the build begins and finishes it, for the page to show
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => {
      said += chunk.toString("utf8");
      const lines = said.split("\n");
      said = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("GR_PROGRESS ")) {
          continue;
        }
        try {
          const step = JSON.parse(line.slice("GR_PROGRESS ".length)) as { key?: string; state: string };
          if (step.state === "page") {
            progress.page = true;
          } else if (step.key !== undefined && (step.state === "reading" || step.state === "read" || step.state === "kept")) {
            progress.layers[step.key] = step.state;
          }
        } catch {
          // a line that isn't progress after all
        }
      }
    });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => {
      errors += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      this.#stackRebuilding = false;
      this.#stackProgress = undefined;
      const kept = Object.values(progress.layers).filter((state) => state === "kept").length;
      const lines = errors.trim().split("\n");
      const failure =
        code === 0 ? "" : (
          (lines.find((line) => /^\s*(\w*Error|error|fatal):/.test(line))?.trim() ?? lines.at(-1) ?? "buildStack.ts failed")
        );
      this.#stackFailedFor = code === 0 ? "" : signature;
      for (const store of stores) {
        store.rebuilding = false;
        store.failure = failure;
      }
      console.log(
        code === 0 ?
          `  rebuilt the stack in ${((Date.now() - progress.startedAt) / 1_000).toFixed(1)}s (${kept} of ${Object.keys(progress.layers).length} reviews unchanged, kept)`
        : `  rebuilding the stack failed:\n${lines.slice(-5).join("\n")}`,
      );
    });
  }

  /** where a conflict is written for restack.ts to pick up */
  conflictFile(): string {
    return join(dirname(this.html), "restack-conflict.json");
  }

  /**
   * a replay that conflicted: nothing moved. It is written down for
   * restack.ts, and put to the agent as a note on the first file that
   * conflicted, in the review of the PR it happened in - the agent watching
   * the notes offers to resolve it
   */
  #conflicted(conflict: Conflict, doing: string): string {
    writeFileSync(this.conflictFile(), JSON.stringify({ ...conflict, doing }, null, 2), "utf8");
    const said =
      `${doing} stopped on a conflict, and nothing moved: replaying ${conflict.commit.slice(0, 9)} ` +
      `"${conflict.subject}" (on ${conflict.branch}) onto ${conflict.onto.slice(0, 9)} conflicts in ` +
      `${conflict.files.join(", ")}. Could you resolve it? ` +
      `\`node ${join(dirname(fileURLToPath(import.meta.url)), "restack.ts")} resolve --html ${this.html} --repo ${this.repo}\` ` +
      "sets it up in a scratch worktree with the conflict marked; `restack.ts resolved` records the fix, " +
      `and then ${doing === "restacking" ? "Rebase upstack" : "committing the held edits"} can be pressed again.`;
    const review = this.#reviews.find((candidate) => candidate.head === conflict.branch && candidate.reviewId !== undefined);
    const store = this.stores().find((candidate) => candidate.id === review?.reviewId) ?? this.stores()[0];
    const [file = ""] = conflict.files;
    if (store !== undefined) {
      const notes = store.readNotes();
      notes[file] = [...(notes[file] ?? []), { line: 0, messages: [{ from: "reviewer", text: said }] }];
      store.writeNotes(notes);
    }
    console.log(`  ${said}`);
    return said;
  }

  /** the PR's held edits, made a commit - a new one, or amended into the one
      they were made against - and the branch moved, its later commits
      replayed on top. The PRs above are left for a restack */
  commitHeld(branch: string, how: { mode: "new"; message: string } | { mode: "amend" }): { conflict?: string } {
    if (this.#midOperation()) {
      throw new EditRefused("git is part-way through a rebase or merge here - finish or abort it first");
    }
    this.#ofThisStack(branch);
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    const plan = planCommitHold(this.repo, branch, how);
    if (plan.refused !== undefined) {
      throw new EditRefused(plan.refused);
    }
    if (plan.conflict !== undefined) {
      return { conflict: this.#conflicted(plan.conflict, "committing the held edits") };
    }
    const layers = this.layers();
    const above = layers.indexOf(branch) < layers.length - 1;
    applyPlan(this.repo, plan, commitHoldRefs(this.repo, branch, plan, above));
    console.log(`  ${how.mode === "new" ? "committed" : "amended"} the held edits on ${branch}`);
    this.#leaveReviewEdits(branch, editing);
    this.#afterMove(plan.replaced);
    return {};
  }

  discardHeld(branch: string): void {
    this.#ofThisStack(branch);
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    if (editing?.branch === branch && checkoutChanged(this.repo)) {
      throw new EditRefused("the checkout has changes not folded in yet - try again in a moment");
    }
    discardHold(this.repo, branch);
    if (editing?.branch === branch) {
      // the files back to the commit they were made after
      gitOut(this.repo, "checkout", "-q", "--detach", editing.anchor);
    }
    this.#leaveReviewEdits(branch, editing);
    console.log(`  discarded the held edits on ${branch} (backed up under refs/guided-review/backup/hold)`);
  }

  /** the PRs left on an older head of the one below, replayed onto it now */
  restack(): { conflict?: string; moved: string[] } {
    if (this.#midOperation()) {
      throw new EditRefused("git is part-way through a rebase or merge here - finish or abort it first");
    }
    const layers = this.layers();
    const plan = planRestack(this.repo, layers);
    if (plan.refused !== undefined) {
      throw new EditRefused(plan.refused);
    }
    if (plan.conflict !== undefined) {
      return { conflict: this.#conflicted(plan.conflict, "restacking"), moved: [] };
    }
    applyPlan(this.repo, plan, restackRefs(this.repo, layers, plan));
    console.log(`  restacked ${plan.moves.map((move) => move.branch).join(", ") || "nothing - already in step"}`);
    this.#afterMove(plan.replaced);
    return { moved: plan.moves.map((move) => move.branch) };
  }

  /** a branch the page asks about by name must be one of its own PRs -
      nothing else is ever committed to, discarded or moved */
  #ofThisStack(branch: string): void {
    if (!this.layers().includes(branch)) {
      throw new EditRefused(`${branch} is not a PR of this page`);
    }
  }

  stale(): string[] {
    return staleAbove(this.repo, this.layers());
  }

  #pageText = { mtimeMs: -1, text: "" };

  /** the page as it is on disk now, read once per build of it */
  #html(): string {
    const { mtimeMs } = statSync(this.html);
    if (mtimeMs !== this.#pageText.mtimeMs) {
      this.#pageText = { mtimeMs, text: readFileSync(this.html, "utf8") };
    }
    return this.#pageText.text;
  }

  /**
   * the review's ticked rows whose diff isn't the one ticked, for a pill
   * showing it out of view: from the build as it is now, and the disk where
   * the checkout is this review - the same id the page gives a diff
   * (changeIdOf). A tick that doesn't say what it was of, or of a row the
   * build has no sides for, is taken as it is
   */
  changedSinceTicked(store: ReviewStore): string[] {
    this.#refreshShell();
    const review = this.#reviews.find((each) => each.reviewId === store.id);
    if (review?.block === undefined) {
      return [];
    }
    const built = ReviewPage.payloadOf(this.#html(), review.block) as
      | (PayloadSlice & { sides?: Record<string, { before: string; after: string }> })
      | undefined;
    if (built?.sides === undefined) {
      return [];
    }
    const whole = new Set(built.groups.filter((group) => group.commit === undefined).flatMap((group) => group.items.map((item) => item.path)));
    const onDisk = store.id === this.editableReviewId();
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
    return store.readTicks().flatMap((entry) => {
      const { key, sha } = (typeof entry === "object" && entry !== null ? entry : {}) as { key?: unknown; sha?: unknown };
      const side = typeof key === "string" ? built.sides?.[key] : undefined;
      if (typeof key !== "string" || typeof sha !== "string" || !sha.startsWith("d1:") || side === undefined) {
        return [];
      }
      return changeIdOf(side.before, afterOf(key, side)) === sha ? [] : [key];
    });
  }

  page(): string {
    const { reviewId, reason } = this.editable();
    const checkedOut = this.checkedOutBranch();
    const bootstrap = `<script>window.__reviewServer = ${JSON.stringify({
      token: this.token,
      editableReviewId: reviewId,
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
      ...(checkedOut === undefined ? {} : { checkedOut }),
    })};</script>`;
    const text = readFileSync(this.html, "utf8");
    if (!text.includes(marker)) {
      throw new Error(`${this.html} has no ${marker} - rebuild it with the current build.ts`);
    }
    return text.replace(marker, bootstrap);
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

  /** always against the review's own base commit, never the working
      checkout's index - a file already committed on this branch (eg one this
      review itself adds) is a normal, whole-file addition measured from
      there. A path never committed at all - a fresh worktree-mode addition -
      is invisible to `git diff <ref>` regardless of the ref, so that one
      case alone still falls back to diffing it against nothing */
  lineCounts(path: string, reviewBaseSha: string): { added: number; removed: number } {
    const run = (...args: string[]): string => {
      try {
        return execFileSync("git", args, {
          cwd: this.repo,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch (error) {
        const failure = error as { stdout?: string };
        return failure.stdout ?? "";
      }
    };

    const tracked = run("ls-files", "--error-unmatch", "--", path).trim() !== "";
    const numstat =
      tracked ?
        run("diff", "--numstat", reviewBaseSha, "--", path)
      : run("diff", "--numstat", "--no-index", "--", "/dev/null", path);

    const [added, removed] = numstat.split(/\s+/);
    return added !== undefined && /^\d+$/.test(added) && removed !== undefined ?
        { added: Number(added), removed: Number(removed) }
      : { added: 0, removed: 0 };
  }

  save(
    path: string,
    content: string,
    baseSha: string,
    reviewBaseSha: string,
  ): { sha: string; added: number; removed: number } {
    const target = this.resolveInRepo(path);
    if (sha256(ReviewStore.read(target)) !== baseSha) {
      throw Object.assign(
        new Error(`${path} changed on disk since this review was built`),
        { conflict: true },
      );
    }
    writeFileSync(target, content, "utf8");
    return { sha: sha256(content), ...this.lineCounts(path, reviewBaseSha) };
  }

  /** what the page needs to notice that a file changed under it: just the
      sha, hashed straight from disk with no git subprocess - the poll asks
      about every tracked path every tick, so this has to stay cheap
      regardless of how large the review is. Line counts are only ever
      wanted for a path whose sha has actually moved, which goes through
      fileContent() instead - never for the bulk poll */
  fileState(paths: string[]): Record<string, string> {
    const state: Record<string, string> = {};
    for (const path of paths) {
      try {
        state[path] = sha256(ReviewStore.read(this.resolveInRepo(path)));
      } catch {
        // outside the repo: not this review's file to report on
      }
    }
    return state;
  }

  fileContent(
    path: string,
    reviewBaseSha: string,
  ): { after: string; sha: string; added: number; removed: number } {
    const content = ReviewStore.read(this.resolveInRepo(path));
    return { after: content, sha: sha256(content), ...this.lineCounts(path, reviewBaseSha) };
  }
}

const readBody = async (request: IncomingMessage): Promise<string> => {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
  }
  return body;
};

const respondJson = (response: ServerResponse, status: number, payload: unknown): void => {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
  });
  response.end(body);
};

const handleGet = (
  reviewPage: ReviewPage,
  path: string,
  store: ReviewStore | undefined,
  response: ServerResponse,
  query: URLSearchParams,
): void => {
  if (path === "/favicon.ico") {
    // the browser asks unprompted; a 404 would put an error in the console of
    // every review for something the page never wanted
    response.writeHead(204).end();
    return;
  }
  if (path.startsWith("/vs/")) {
    serveMonaco(path, response);
    return;
  }
  if (path.startsWith("/mermaid/")) {
    serveMermaid(path, response);
    return;
  }
  if (path === "/" || path === "/index.html") {
    const body = Buffer.from(reviewPage.page(), "utf8");
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
    });
    response.end(body);
    return;
  }
  if (path === "/notes") {
    if (store === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    respondJson(response, 200, store.readNotes());
    return;
  }
  if (path === "/github") {
    if (store === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    respondJson(response, 200, store.readGithub() ?? null);
    return;
  }
  if (path === "/actions") {
    if (store === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    respondJson(response, 200, actionOutputs.get(store.id) ?? null);
    return;
  }
  if (path === "/payload") {
    const built = store === undefined ? undefined : reviewPage.built(store);
    if (built === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    // the blocks go back as the page carries them, escaped json text
    respondJson(response, 200, built);
    return;
  }
  if (path === "/ticks") {
    if (store === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    // fresh: nothing has ever been ticked here - the page may start the
    // review with its mechanical files ticked, when the reader agreed to that
    respondJson(response, 200, {
      ticked: store.readTicks(),
      fresh: !existsSync(store.ticksFile),
      // asked by the stack bar, for a PR not in view: the files it covers
      // now, so its pill counts the rows its page would show - the reading
      // order's still in the change, and any the change gained since
      ...(query.get("scope") === "1" ?
        {
          scope: reviewPage.scopeNow(store, store.id === reviewPage.editableReviewId()) ?? null,
          // and which of its ticked rows changed since - half ticked
          changed: reviewPage.changedSinceTicked(store),
        }
      : {}),
    });
    return;
  }
  respondJson(response, 404, { error: "not found" });
};

const handlePost = (
  reviewPage: ReviewPage,
  path: string,
  store: ReviewStore | undefined,
  body: Record<string, unknown>,
  response: ServerResponse,
): void => {
  // which branch the checkout is on is the page's, not any one review's
  if (path === "/switch") {
    try {
      reviewPage.switchTo(String(body.branch ?? ""));
      console.log(`  checked out ${String(body.branch)}`);
      // the page takes the switch in where the reader is, from this
      respondJson(response, 200, { checkedOut: reviewPage.checkedOutBranch() ?? null, checkout: reviewPage.checkoutNow() });
    } catch (error) {
      respondJson(response, 409, { error: (error as Error).message });
    }
    return;
  }
  if (store === undefined) {
    respondJson(response, 404, { error: "unknown review" });
    return;
  }
  // writing to the working tree is only for the review whose branch is
  // actually checked out there
  const editable = store.id === reviewPage.editableReviewId();

  if (path === "/save") {
    if (!editable) {
      respondJson(response, 403, {
        error: "this review's branch is not the served checkout - nothing to save into",
      });
      return;
    }
    try {
      const result = reviewPage.save(
        body.path as string,
        body.content as string,
        body.sha as string,
        store.baseSha,
      );
      console.log(`  saved ${body.path as string}`);
      respondJson(response, 200, result);
    } catch (error) {
      const failed = error as Error & { conflict?: boolean };
      respondJson(response, failed.conflict === true ? 409 : 400, { error: failed.message });
    }
    return;
  }
  // editing any PR: saves into its held edits, and what becomes of them
  const refusedOr = (work: () => unknown): void => {
    try {
      respondJson(response, 200, work() ?? { ok: true });
    } catch (error) {
      const failed = error as Error & { refused?: boolean };
      respondJson(response, failed.refused === true ? 409 : 500, { error: failed.message });
    }
  };
  if (path === "/held/save") {
    refusedOr(() =>
      reviewPage.saveHeld(store, body as { commit?: string; row?: string; path: string; content: string; sha: string }),
    );
    return;
  }
  if (path === "/held/sides") {
    refusedOr(() => reviewPage.heldSides(String(body.branch ?? ""), (body.paths as string[]) ?? []));
    return;
  }
  if (path === "/held/commit") {
    refusedOr(() =>
      reviewPage.commitHeld(
        String(body.branch ?? ""),
        body.mode === "amend" ? { mode: "amend" } : { mode: "new", message: String(body.message ?? "") },
      ),
    );
    return;
  }
  if (path === "/held/discard") {
    refusedOr(() => reviewPage.discardHeld(String(body.branch ?? "")));
    return;
  }
  if (path === "/restack") {
    refusedOr(() => reviewPage.restack());
    return;
  }
  if (path === "/notes") {
    store.writeNotes(body as Notes);
    respondJson(response, 200, { ok: true });
    return;
  }
  if (path === "/ticks") {
    store.writeTicks((body.ticked as unknown[]) ?? []);
    respondJson(response, 200, { ok: true });
    return;
  }
  if (path === "/ticked/save") {
    const id = String(body.id ?? "");
    if (id === "" || typeof body.before !== "string" || typeof body.after !== "string") {
      respondJson(response, 400, { error: "a tick's id and both its sides" });
      return;
    }
    store.writeTicked(id, { before: body.before, after: body.after });
    respondJson(response, 200, { ok: true });
    return;
  }
  if (path === "/ticked/read") {
    const sides = store.readTicked(String(body.id ?? ""));
    respondJson(response, sides === undefined ? 404 : 200, sides ?? { error: "not kept" });
    return;
  }
  if (path === "/handoff") {
    respondJson(response, 200, { count: store.handOff(body as Notes) });
    return;
  }
  if (path === "/state") {
    // the page's poll: threads, and whether the files it has open have moved
    // under it (an agent acting on a note) - the latter only for the review
    // the checkout can actually change. And whether the branch has moved
    // since the page was built, which starts a rebuild
    reviewPage.maybeRebuild(store);
    reviewPage.maybeRebuildStack();
    respondJson(response, 200, {
      notes: store.readNotes(),
      ticked: store.readTicks(),
      github: store.readGithub() ?? null,
      // what the PR's CI said, where the repo's config asks for any
      actions: actionOutputs.get(store.id) ?? null,
      files: editable ? reviewPage.fileState((body.paths as string[]) ?? []) : {},
      // what the page now being served was built at - a page built at
      // something else takes the new build in
      // a rebuild under way, PR by PR
      rebuild: reviewPage.rebuildProgress(store),
      build: {
        baseSha: store.baseSha,
        headSha: store.headSha ?? null,
        rebuilding: store.rebuilding,
        movedBecause: store.movedBecause,
        failure: store.failure,
      },
      // the files the scope covers now - the page adds any that came into
      // it since the review was written
      scope: reviewPage.scopeNow(store, editable) ?? null,
      // the commit bar's stops: the branch's commits, staged, working
      stops: reviewPage.stops(store, editable) ?? null,
      // every PR's held edits, and the PRs a commit or amend left behind
      holds: reviewPage.holds(),
      // which branch is checked out, and so which review edits it
      checkout: reviewPage.checkoutNow(),
      // which PRs' branches have commits not pushed yet, and how each
      // stands against its remote's copy
      unpushed: reviewPage.unpushed(),
      pushes: reviewPage.pushes(),
      // the reviews the page carries now - a PR joining the stack adds one
      stack: reviewPage.stackNow(),
      stale: reviewPage.stale(),
    });
    return;
  }
  /* the reader asking for the CI outputs again now, not at the next round */
  if (path === "/actions-refresh") {
    void readActionOutputs([store]).then(() => respondJson(response, 200, actionOutputs.get(store.id) ?? null));
    return;
  }
  /* answering a PR comment from the page: the reply is posted to the forge as
     whoever `gh` is signed in as, so it only ever happens on a deliberate
     click - and the fresh state goes straight back, so the thread shows the
     reply without waiting for prComments.ts to come round again */
  if (path === "/github-reply") {
    const pr = Number(body.pr);
    const text = String(body.body ?? "");
    if (!Number.isInteger(pr) || text.trim() === "") {
      respondJson(response, 400, { error: "a reply needs a pr and something to say" });
      return;
    }
    try {
      if (body.replyTo === undefined) {
        commentOnPr(reviewPage.repo, pr, text);
        console.log(`  commented on #${pr}`);
      } else {
        replyToThread(reviewPage.repo, pr, Number(body.replyTo), text);
        console.log(`  replied on #${pr} thread ${String(body.replyTo)}`);
      }
      const fresh = fetchPrComments(reviewPage.repo, pr);
      writeFileSync(store.githubFile, `${JSON.stringify(fresh, null, 2)}\n`, "utf8");
      respondJson(response, 200, fresh);
    } catch (error) {
      respondJson(response, 502, { error: (error as Error).message.split("\n")[0] });
    }
    return;
  }
  if (path === "/stop-sides") {
    try {
      respondJson(
        response,
        200,
        reviewPage.stopSides(String(body.stop ?? ""), (body.files as { path: string; from?: string }[]) ?? []),
      );
    } catch (error) {
      respondJson(response, 400, { error: (error as Error).message });
    }
    return;
  }
  if (path === "/sides") {
    // a file the build left out for its length, asked for anyway: its sides
    // as the row would have had them - the review's range (the disk, when
    // the checkout is this review), or one commit or stop of it
    const file = String(body.path ?? "");
    const from = typeof body.from === "string" ? body.from : undefined;
    const commit = typeof body.commit === "string" ? body.commit : undefined;
    try {
      reviewPage.resolveInRepo(file);
      if (commit !== undefined && ![stagedRef, workingRef, uncommittedRef].includes(commit) && !/^[0-9a-f]{7,64}$/.test(commit)) {
        throw new Error(`${commit} is not a commit of this review`);
      }
      respondJson(
        response,
        200,
        commit === undefined ?
          reviewPage.before(store, file, from, editable)
        : reviewPage.stopSides(commit, [{ path: file, ...(from === undefined ? {} : { from }) }])[file],
      );
    } catch (error) {
      respondJson(response, 400, { error: (error as Error).message });
    }
    return;
  }
  if (path === "/before") {
    const files = (body.files as { path: string; from?: string }[] | undefined) ?? [];
    const result: Record<string, ReturnType<ReviewPage["before"]>> = {};
    for (const file of files) {
      try {
        reviewPage.resolveInRepo(file.path);
        result[file.path] = reviewPage.before(store, file.path, file.from, editable);
      } catch {
        // outside the repo: not this review's file to read
      }
    }
    respondJson(response, 200, { base: store.baseSha, files: result });
    return;
  }
  if (path === "/file") {
    if (!editable) {
      respondJson(response, 403, {
        error: "this review's branch is not the served checkout",
      });
      return;
    }
    respondJson(response, 200, reviewPage.fileContent(body.path as string, store.baseSha));
    return;
  }
  respondJson(response, 404, { error: "not found" });
};

const options = parseOptions();
const reviewPage = new ReviewPage(options.html, options.repo);

/* what each PR's CI said, as .guidedReview/config.json in the checkout asks
   (actionOutputs.ts) - by review store id. Read every --actions-every
   seconds, for every carried PR with a head branch; a repo with no config
   costs one existsSync a round */
const actionReader = new ActionOutputReader(reviewPage.repo);
const actionOutputs = new Map<string, ActionOutputs>();
let actionRound: Promise<void> | undefined;

const readActionOutputs = async (stores: ReviewStore[]): Promise<void> => {
  for (const store of stores) {
    if (store.head === undefined) {
      continue;
    }
    try {
      const headSha = gitOut(reviewPage.repo, "rev-parse", "--verify", "-q", `${store.head}^{commit}`);
      // the checked-out PR's config is the working tree's, edits and all;
      // any other's is its own branch's, wherever the checkout is
      const read = await actionReader.read(store.head, headSha, store.id === reviewPage.editableReviewId());
      if (read === undefined) {
        actionOutputs.delete(store.id);
      } else {
        actionOutputs.set(store.id, read);
      }
    } catch (error) {
      console.error(`  CI outputs for ${store.label}: ${(error as Error).message.split("\n")[0]}`);
    }
  }
};

const actionsRound = (): void => {
  // one round at a time: a slow GitHub mustn't pile them up
  actionRound ??= readActionOutputs(reviewPage.stores()).finally(() => {
    actionRound = undefined;
  });
};

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const path = url.pathname;
  const store = reviewPage.store(url.searchParams.get("review"));

  // /state is polled every couple of seconds, and monaco is dozens of asset
  // requests; logging them buries everything else
  if (!["/notes", "/ticks", "/state", "/favicon.ico"].includes(path) && !path.startsWith("/vs/") && !path.startsWith("/mermaid/")) {
    console.log(`  ${request.method ?? "?"} ${path}`);
  }

  if (request.method === "GET") {
    handleGet(reviewPage, path, store, response, url.searchParams);
    return;
  }
  if (request.method !== "POST") {
    respondJson(response, 405, { error: "method not allowed" });
    return;
  }

  // the body has to come off the socket before anything else can be answered -
  // refusing a request without draining it leaves the next one on this
  // keep-alive connection to be parsed starting halfway through this one's json
  readBody(request).then((raw) => {
    if (request.headers["x-review-token"] !== reviewPage.token) {
      // a page left open across a restart of this server holds a token that no
      // longer exists; it needs to reload, not retry
      respondJson(response, 403, { error: "stale token - reload the page" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
    } catch (malformed) {
      respondJson(response, 400, { error: `unreadable body: ${(malformed as Error).message}` });
      return;
    }
    handlePost(reviewPage, path, store, body, response);
  });
});

// edits made in the checkout while it is on a PR's review edits are folded
// into them as they settle
setInterval(() => reviewPage.foldCheckout(), 1_000).unref();

actionsRound();
setInterval(actionsRound, options.actionsEvery * 1_000).unref();

// the stack is followed as PRs join it or leave
const followEvery = reviewPage.followEveryMs();
if (followEvery !== undefined) {
  setInterval(() => void reviewPage.followStack(), followEvery).unref();
}

server.listen(options.port, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  const url = `http://127.0.0.1:${port}/`;

  console.log(`guided review on ${url}`);
  console.log(`  editing ${reviewPage.repo}`);
  const editableId = reviewPage.editableReviewId();
  for (const store of reviewPage.stores()) {
    const marker2 = store.id === editableId ? " (editable - matches the checkout)" : "";
    console.log(`  ${store.label === "" ? "review" : store.label}  ${store.notesMarkdown}${marker2}`);
  }
  console.log("  notes appear below as they are written; 'Send notes to agent' prints them all");
  console.log("  ctrl-c to stop");

  if (options.open) {
    const opener =
      process.platform === "darwin" ? "open"
      : process.platform === "win32" ? "start"
      : "xdg-open";
    execFileSync(opener, [url]);
  }
});
