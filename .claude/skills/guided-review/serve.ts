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

import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { type ActionResult, LiveHub } from "./liveHub.ts";
import { acceptSocket } from "./liveSocket.ts";
import { watchGit } from "./gitWatch.ts";
import { type FollowedReview, LiveReviews } from "./liveReviews.ts";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

/* the notes file is hand-editable and written while it is being read, so what
   comes off disk is described as what it may actually be rather than as what
   the page writes */

type NoteMessage = { from?: string; text?: string; asking?: boolean; /** the named agent that wrote it */ agent?: string };

type Note = {
  line?: number;
  /** the single-text shape a note started as */
  text?: string;
  messages?: NoteMessage[];
  /** how many messages an agent has confirmed seeing - see ackNote.ts */
  ackedThrough?: number;
  /** how many messages it had when the reviewer closed it - see src/notes.ts */
  closedThrough?: number;
  /** the named agent the reviewer sent the thread to - else the one that
      claimed it, which is kept beside the notes (agents.ts) */
  to?: string;
};

type Notes = Record<string, Note[]>;

/** the slice of a review's payload this server reads */
type PayloadSlice = {
  groups: { commit?: string; live?: boolean; items: { path: string }[] }[];
  leftOut?: string[];
  images?: Record<string, { block: string }>;
};

import { forkBaseOf } from "./forkPoint.ts";
import { nameOfCommit } from "./reviewAssembly.ts";
import { gitOut, type HeldNow, RepoReader, sha256, type ShellReview } from "./repoRead.ts";
import { leavesUnder } from "./readTree.ts";
import { type RepoSnapshot, RepoSnapshots } from "./repoSnapshots.ts";
import { ActionOutputReader } from "./actionOutputs.ts";
import { requireInstalled } from "./installed.ts";
import { claimsDir, claimsOf, dropClaim, listenersOf, listeningDir, unnamedAgent, validAgentName } from "./agents.ts";
import { commentOnPr, fetchPrComments, fetchPrCommentsLater, prForBranchLater, replyToThread, repoSlugLater } from "./github.ts";
import { PrStreams, type PrHappening } from "./prEvents.ts";
import { type ActionOutputs } from "./src/actionTypes.ts";
import { type GithubReview } from "./src/githubTypes.ts";
import {
  applyPlan,
  changedBetween,
  commitHoldRefs,
  type Conflict,
  countsBetween,
  discardHold,
  EditRefused,
  fileAt,
  holdAt,
  holdsOn,
  carryStranded,
  carryRefs,
  planCommitHold,
  planRestack,
  restackRefs,
  checkoutChanged,
  foldIntoHold,
  mergeTexts,
  saveToHold,
  type Clash,
} from "./stackEdit.ts";
import { type EditIndex, heldKey, noAgent, type PushState, type RebuildRecipe, type ReviewPayload, type ShellReview as PageShellReview, type ReviewStop, stackSignature, stagedRef, uncommittedRef, workingRef } from "./src/ReviewPayload.ts";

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

/** the threads agents are to hear of: all but those the reviewer sent to no
    agent, their own */
const forAgents = (notes: Notes): Notes =>
  Object.fromEntries(
    Object.entries(notes)
      .map(([path, forPath]) => [path, forPath.filter((note) => note.to !== noAgent)] as const)
      .filter(([, forPath]) => forPath.length > 0),
  );

/** the notes as an agent reads them (notes.md, a hand-off): a thread sent to
    no agent isn't there */
const asMarkdown = (all: Notes): string => {
  const notes = forAgents(all);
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
    const replies = rest.map((message) => `  - ${message.agent ?? message.from ?? "?"}: ${message.text ?? ""}`);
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
  /** the review's key in the page: a PR's number, for a stack's PR */
  key = "";
  /** how this review is named in the server's own output */
  label: string;
  /** the commit this review's diff is measured from - live line counts diff
      against this, never the working checkout's index, so they always read
      against the same base the review itself does. Moves when `baseRef`
      does: the server follows it (liveReviews.ts), and this with it */
  baseSha: string;
  /** the head commit the review is read at now - see ShellReview.headSha */
  headSha: string | undefined;
  /** what the before side follows (ShellReview.baseRef), and the head it is
      measured against - absent where the before side is history */
  baseRef: string | undefined;
  head: string | undefined;
  /** read commit by commit - the worker's to say, from the build (StoreLike) */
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
    this.#seen = flatten(forAgents(this.readNotes()));
  }

  /** says, once each, what has come into scope since the reading order was
      written and what in it no longer differs (repoRead.ts scopeNews) - for
      the agent watching this output to place in the groups json */
  announceScope(said: string[]): void {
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
    ReviewStore.written(this, "ticks");
  }

  /** told of every write of a store's ticks, notes or PR comments: the
      socket sends them (see "each review's own state" below) */
  static written: (store: ReviewStore, part: "ticks" | "notes" | "github") => void = () => {};

  /** told of the reader's own save of a row - by its tick keys, and its
      after side before and after it: a row they had read as it was stays
      read */
  static ownSave: (store: ReviewStore, keys: string[], was: string, now: string) => void = () => {};

  /** a json file as it is: `none` where there is no file, undefined where
      it is being written - empty, or cut off - so a read mid-write is never
      taken for the file having nothing in it */
  static readJson<None>(path: string, none: None): unknown {
    if (!existsSync(path)) {
      return none;
    }
    const raw = ReviewStore.read(path);
    if (raw.trim() === "") {
      return undefined;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }

  /** the ticks as the file has them - undefined while it is being written */
  ticksNow(): unknown[] | undefined {
    const read = ReviewStore.readJson(this.ticksFile, []);
    return Array.isArray(read) ? read : undefined;
  }

  /** the notes as the file has them - undefined while it is being written */
  notesNow(): Notes | undefined {
    const read = ReviewStore.readJson(this.notesFile, {});
    return read === null || typeof read !== "object" || Array.isArray(read) ?
        undefined
      : Object.fromEntries(Object.entries(read as Notes).map(([path, forPath]) => [path, Array.isArray(forPath) ? forPath.map(normalise) : []]));
  }

  /** the PR's comments, as read off the forge now - kept for the socket */
  writeGithub(github: GithubReview): void {
    writeFileSync(this.githubFile, `${JSON.stringify(github, null, 2)}\n`, "utf8");
    ReviewStore.written(this, "github");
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
    // read once per write of it: the page asks every poll, and it is big
    const stamp = existsSync(this.githubFile) ? statSync(this.githubFile).mtimeMs : -1;
    if (stamp === this.#github.stamp) {
      return this.#github.read;
    }
    const raw = ReviewStore.read(this.githubFile);
    if (raw === "") {
      // none - or one emptied to be written again: the last, until it is
      if (stamp === -1) {
        this.#github = { stamp, read: undefined };
      }
      return this.#github.read;
    }
    try {
      this.#github = { stamp, read: JSON.parse(raw) as GithubReview };
      return this.#github.read;
    } catch {
      // written while being read, like the notes: what was read last, until
      // it is whole
      return this.#github.read;
    }
  }

  #github: { stamp: number; read: GithubReview | undefined } = { stamp: -2, read: undefined };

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
    ReviewStore.written(this, "notes");
    // the markdown twin is what a person or an agent actually reads
    writeFileSync(this.notesMarkdown, asMarkdown(notes), "utf8");
    // and the log says what an agent watching it is to hear
    const now = flatten(forAgents(notes));
    for (const line of [...now].filter((entry) => !this.#seen.has(entry)).sort()) {
      console.log(`  note ${this.label} ${line}`);
    }
    this.#seen = now;
  }

  /** put the notes where the agent running the skill will find them */
  handOff(notes: Notes): number {
    this.writeNotes(notes);
    const count = flatten(forAgents(notes)).size;
    console.log(`\n=== ${count} review note(s) handed off (${this.label}) ===`);
    console.log(`    read ${this.notesMarkdown}`);
    console.log(asMarkdown(notes));
    console.log("=== end of notes ===\n");
    return count;
  }
}

/** in a page's client only once it fetches the reviews it doesn't carry
    (src/payload.ts loadReview), strings any bundling keeps: the url it
    ticked a whole one with, and then the url of its socket (src/live.ts) */
const fetchingClientMarks = ["/ticks-all?review=", "/live?reviews="];

/** the page as built, and where each of its inert json blocks sits */
type PageIndex = { mtimeMs: number; text: string; blocks: Map<string, { start: number; end: number }> };

class ReviewPage {
  html: string;
  repo: string;
  token: string;
  #stores = new Map<string, ReviewStore>();
  #shellMtimeMs = -1;
  #client = "";
  #reviews: ShellReview[] = [];
  /** the same, as the page was built - #reviews is as the server follows them */
  #builtReviews: ShellReview[] = [];
  /** which PR each commit of the stack belongs to - see EditIndex */
  #edits: EditIndex | undefined;
  /** how the page was built, for building it again - see RebuildRecipe */
  #recipe: RebuildRecipe | undefined;
  /** the checkout, read now - for a write that needs it as it is this instant */
  reader: RepoReader;
  /** the checkout, as last worked out off the main thread - for answering */
  snapshots: RepoSnapshots;

  constructor(html: string, repo: string) {
    this.html = html;
    this.repo = resolve(repo);
    this.reader = new RepoReader(this.repo);
    this.snapshots = new RepoSnapshots(this.repo);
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
    const html = readFileSync(this.html, "utf8");
    // the page's own code, to tell an open page that it is older than this
    const opens = html.indexOf('<script type="module">');
    this.#client = opens === -1 ? "" : sha256(html.slice(opens, html.indexOf("</script>", opens))).slice(0, 16);
    const found = shellPattern.exec(html);
    if (found?.groups?.json === undefined) {
      throw new Error(`${this.html} carries no shell - rebuild it with the current build.ts`);
    }
    const shell = JSON.parse(found.groups.json) as { reviews: ShellReview[]; edits?: EditIndex };
    this.#reviews = shell.reviews;
    this.#builtReviews = shell.reviews;
    this.#edits = shell.edits;
    const carried = shell.reviews.filter(
      (review): review is ShellReview & { reviewId: string } => review.reviewId !== undefined,
    );
    const labelled = carried.length > 1;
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
        store.key = review.key ?? "";
        store.baseSha = review.baseSha ?? store.baseSha;
        store.headSha = review.headSha;
        store.baseRef = review.baseRef;
        store.head = review.head;
      }
    }
    this.#tellReaders();
  }

  /** the reviews that follow a branch - a review built from one, or a
      stack's PRs read from their branches here - as the server reads them
      now */
  following(): FollowedReview[] {
    this.#refreshShell();
    const recipe = this.#recipe;
    if (recipe === undefined) {
      return [];
    }
    // every PR at once runs from where the bottom PR leaves its base to the
    // top PR's branch
    const layers = this.#reviews.filter((review) => review.aggregate !== true);
    const top = layers.at(-1);
    return this.#reviews.flatMap((review) => {
      const store = review.reviewId === undefined ? undefined : this.#stores.get(review.reviewId);
      if (store === undefined || store.headSha === undefined) {
        return [];
      }
      const entry = { id: store.id, key: review.key ?? review.label, label: review.label, baseSha: store.baseSha, headSha: store.headSha };
      if (recipe.kind !== "stack") {
        // a review that doesn't follow its branch - commit by commit, or one
        // layer of a stack - still follows the commits it reads being remade
        return [{ ...entry, ...(store.head === undefined ? { worktree: true } : { head: store.head }), ...(recipe.follow === false ? { commitsOnly: true } : {}) }];
      }
      if (review.aggregate === true) {
        const baseRef = layers[0]?.baseRef;
        return top?.local !== true || top.head === undefined ? [] : [{ ...entry, head: top.head, ...(baseRef === undefined ? {} : { baseRef }) }];
      }
      return review.local !== true || store.head === undefined ? [] : [{ ...entry, head: store.head }];
    });
  }

  /** a review's branch or base moved, and the server follows it there
      (liveReviews.ts): read at this base and head from now on - by the
      store, the stack's shell, and the readers - until the page is built
      again, which says where it was built */
  movedTo(reviewId: string, baseSha: string, headSha: string): void {
    this.#refreshShell();
    const store = this.#stores.get(reviewId);
    const entry = this.#reviews.find((review) => review.reviewId === reviewId);
    if (store === undefined || entry === undefined) {
      return;
    }
    store.baseSha = baseSha;
    store.headSha = headSha;
    this.#reviews = this.#reviews.map((review) => (review === entry ? { ...review, baseSha, headSha } : review));
    this.#tellReaders();
  }

  #tellReaders(): void {
    // what each review's build says about its rows is read off the main
    // thread, by the reader in the worker - the main thread parses no payload
    const readerShell = {
      html: this.html,
      // each with what its build was of: a review moved since is read from
      // git, not the build's sides (repoRead.ts rowSides)
      reviews: this.#reviews.map((review) => {
        const built = this.#builtReviews.find((each) => each.reviewId === review.reviewId);
        return built === undefined ? review : { ...review, builtBaseSha: built.baseSha, builtHeadSha: built.headSha };
      }),
      ...(this.#edits === undefined ? {} : { edits: this.#edits }),
    };
    this.reader.setShell(readerShell);
    this.snapshots.setShell(
      readerShell,
      [...this.#stores.values()].map((store) => ({
        id: store.id,
        baseSha: store.baseSha,
        baseRef: store.baseRef,
        head: store.head,
        headSha: store.headSha,
        perCommit: false,
        ticksFile: store.ticksFile,
      })),
    );
  }

  /** one of the page's inert json blocks, parsed */
  static payloadOf(html: string, block: string): unknown {
    const start = html.indexOf(`<script type="application/json" id="${block}">`);
    if (start === -1) {
      return undefined;
    }
    const from = html.indexOf(">", start) + 1;
    const to = html.indexOf("</script>", from);
    try {
      return JSON.parse(html.slice(from, to)) as unknown;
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

  /** the review the served checkout is, read now - the only one allowed to
      save back (RepoReader.editable) */
  editable(): { reviewId?: string; reason?: string } {
    this.#refreshShell();
    return this.reader.editable();
  }

  editableReviewId(): string | undefined {
    return this.editable().reviewId;
  }

  /** what the checkout is now, read now (RepoReader.checkoutNow) */
  checkoutNow(): ReturnType<RepoReader["checkoutNow"]> {
    this.#refreshShell();
    return this.reader.checkoutNow();
  }

  /** which page code this server serves now */
  clientNow(): string {
    this.#refreshShell();
    return this.#client;
  }

  /** the stack as the page is served it now, for an open page to take in
      where it is - its PRs, by key, in order, and where each file is edited
      across them */
  stackState(): { order: string[]; byKey: Record<string, ShellReview>; edits: EditIndex | null } {
    this.#refreshShell();
    const keyOf = (review: ShellReview): string => review.key ?? review.label;
    return {
      order: this.#reviews.map(keyOf),
      byKey: Object.fromEntries(this.#reviews.map((review) => [keyOf(review), review])),
      edits: this.#edits ?? null,
    };
  }

  /* commits remade under the page, old to new - by its own commits, amends
     and restacks, and kept edits carried onto a rewritten commit (held keys,
     old to new). With what the server saw rewritten (the snapshot's), an
     open page carries what it was reading across the rewrite. The newest */
  #rewrites = new Map<string, string>();

  #rewrote(pairs: Iterable<readonly [string, string]>): void {
    for (const [from, to] of pairs) {
      if (from !== to) {
        this.#rewrites.delete(from);
        this.#rewrites.set(from, to);
      }
    }
    for (const from of this.#rewrites.keys()) {
      if (this.#rewrites.size <= 500) {
        break;
      }
      this.#rewrites.delete(from);
    }
  }

  rewritesNow(): Record<string, string> {
    return Object.fromEntries(this.#rewrites);
  }

  /** the kept edits at commits a move is about to remake: called again after
      it, each set that moved with its commit, old key to new */
  #heldMoving(branches: string[], replaced: Map<string, string>): () => [string, string][] {
    const moving = branches.flatMap((branch) =>
      holdsOn(this.repo, branch).flatMap((held) => (replaced.has(held.anchor) ? [{ branch, anchor: held.anchor }] : [])),
    );
    return () =>
      moving.flatMap(({ branch, anchor }) => {
        const to = replaced.get(anchor) ?? anchor;
        return holdAt(this.repo, branch, to) === undefined ? [] : [[heldKey(branch, anchor), heldKey(branch, to)] as [string, string]];
      });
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
        ].join("; ")} - building the page again for it`,
      );
      await this.#buildStackAgain();
    } catch (error) {
      console.log(`  following the stack failed: ${(error as Error).message}`);
    } finally {
      this.#following = false;
    }
  }

  /** how often to resolve the stack again whatever happens - the floor
      under following it as branches come and go (serve.ts stackMayHaveMoved).
      Either way it is asked of the forge: one read of a local gh stack is a
      GraphQL query per PR in it */
  followEveryMs(): number | undefined {
    const file = this.#stackFile();
    if (file === undefined || !existsSync(file)) {
      return undefined;
    }
    const resolvedWith = (JSON.parse(readFileSync(file, "utf8")) as { resolvedWith?: string[] }).resolvedWith;
    return resolvedWith === undefined ? undefined : 5 * 60_000;
  }

  /** the branch the served checkout is on, or undefined when it is on none */
  checkedOutBranch(): string | undefined {
    return this.reader.checkedOutBranch();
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

  /** git is part-way through rewriting the branch (RepoReader.midOperation) */
  #midOperation(): boolean {
    return this.reader.midOperation();
  }

  /** a carried review as the page is built now - its shell entry, its
      payload parsed, its image blocks raw - and when the page was built:
      what liveReviews.ts reads a review in from */
  builtReview(reviewId: string): { builtAt: number; shell: PageShellReview; review: ReviewPayload; images: Record<string, string> } | undefined {
    this.#refreshShell();
    const shell = this.#builtReviews.find((candidate) => candidate.reviewId === reviewId);
    if (shell?.block === undefined) {
      return undefined;
    }
    // the page's blocks are indexed once per build of it (#indexed): the
    // page whole is tens of megabytes
    const { text, blocks, mtimeMs } = this.#indexed();
    const raw = (id: string): string | undefined => {
      const range = blocks.get(id);
      return range === undefined ? undefined : text.slice(text.indexOf(">", range.start) + 1, range.end - "</script>".length);
    };
    const payload = raw(shell.block);
    if (payload === undefined) {
      return undefined;
    }
    try {
      const review = JSON.parse(payload) as ReviewPayload;
      const images: Record<string, string> = {};
      for (const { block } of Object.values(review.images ?? {})) {
        const content = block === "" ? undefined : raw(block);
        if (content !== undefined) {
          images[block] = content;
        }
      }
      // the shell entry as the page has it: every field of it, as built
      return { builtAt: mtimeMs, shell: shell as unknown as PageShellReview, review, images };
    } catch {
      return undefined;
    }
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
    return this.reader.layers();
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

  /** where the checkout is, when it is on a PR's review edits (RepoReader.reviewEditsAt) */
  reviewEditsAt(): ReturnType<RepoReader["reviewEditsAt"]> {
    this.#refreshShell();
    return this.reader.reviewEditsAt();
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
    // detached - by an agent, say - at a commit that has review edits kept,
    // rather than at them: onto them, carrying what it changed. Only ever a
    // checkout someone already detached at that commit: a branch checked out
    // is never moved
    const held = holdAt(this.repo, editing.branch, editing.anchor);
    if (held !== undefined && gitOut(this.repo, "rev-parse", "HEAD") === held.anchor && gitOut(this.repo, "rev-parse", "--abbrev-ref", "HEAD") === "HEAD") {
      const joined = gitOut(this.repo, "checkout", "-q", "--detach", held.commit);
      console.log(
        joined === undefined ?
          `  couldn't put the checkout onto ${editing.branch}'s review edits at ${held.anchor.slice(0, 9)} - changes in it are in the way`
        : `  put the checkout onto ${editing.branch}'s review edits at ${held.anchor.slice(0, 9)}`,
      );
      if (joined === undefined) {
        return;
      }
    }
    const status = gitOut(this.repo, "status", "--porcelain", "--untracked-files=no") ?? "";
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

  /**
   * a save from any PR's row, into that PR's review edits at the commit the
   * row reads - `commit`, or the PR's last commit for a row read across the
   * whole PR. The checkout is never moved for it: the edits go straight into
   * their ref, and through the checkout's files only where the checkout is
   * on those very edits already. `base` is the text the editor started
   * from: a file changed since is merged with, never refused, and only where
   * both changed the same lines does it come back as a clash, with the file
   * as it is now. The counts that come back are against what the row diffs
   * from: the commit's parent, the review's base, or - on the edits' own row
   * - the commit they were made at
   */
  saveHeld(
    store: ReviewStore,
    body: { commit?: string; row?: string; path: string; content: string; sha: string; base?: string },
  ): { sha: string; added: number; removed: number; merged?: string } | { clash: { current: string; sha: string } } {
    this.resolveInRepo(body.path);
    const branch = this.branchOf(store, body.commit);
    if (branch === undefined) {
      throw new EditRefused("This review isn't of a branch, so there's no PR to keep edits for. Edit the files in your checkout instead.");
    }
    const anchor = body.commit ?? gitOut(this.repo, "rev-parse", `refs/heads/${branch}`);
    if (anchor === undefined) {
      throw new EditRefused(`There's no branch ${branch} in this checkout any more, so there's nothing to keep the edit against.`);
    }
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    const saved =
      editing?.branch === branch && editing.anchor === anchor ?
        this.#saveThroughCheckout(branch, anchor, body.path, body.content, body.sha, body.base)
      : saveToHold(this.repo, branch, anchor, body.path, body.content, body.sha, body.base);
    if ("clash" in saved) {
      console.log(`  ${body.path} on ${branch} clashes with a change made since the page had it - asking the reader`);
      return saved;
    }
    console.log(`  kept ${body.path} in ${branch}'s edits at ${anchor.slice(0, 9)}${saved.held ? "" : " (back as it was - nothing kept)"}${saved.merged === undefined ? "" : " (merged with a change made since)"}`);
    const now = holdAt(this.repo, branch, anchor)?.commit ?? anchor;
    const from = body.row === "held" ? anchor : body.commit === undefined ? store.baseSha : (gitOut(this.repo, "rev-parse", `${anchor}^`) ?? anchor);
    const [added, removed] = countsBetween(this.repo, from, now, body.path);
    return {
      sha: saved.sha,
      added,
      removed,
      ...(saved.merged === undefined ? {} : { merged: saved.merged }),
    };
  }

  /** a save into the checkout's files, while the checkout is on these very
      review edits, taken into them at once - merged, as a kept save is,
      with a change made to the file since the page had it */
  #saveThroughCheckout(
    branch: string,
    anchor: string,
    path: string,
    content: string,
    expected: string,
    base: string | undefined,
  ): { sha: string; held: boolean; merged?: string } | Clash {
    const file = this.resolveInRepo(path);
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    let text = content;
    if (sha256(current) !== expected) {
      const merged = base === undefined ? undefined : mergeTexts(base, current, content);
      if (merged === undefined) {
        return { clash: { current, sha: sha256(current) } };
      }
      text = merged;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
    foldIntoHold(this.repo, branch, anchor);
    return {
      sha: sha256(text),
      held: holdAt(this.repo, branch, anchor) !== undefined,
      ...(text === content ? {} : { merged: text }),
    };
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

  /** what remaking commits has to bring along: every review's ticks of
      them, and the authored groups naming them, onto what they became. The
      reviews themselves follow their branches (liveReviews.ts) */
  remapAfterMove(replaced: Map<string, string>): void {
    if (replaced.size === 0) {
      return;
    }
    this.#remapTicks(replaced);
    this.#remapGroupsFiles(replaced);
    // and the page carries the reader's place onto what they became
    this.#rewrote(replaced);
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
  rewritten(oldBase: string, oldHead: string, newBase: string, newHead: string): Map<string, string> {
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

  /** a stack whose PRs changed - one joined, one left - built again, the
      way it was first built: a PR joining it has no review to read until it
      is. Every review in it is read in afresh from the new page, each row
      taken in only where it changed (liveReviews.ts) */
  async #buildStackAgain(): Promise<void> {
    const recipe = this.#recipe;
    if (recipe?.kind !== "stack") {
      console.log("  this page has no stack recipe - build it again by hand to see the stack as it is");
      return;
    }
    const failed = await new Promise<string | undefined>((done) => {
      const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "buildStack.ts"), ...recipe.args, "--out", this.html], {
        cwd: this.repo,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let said = "";
      child.stderr.on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
      });
      child.on("close", (code) => done(code === 0 ? undefined : said.trim().split("\n").at(-1) || `exit ${code ?? "?"}`));
    });
    console.log(failed === undefined ? "  built the stack again for its PRs as they are" : `  building the stack again failed: ${failed}`);
  }

  /** every authored groups json the page was built from - each layer's in a
      stack's directory, or the review's own - with the commits they name
      that were remade named as what they became. Written, they are what the
      open pages' chapters follow (liveReviews.ts) */
  #remapGroupsFiles(replaced: Map<string, string>): void {
    const recipe = this.#recipe;
    if (replaced.size === 0 || recipe === undefined) {
      return;
    }
    const dir = recipe.kind === "stack" ? (recipe.args[recipe.args.indexOf("--dir") + 1] ?? "") : undefined;
    const files =
      dir !== undefined ? readdirSync(dir).filter((file) => file.endsWith(".groups.json")).map((name) => join(dir, name))
      : recipe.groupsFile !== undefined && existsSync(recipe.groupsFile) ? [recipe.groupsFile]
      : [];
    for (const path of files) {
      const authored = JSON.parse(readFileSync(path, "utf8")) as unknown;
      const remapped = this.#remapAuthored(authored, replaced);
      if (remapped !== authored) {
        writeFileSync(path, `${JSON.stringify(remapped, null, 2)}\n`, "utf8");
      }
    }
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
      `and then ${doing === "restacking" ? "Rebase upstack" : doing === "amending" ? "Amend" : "New commit"} can be pressed again.`;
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

  /** a PR's edits at one of its commits (`anchor`; a page from before edits
      were kept per commit names none, and means the PR's one set), made a
      commit - a new one, or amended into that commit - and the branch moved,
      its later commits replayed on top. Edits kept at those later commits
      move onto what they became. The PRs above are left for a restack */
  commitHeld(branch: string, anchor: string | undefined, how: { mode: "new"; message: string } | { mode: "amend" }): { conflict?: string; files?: string[] } {
    if (this.#midOperation()) {
      throw new EditRefused("Git is part-way through a rebase or merge in your checkout. Finish or abort it there, then press this again.");
    }
    this.#ofThisStack(branch);
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    const held = anchor === undefined ? holdsOn(this.repo, branch)[0] : holdAt(this.repo, branch, anchor);
    const at = held?.anchor ?? anchor ?? "";
    const plan = planCommitHold(this.repo, branch, at, how);
    if (plan.refused !== undefined) {
      throw new EditRefused(plan.refused);
    }
    if (plan.conflict !== undefined) {
      return { conflict: this.#conflicted(plan.conflict, how.mode === "amend" ? "amending" : "committing"), files: plan.conflict.files };
    }
    const layers = this.layers();
    const above = layers.indexOf(branch) < layers.length - 1;
    const carried = this.#heldMoving([branch], plan.replaced);
    applyPlan(this.repo, plan, [
      ...commitHoldRefs(this.repo, branch, at, plan, above),
      ...carryRefs(this.repo, [branch], plan.replaced, held?.ref),
    ]);
    // the edits are the commit they became now; the commits after it, and
    // the edits kept on them, what they were replayed as
    this.#rewrote([...plan.replaced, ...carried(), ...(plan.made === undefined ? [] : [[heldKey(branch, at), plan.made] as const])]);
    console.log(`  ${how.mode === "new" ? "committed" : "amended"} ${branch}'s edits at ${at.slice(0, 9)}`);
    this.#leaveReviewEdits(branch, editing);
    this.remapAfterMove(plan.replaced);
    return {};
  }

  discardHeld(branch: string, anchor: string | undefined): void {
    this.#ofThisStack(branch);
    this.foldCheckout(true);
    const editing = this.reviewEditsAt();
    const held = anchor === undefined ? holdsOn(this.repo, branch)[0] : holdAt(this.repo, branch, anchor);
    if (held === undefined) {
      return;
    }
    const onThem = editing?.branch === branch && editing.anchor === held.anchor;
    discardHold(this.repo, branch, held.anchor);
    if (onThem) {
      // the files back to the commit they were made at - anything typed into
      // them since the last fold was folded just now, so is in the backup too
      gitOut(this.repo, "checkout", "-q", "--force", "--detach", held.anchor);
      this.#leaveReviewEdits(branch, editing);
    }
    console.log(`  discarded ${branch}'s edits at ${held.anchor.slice(0, 9)} (backed up under refs/guided-review/backup/hold)`);
  }

  /** edits stranded by a commit rewritten outside the page - by an agent, in
      a terminal - moved onto what it became, where they go onto it cleanly */
  carryStranded(seen: ReadonlyMap<string, string> = new Map()): boolean {
    const { carried, moved } = carryStranded(this.repo, this.layers(), seen);
    this.#rewrote(moved.flatMap(({ branch, from, to }) => [[heldKey(branch, from), heldKey(branch, to)] as const, [from, to] as const]));
    if (carried.length > 0) {
      console.log(`  moved review edits onto the rewritten commits of ${carried.join(", ")}`);
      this.snapshots.invalidate();
    }
    return carried.length > 0;
  }

  /** the PRs left on an older head of the one below, replayed onto it now */
  restack(): { conflict?: string; files?: string[]; moved: string[] } {
    if (this.#midOperation()) {
      throw new EditRefused("Git is part-way through a rebase or merge in your checkout. Finish or abort it there, then press this again.");
    }
    const layers = this.layers();
    const plan = planRestack(this.repo, layers);
    if (plan.refused !== undefined) {
      throw new EditRefused(plan.refused);
    }
    if (plan.conflict !== undefined) {
      return { conflict: this.#conflicted(plan.conflict, "restacking"), files: plan.conflict.files, moved: [] };
    }
    const carried = this.#heldMoving(layers, plan.replaced);
    applyPlan(this.repo, plan, [...restackRefs(this.repo, layers, plan), ...carryRefs(this.repo, layers, plan.replaced)]);
    this.#rewrote([...plan.replaced, ...carried()]);
    console.log(`  restacked ${plan.moves.map((move) => move.branch).join(", ") || "nothing - already in step"}`);
    this.remapAfterMove(plan.replaced);
    return { moved: plan.moves.map((move) => move.branch) };
  }

  /** a branch the page asks about by name must be one of its own PRs -
      nothing else is ever committed to, discarded or moved */
  #ofThisStack(branch: string): void {
    if (!this.layers().includes(branch)) {
      throw new EditRefused(`${branch} isn't one of this page's PRs any more.`);
    }
  }

  #pageIndex: PageIndex | undefined;
  #slimPages = new Map<string, string>();

  /** the page as built, with where each of its inert json blocks sits - read
      once per build of it */
  #indexed(): PageIndex {
    const { mtimeMs } = statSync(this.html);
    if (this.#pageIndex?.mtimeMs !== mtimeMs) {
      const text = readFileSync(this.html, "utf8");
      if (!text.includes(marker)) {
        throw new Error(`${this.html} has no ${marker} - rebuild it with the current build.ts`);
      }
      const blocks = new Map<string, { start: number; end: number }>();
      const open = '<script type="application/json" id="';
      for (let at = text.indexOf(open); at !== -1; ) {
        const idEnd = text.indexOf('"', at + open.length);
        const close = text.indexOf("</script>", idEnd);
        blocks.set(text.slice(at + open.length, idEnd), { start: at, end: close + "</script>".length });
        at = text.indexOf(open, close);
      }
      this.#pageIndex = { mtimeMs, text, blocks };
      this.#slimPages.clear();
    }
    return this.#pageIndex;
  }

  /** the review a page asked for by url opens on: the one it names, where
      the page carries it, else the first PR someone wrote a reading order
      for - as src/payload.ts initialReviewKey chooses */
  #openingReview(asked: string | null): ShellReview | undefined {
    this.#refreshShell();
    const carried = this.#reviews.filter((review) => review.block !== undefined);
    return (
      carried.find((review) => review.key === asked) ??
      carried.find((review) => review.unordered !== true && review.aggregate !== true) ??
      (this.#reviews[0]?.block === undefined ? undefined : this.#reviews[0]) ??
      carried[0]
    );
  }

  /**
   * the page, carrying only the review it opens on: every other review's
   * payload and images stay on the server until the page switches to it
   * (GET /payload). A stack is a review per PR, and its page whole can be
   * tens of megabytes the browser would have to take in before showing
   * anything - when the reader is only ever looking at one of them
   */
  page(asked: string | null, checkout: { editable: { reviewId?: string; reason?: string }; checkedOut?: string }): string {
    const { text, blocks } = this.#indexed();
    // a page built before its client could fetch a review is sent whole:
    // it reads every review out of itself
    const opening = fetchingClientMarks.some((mark) => text.includes(mark)) ? this.#openingReview(asked) : undefined;
    const cacheKey = opening?.key ?? "";
    let slim = this.#slimPages.get(cacheKey);
    if (slim === undefined) {
      const kept = new Set<string>();
      const own = opening?.block === undefined ? undefined : blocks.get(opening.block);
      if (opening?.block !== undefined && own !== undefined) {
        kept.add(opening.block);
        try {
          const payload = JSON.parse(text.slice(text.indexOf(">", own.start) + 1, own.end - "</script>".length)) as PayloadSlice;
          for (const { block } of Object.values(payload.images ?? {})) {
            kept.add(block);
          }
        } catch {
          // unreadable - the page will say so when it reads it
        }
      }
      const dropped = [...blocks.entries()]
        .filter(([id]) => opening !== undefined && (id.startsWith("review-") || id.startsWith("img-")) && !kept.has(id))
        .map(([, range]) => range)
        .sort((a, b) => a.start - b.start);
      const parts: string[] = [];
      let from = 0;
      for (const range of dropped) {
        parts.push(text.slice(from, range.start));
        from = range.end;
      }
      parts.push(text.slice(from));
      slim = parts.join("");
      this.#slimPages.set(cacheKey, slim);
    }
    const { reviewId, reason } = checkout.editable;
    const { checkedOut } = checkout;
    const bootstrap = `<script>window.__reviewServer = ${JSON.stringify({
      token: this.token,
      client: this.clientNow(),
      editableReviewId: reviewId,
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
      ...(checkedOut === undefined ? {} : { checkedOut }),
    })};</script>`;
    return slim.replace(marker, bootstrap);
  }

  /**
   * every other PR's state as the stack bar shows it, in one answer: how
   * much of it is read (and how much of that changed since), and its
   * comment threads - its notes, and its forge threads cut to what a bubble
   * says (who started it, what it starts with, who spoke last)
   */
  stackSummary(snapshot: RepoSnapshot): Record<string, unknown> {
    this.#refreshShell();
    return Object.fromEntries(
      this.#reviews.flatMap((review) => {
        const store = review.reviewId === undefined ? undefined : this.#stores.get(review.reviewId);
        if (store === undefined || review.key === undefined) {
          return [];
        }
        const github = store.readGithub();
        return [
          [
            review.key,
            {
              progress: snapshot.stores[store.id]?.progress ?? null,
              // the version of it the server has built - what switching to
              // it shows, and what HEAD is at it or past
              headSha: store.headSha ?? null,
              notes: store.readNotes(),
              github:
                github === undefined ? null : (
                  {
                    ...(github.viewer === undefined ? {} : { viewer: github.viewer }),
                    threads: github.threads.map((thread) => {
                      const [first] = thread.comments;
                      const last = thread.comments.at(-1);
                      return {
                        ...thread,
                        comments: [first, ...(last !== undefined && last !== first ? [last] : [])].flatMap((comment) =>
                          comment === undefined ? [] : [{ ...comment, body: comment.body.slice(0, 400) }],
                        ),
                      };
                    }),
                  }
                ),
            },
          ] as const,
        ];
      }),
    );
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

  /** a save to disk. `baseSha` hashes what the page was editing, and `base`
      is that text: a file changed on disk since is merged with, and only
      where both changed the same lines is it a clash, for the reader to
      settle with the file as it is now. `merged` is what was written, where
      that isn't what was sent */
  save(
    path: string,
    content: string,
    baseSha: string,
    reviewBaseSha: string,
    base?: string,
  ): { sha: string; added: number; removed: number; merged?: string } | Clash {
    const target = this.resolveInRepo(path);
    const current = ReviewStore.read(target);
    let text = content;
    if (sha256(current) !== baseSha) {
      const merged = base === undefined ? undefined : mergeTexts(base, current, content);
      if (merged === undefined) {
        return { clash: { current, sha: sha256(current) } };
      }
      text = merged;
    }
    writeFileSync(target, text, "utf8");
    return { sha: sha256(text), ...this.lineCounts(path, reviewBaseSha), ...(text === content ? {} : { merged: text }) };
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
        const file = this.resolveInRepo(path);
        // hashed again only when it was written since: the poll asks about
        // every one of them, every time
        const stat = existsSync(file) ? statSync(file) : undefined;
        const stamp = stat === undefined ? "-" : `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        const known = this.#hashed.get(path);
        if (known?.stamp === stamp) {
          state[path] = known.sha;
          continue;
        }
        const sha = sha256(ReviewStore.read(file));
        this.#hashed.set(path, { stamp, sha });
        state[path] = sha;
      } catch {
        // outside the repo: not this review's file to report on
      }
    }
    return state;
  }

  #hashed = new Map<string, { stamp: string; sha: string }>();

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

/** answers once `work` has, which may wait (on a snapshot) without holding
    up anything else the server is asked meanwhile */
const answerLater = (response: ServerResponse, work: () => Promise<void>): void => {
  work().catch((error: unknown) => {
    if (!response.headersSent) {
      respondJson(response, 500, { error: (error as Error).message.split("\n")[0] });
    }
  });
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
    // which review the checkout is: from a recent snapshot, or else read
    // now - two git commands, where the first snapshot of a big stack, as
    // the server starts, takes seconds
    const snapshot = reviewPage.snapshots.usable(5_000);
    const checkout =
      snapshot === undefined ?
        { editable: reviewPage.editable(), checkedOut: reviewPage.checkedOutBranch() }
      : { editable: snapshot.editable, checkedOut: snapshot.checkout?.branch ?? undefined };
    const body = Buffer.from(reviewPage.page(query.get("review"), checkout), "utf8");
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
    });
    response.end(body);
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
      reviewPage.snapshots.invalidate();
      reviewPage.switchTo(String(body.branch ?? ""));
      console.log(`  checked out ${String(body.branch)}`);
      // the page takes the switch in where the reader is, from its state
      respondJson(response, 200, { checkedOut: reviewPage.checkedOutBranch() ?? null });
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
  // actually checked out there - read now, for the routes that read or
  // write the disk
  const editable = (): boolean => store.id === reviewPage.editableReviewId();
  // anything changed in the repo here: the next answer is worked out after it
  if (["/save", "/held/save", "/held/commit", "/held/discard", "/restack"].includes(path)) {
    reviewPage.snapshots.invalidate();
  }

  if (path === "/save") {
    if (!editable()) {
      respondJson(response, 403, {
        error: "this review's branch is not the served checkout - nothing to save into",
      });
      return;
    }
    try {
      // the file as it was, to know whether a tick of it was of that
      const was = ReviewStore.read(reviewPage.resolveInRepo(body.path as string));
      const result = reviewPage.save(
        body.path as string,
        body.content as string,
        body.sha as string,
        store.baseSha,
        typeof body.base === "string" ? body.base : undefined,
      );
      if ("clash" in result) {
        console.log(`  ${body.path as string} clashes with a change made on disk since the page had it - asking the reader`);
        respondJson(response, 409, result);
        return;
      }
      console.log(`  saved ${body.path as string}${result.merged === undefined ? "" : " (merged with a change made on disk since)"}`);
      // the reader's own edit to a file they had read: still read - in each
      // row the disk is the after side of
      const savedPath = body.path as string;
      ReviewStore.ownSave(store, [savedPath, `${uncommittedRef}:${savedPath}`, `${workingRef}:${savedPath}`], was, result.merged ?? (body.content as string));
      // and the row reads the file as saved, now
      liveReviews.saved(store.id, savedPath);
      respondJson(response, 200, result);
    } catch (error) {
      respondJson(response, 400, { error: (error as Error).message });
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
    try {
      const saved = reviewPage.saveHeld(store, body as { commit?: string; row?: string; path: string; content: string; sha: string; base?: string });
      // the reader's own edit to a row they had read, as the editor had it: still read
      if (!("clash" in saved) && typeof body.base === "string") {
        const savedPath = String(body.path);
        const commit = typeof body.commit === "string" ? body.commit : undefined;
        const branch = reviewPage.branchOf(store, commit);
        const key =
          body.row === "held" && commit !== undefined && branch !== undefined ? `held:${commit}:${branch}:${savedPath}`
          : commit !== undefined ? `${commit}:${savedPath}`
          : savedPath;
        ReviewStore.ownSave(store, [key], body.base, saved.merged ?? String(body.content));
      }
      // both changed the same lines: the reader picks, from the file as it is
      respondJson(response, "clash" in saved ? 409 : 200, saved);
    } catch (error) {
      const failed = error as Error & { refused?: boolean };
      respondJson(response, failed.refused === true ? 409 : 500, { error: failed.message });
    }
    return;
  }
  if (path === "/held/commit") {
    refusedOr(() =>
      reviewPage.commitHeld(
        String(body.branch ?? ""),
        typeof body.anchor === "string" ? body.anchor : undefined,
        body.mode === "amend" ? { mode: "amend" } : { mode: "new", message: String(body.message ?? "") },
      ),
    );
    return;
  }
  if (path === "/held/discard") {
    refusedOr(() => reviewPage.discardHeld(String(body.branch ?? ""), typeof body.anchor === "string" ? body.anchor : undefined));
    return;
  }
  if (path === "/restack") {
    refusedOr(() => reviewPage.restack());
    return;
  }
  if (path === "/handoff") {
    // the notes as the server has them: the page's copy may be behind an agent's reply
    respondJson(response, 200, { count: store.handOff(store.notesNow() ?? store.readNotes()) });
    return;
  }
  /* the reader asking for the CI outputs again now, not at the next round */
  if (path === "/actions-refresh") {
    void readActionOutputs([store]).then(() => respondJson(response, 200, { ok: true }));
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
      // the thread with the reply in it goes to the page as its state does
      const fresh = fetchPrComments(reviewPage.repo, pr);
      store.writeGithub(fresh);
      respondJson(response, 200, { ok: true });
    } catch (error) {
      respondJson(response, 502, { error: (error as Error).message.split("\n")[0] });
    }
    return;
  }
  /* a page reads a stop of the commit bar: its rows are read into the
     review's state, and kept as they are from then on */
  if (path === "/read-stop") {
    if (store === undefined) {
      respondJson(response, 404, { error: "unknown review" });
      return;
    }
    answerLater(response, async () => {
      await liveReviews.readStop(store.id, String(body.stop ?? ""));
      respondJson(response, 200, { ok: true });
    });
    return;
  }
  /* a file the build left out for its length, asked for anyway: its row
     read whole into the review's state - the review's range (the disk, when
     the checkout is this review), or one commit or stop of it */
  if (path === "/show-whole") {
    const file = String(body.path ?? "");
    const from = typeof body.from === "string" ? body.from : undefined;
    const commit = typeof body.commit === "string" ? body.commit : undefined;
    try {
      reviewPage.resolveInRepo(file);
      if (store === undefined) {
        throw new Error("unknown review");
      }
      if (commit !== undefined && ![stagedRef, workingRef, uncommittedRef].includes(commit) && !/^[0-9a-f]{7,64}$/.test(commit)) {
        throw new Error(`${commit} is not a commit of this review`);
      }
      respondJson(response, 200, { ok: liveReviews.showWhole(store.id, file, commit, from) });
    } catch (error) {
      respondJson(response, 400, { error: (error as Error).message });
    }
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

const execFileAsync = promisify(execFile);

const readActionOutputs = async (stores: ReviewStore[]): Promise<void> => {
  const editableId = (reviewPage.snapshots.latest ?? (await reviewPage.snapshots.fresh())).editable.reviewId;
  for (const store of stores) {
    if (store.head === undefined) {
      continue;
    }
    try {
      const headSha = await execFileAsync("git", ["rev-parse", "--verify", "-q", `${store.head}^{commit}`], { cwd: reviewPage.repo, encoding: "utf8" })
        .then(({ stdout }) => stdout.trim() || undefined)
        .catch(() => undefined);
      // the checked-out PR's config is the working tree's, edits and all;
      // any other's is its own branch's, wherever the checkout is
      const read = await actionReader.read(store.head, headSha, store.id === editableId);
      if (read === undefined) {
        actionOutputs.delete(store.id);
      } else {
        actionOutputs.set(store.id, read);
      }
      publishActions(store);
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

/** one of the page's actions, come over its socket: done as the route of
    the same name does it, and answered with what that said */
const runAction = (action: string, review: string | undefined, args: Record<string, unknown>): Promise<ActionResult> =>
  liveAction(action, reviewPage.store(review ?? null), args) ??
  new Promise<ActionResult>((resolve) => {
    let status = 200;
    const response: { headersSent: boolean; writeHead: (code: number) => unknown; end: (body?: Buffer | string) => unknown } = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        response.headersSent = true;
        return response;
      },
      end(body?: Buffer | string) {
        let result: unknown;
        try {
          result = body === undefined ? undefined : JSON.parse(body.toString());
        } catch {
          result = undefined;
        }
        resolve({ status, result });
        return response;
      },
    };
    handlePost(reviewPage, `/${action}`, reviewPage.store(review ?? null), args, response as unknown as ServerResponse);
  }).then(async (done) => {
    // what it moved is in the page's state before the page hears it is done:
    // the busy button comes back over what it did, never over what it undid
    if (movesTheRepo.has(action)) {
      await syncRepo();
      // and the reviews' chapters and rows with it: the commit being read
      // is what it became when the button comes back
      await followReviews();
    }
    return done;
  });

/** the actions that move branches, the checkout or kept edits */
const movesTheRepo = new Set(["held/commit", "held/discard", "restack", "switch"]);

/** the page's state, sent to every page over its one socket - see liveHub.ts */
const liveHub = new LiveHub(runAction);

/** what every PR's page shares, as it is now - set again each round, sent
    only where it changed */
const publishPage = (): void => {
  liveHub.setPage("client", reviewPage.clientNow());
  // the stack's PRs: one joining, leaving or moving in it is a diff of this
  liveHub.setPage("stack", reviewPage.stackState());
  // a page left open across a restart of this server takes the new token
  // from here (src/tokenRefresh.ts) - no weaker than GET /, which carries it
  liveHub.setPage("token", reviewPage.token);
};
publishPage();
setInterval(publishPage, 1_000).unref();

/* ---- each review's own state: its ticks, notes, PR comments, CI outputs ---

   Sent to the page over its socket as the review's parts of the state:
   `ticks` (key -> true), `marks` - the ticks of a diff changed since, half
   read, each with the id it was ticked as, which the page asks for what it
   was of by - `notes`, `github` and `actions` (null where there are none).
   Each is set again whenever what it is read from changes: the store's
   files, written by the page's own actions (below), by an agent (reply.ts,
   ackNote.ts) or by prComments.ts, each watched; the CI read again; the
   ticks judged again by a snapshot, against the rows as they are now
   (repoRead.ts ticksJudged). The page asks for none of it, and judges no
   tick itself. */

const { default: chokidar } = await import("chokidar");

const keyOfEntry = (entry: unknown): string | undefined =>
  typeof entry === "string" ? entry
  : typeof entry === "object" && entry !== null && typeof (entry as { key?: unknown }).key === "string" ? (entry as { key: string }).key
  : undefined;

const shaOfEntry = (entry: unknown): string | undefined =>
  typeof entry === "object" && entry !== null && typeof (entry as { sha?: unknown }).sha === "string" ? (entry as { sha: string }).sha : undefined;

/** per review: its ticks as last read whole, and the last snapshot's
    judging of them - key to the id each half one was ticked as */
const ticksSeen = new Map<string, unknown[]>();
const halfSeen = new Map<string, Record<string, string>>();
/** per review whose reading is kept by its leaves (readTree.ts), or is
    every PR at once: the last snapshot's roll-up of it - what its page is
    sent - and each of its rows' leaves */
const readSeen = new Map<string, { ticks: Record<string, true>; marks: Record<string, string>; leafRows: Record<string, string[]> }>();
/** ticks being moved on with a save of the reader's own: never half meanwhile */
const restamping = new Map<string, Set<string>>();

/** a review's ticks and which are half, sent together - and only once both
    are known, so a file read and changed since is never sent read first. A
    half mark stands only while its tick is the one judged: one read again,
    or ticked again from elsewhere, since is read until judged again */
const publishTicks = (store: ReviewStore): void => {
  const read = readSeen.get(store.id);
  if (read !== undefined) {
    // read by its leaves: as the snapshot rolled it up, a row with a leaf
    // being moved on with a save never half meanwhile
    const moving = restamping.get(store.id);
    const movingRow = (row: string): boolean => moving !== undefined && (moving.has(row) || (read.leafRows[row] ?? []).some((leaf) => moving.has(leaf)));
    liveHub.setReview(store.id, "ticks", read.ticks);
    liveHub.setReview(store.id, "marks", Object.fromEntries(Object.entries(read.marks).filter(([key]) => !movingRow(key))));
    return;
  }
  const entries = ticksSeen.get(store.id);
  const half = halfSeen.get(store.id);
  if (entries === undefined || half === undefined) {
    return;
  }
  const ticks: Record<string, true> = {};
  const shaOf = new Map<string, string | undefined>();
  for (const entry of entries) {
    const key = keyOfEntry(entry);
    if (key !== undefined) {
      ticks[key] = true;
      shaOf.set(key, shaOfEntry(entry));
    }
  }
  const moving = restamping.get(store.id);
  liveHub.setReview(store.id, "ticks", ticks);
  liveHub.setReview(
    store.id,
    "marks",
    Object.fromEntries(Object.entries(half).filter(([key, sha]) => shaOf.get(key) === sha && moving?.has(key) !== true)),
  );
};

/** each review's tick changes, one at a time: none is lost to another */
const tickTurns = new Map<string, Promise<unknown>>();

const inTurn = <Done,>(store: ReviewStore, work: () => Promise<Done>): Promise<Done> => {
  const turn = (tickTurns.get(store.id) ?? Promise.resolve()).then(work);
  tickTurns.set(store.id, turn.catch(() => undefined));
  return turn;
};

/** does a tick not yet say what it is of */
const unsettled = (entry: unknown): boolean => keyOfEntry(entry) !== undefined && shaOfEntry(entry)?.startsWith("d1:") !== true;

/**
 * a review's ticks taken in - `change`d, where the reader ticked something -
 * each saying what it is of (repoRead.ts settleTicks, in the worker: a new
 * tick is of its row's diff as it is now), written back where that changed
 * anything, and sent. A ticks file written meanwhile is taken in instead,
 * the change made to it
 */
const settleTicks = (store: ReviewStore, change?: (entries: unknown[]) => unknown[]): Promise<void> =>
  inTurn(store, async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const text = ReviewStore.read(store.ticksFile);
      const fresh = !existsSync(store.ticksFile);
      const read = store.ticksNow();
      if (read === undefined && change === undefined) {
        // being written: its watcher takes it in once it is whole
        return;
      }
      const entries = change === undefined ? (read ?? []) : change(read ?? ticksSeen.get(store.id) ?? []);
      const settled =
        (fresh && change === undefined) || entries.some(unsettled) ?
          ((await reviewPage.snapshots
            .ask({ type: "settle", store: store.id, entries: fresh && change === undefined ? null : entries })
            .catch(() => undefined)) as unknown[] | undefined)
        : undefined;
      if (ReviewStore.read(store.ticksFile) !== text) {
        continue;
      }
      const next = settled ?? entries;
      if (JSON.stringify(next) !== JSON.stringify(read ?? []) || (change !== undefined && fresh)) {
        store.writeTicks(next);
        reviewPage.snapshots.invalidate();
      }
      ticksSeen.set(store.id, next);
      publishTicks(store);
      return;
    }
  });

/** the reader's own save of rows they had read as they were: their ticks
    move on to the diff as it is now (repoRead.ts restampOwnSave), never
    showing half meanwhile */
ReviewStore.ownSave = (store, keys, was, now) => {
  const ticked = keys.flatMap((key) => {
    const sha = shaOfEntry((ticksSeen.get(store.id) ?? []).find((entry) => keyOfEntry(entry) === key));
    return sha === undefined ? [] : [{ key, sha }];
  });
  // read by its leaves: a file read whole whose save makes its first
  // working edit has that edit read too - the reader's own is no news
  const read = readSeen.get(store.id);
  const row = keys[0];
  const working = row === undefined ? undefined : `${workingRef}:${row}`;
  if (read !== undefined && row !== undefined && working !== undefined && was !== now && read.ticks[row] === true && read.marks[row] === undefined && !ticked.some((each) => each.key === working)) {
    const moving = restamping.get(store.id) ?? new Set<string>();
    restamping.set(store.id, moving);
    moving.add(row);
    publishTicks(store);
    void (async () => {
      await settleTicks(store, (entries) => [...entries.filter((entry) => keyOfEntry(entry) !== working), working]);
      await reviewPage.snapshots.fresh(store.id).catch(() => undefined);
      moving.delete(row);
      publishTicks(store);
    })();
  }
  if (ticked.length === 0 || was === now) {
    return;
  }
  const moving = restamping.get(store.id) ?? new Set<string>();
  restamping.set(store.id, moving);
  for (const { key } of ticked) {
    moving.add(key);
  }
  publishTicks(store);
  void (async () => {
    const moved = new Map<string, string>();
    for (const { key, sha } of ticked) {
      const id = (await reviewPage.snapshots.ask({ type: "restamp", store: store.id, key, sha, was, now }).catch(() => undefined)) as string | undefined;
      if (typeof id === "string") {
        moved.set(key, id);
      }
    }
    await settleTicks(
      store,
      moved.size === 0 ? undefined : (
        (entries) =>
          entries.map((entry) => {
            const key = keyOfEntry(entry);
            const id = key === undefined ? undefined : moved.get(key);
            const was = ticked.find((each) => each.key === key)?.sha;
            return id !== undefined && shaOfEntry(entry) === was ? { key, sha: id } : entry;
          })
      ),
    );
    for (const { key } of ticked) {
      moving.delete(key);
    }
    publishTicks(store);
  })();
};

const publishNotes = (store: ReviewStore): void => {
  const notes = store.notesNow();
  // being written: taken in once it is whole
  if (notes === undefined) {
    return;
  }
  // a thread sent to no one is the agent's that claimed it, which the page
  // says as if it had been sent to it - an unnamed agent's, as it always did
  const claims = new Map([...claimsOf(dirname(store.notesFile))].filter(([, agent]) => agent !== unnamedAgent));
  liveHub.setReview(
    store.id,
    "notes",
    claims.size === 0 ? notes : (
      Object.fromEntries(
        Object.entries(notes).map(([path, forPath]) => [
          path,
          forPath.map((note) => {
            const claimed = note.to === undefined ? claims.get(`${path}:${note.line}`) : undefined;
            return claimed === undefined ? note : { ...note, to: claimed };
          }),
        ]),
      )
    ),
  );
};

/** the named agents listening on the review (agents.ts), for each note's
    picker - read as they start and stop, and every few seconds for one
    whose process went without a word */
const publishListening = (store: ReviewStore): void => {
  liveHub.setReview(store.id, "listening", listenersOf(dirname(store.notesFile)));
};
setInterval(() => {
  for (const store of reviewPage.stores()) {
    if (followed.has(store.id)) {
      publishListening(store);
    }
  }
}, 5_000).unref();

const publishGithub = (store: ReviewStore): void => {
  liveHub.setReview(store.id, "github", store.readGithub() ?? null);
};

const publishActions = (store: ReviewStore): void => {
  liveHub.setReview(store.id, "actions", actionOutputs.get(store.id) ?? null);
};

ReviewStore.written = (store, part) => {
  if (part === "notes") {
    publishNotes(store);
  } else if (part === "github") {
    publishGithub(store);
  }
  // ticks are taken in by settleTicks, which writes them
};

/** a review's store, followed: its state sent now, and again each time one
    of its files is written - by anything. Once a write has settled, so a
    file being written is never read half done */
const followed = new Set<string>();
const followStore = (store: ReviewStore): void => {
  if (followed.has(store.id)) {
    return;
  }
  followed.add(store.id);
  publishNotes(store);
  publishGithub(store);
  publishActions(store);
  publishListening(store);
  void settleTicks(store);
  const dir = dirname(store.ticksFile);
  // the agents: who comes and goes, and which threads they claim
  for (const agentsDir of [listeningDir(dir), claimsDir(dir)]) {
    mkdirSync(agentsDir, { recursive: true });
  }
  chokidar
    .watch([listeningDir(dir), claimsDir(dir)], {
      ignoreInitial: true,
      depth: 0,
      ignored: (path: string) => path.endsWith(".part"),
      awaitWriteFinish: { stabilityThreshold: 40, pollInterval: 20 },
    })
    .on("all", (_event: string, path: string) => {
      if (path.startsWith(claimsDir(dir))) {
        publishNotes(store);
      } else {
        publishListening(store);
      }
    })
    .on("ready", () => {
      publishNotes(store);
      publishListening(store);
    });
  const files = new Set([store.ticksFile, store.notesFile, store.githubFile]);
  chokidar
    .watch(dir, {
      ignoreInitial: true,
      depth: 0,
      ignored: (path: string) => path !== dir && !files.has(path),
      awaitWriteFinish: { stabilityThreshold: 40, pollInterval: 20 },
    })
    .on("all", (_event: string, path: string) => {
      if (path === store.ticksFile) {
        void settleTicks(store);
      } else if (path === store.notesFile) {
        publishNotes(store);
      } else if (path === store.githubFile) {
        publishGithub(store);
      }
    })
    // read again once the watch is up: a file written between the first
    // read and the watch starting would be seen by neither
    .on("ready", () => {
      publishNotes(store);
      publishGithub(store);
      void settleTicks(store);
    });
};

/** while no page is connected nothing judges the ticks, so what was judged
    last is no longer known to be so: judging starts again, from a snapshot
    begun after this, as a page connects */
let judgingFrom = 0;

// every snapshot judges every review's ticks again where what they are of
// moved: the marks go out from it, and a review the page has gained since
// is followed
reviewPage.snapshots.onSnapshot((snapshot, started) => {
  for (const store of reviewPage.stores()) {
    followStore(store);
    const at = snapshot.stores[store.id];
    if (at !== undefined && started >= judgingFrom) {
      halfSeen.set(store.id, at.half);
      if (at.read === undefined) {
        readSeen.delete(store.id);
      } else {
        readSeen.set(store.id, { ...at.read, leafRows: at.leafRows ?? {} });
      }
      publishTicks(store);
    }
    // leaves read already through other ticks of their file: kept as read
    if (at?.carry !== undefined && at.carry.length > 0) {
      const carry = at.carry;
      void settleTicks(store, (entries) => [...entries.filter((entry) => !carry.some((each) => each.key === keyOfEntry(entry))), ...carry]);
    }
  }
});
for (const store of reviewPage.stores()) {
  followStore(store);
}

/** pages connected now: while there are any, the ticks are judged again as
    the checkout changes under them, a snapshot a second at most */
let liveSockets = 0;

/** a page connected: the first since none were, and the ticks are judged
    afresh - a ticked file may have changed while no page was open - and
    sent with which are half, together, once they are */
const pageConnected = (): void => {
  liveSockets += 1;
  if (liveSockets === 1) {
    judgingFrom = performance.now();
    reviewPage.snapshots.invalidate();
    void reviewPage.snapshots.fresh().catch(() => undefined);
  }
};

/** the last page gone: the ticks and their marks are unknown until judged again */
const pageGone = (): void => {
  liveSockets -= 1;
  if (liveSockets === 0) {
    halfSeen.clear();
    readSeen.clear();
    for (const store of reviewPage.stores()) {
      liveHub.setReview(store.id, "ticks", undefined);
      liveHub.setReview(store.id, "marks", undefined);
    }
  }
};
// no loop of its own: the repo's, below (syncRepo, a snapshot a second while
// a page is open), judges the ticks too, each snapshot going through
// onSnapshot above

/** done: an action's answer */
const done = (status: number, result: unknown = { ok: true }): ActionResult => ({ status, result });

/**
 * ticking in a review whose reading is kept by its leaves, or every PR at
 * once (readTree.ts): what is ticked - a row, a leaf, all of it - is the
 * leaves under it, each in the store of the PR it is of. Answered once the
 * roll-up of what was ticked has gone out, so the page never sees its own
 * tick undone meanwhile. Unticked, a file's stale ticks in that store go
 * too - of commits remade since, staged or working edits since committed -
 * so nothing reads it as read through them again
 */
const tickLeaves = (store: ReviewStore, on: boolean, all: boolean, keys: string[]): Promise<ActionResult> =>
  (async () => {
    const snapshot = await reviewPage.snapshots.fresh(store.id);
    const at = snapshot.stores[store.id];
    const leafRows = new Map(Object.entries(at?.leafRows ?? {}).map(([row, leaves]) => [row, { leaves }]));
    const leaves = all ? (at?.leaves ?? []) : leavesUnder(keys, leafRows);
    const owners = at?.owners;
    const stores = new Map(reviewPage.stores().map((each) => [each.id, each]));
    const byOwner = new Map<ReviewStore, string[]>();
    if (all && !on) {
      // nothing at all read: every store it is read from, emptied
      for (const id of owners === undefined ? [store.id] : new Set(Object.values(owners))) {
        const owner = stores.get(id);
        if (owner !== undefined) {
          byOwner.set(owner, []);
        }
      }
    }
    for (const leaf of leaves) {
      const owner = stores.get(owners?.[leaf] ?? store.id) ?? store;
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), leaf]);
    }
    for (const [owner, ofOwner] of byOwner) {
      const current = new Set(snapshot.stores[owner.id]?.leaves ?? []);
      const paths = new Set(ofOwner.map(RepoReader.pathOfKey));
      await settleTicks(owner, (entries) => {
        if (all && !on) {
          return [];
        }
        const kept = entries.filter((entry) => {
          const key = keyOfEntry(entry) ?? "";
          return !ofOwner.includes(key) && (on || current.has(key) || !paths.has(RepoReader.pathOfKey(key)));
        });
        return on ? [...kept, ...ofOwner] : kept;
      });
    }
    const after = (await reviewPage.snapshots.fresh(store.id)).stores[store.id];
    return done(200, { ticked: on ? leaves.length : 0, total: after?.leaves?.length ?? leaves.length });
  })();

/**
 * the page's actions on its review's own state - only ever over the socket.
 * What each changes comes back as the diff it makes, before its answer.
 * Undefined for an action that is a route of handlePost's
 */
const liveAction = (action: string, store: ReviewStore | undefined, args: Record<string, unknown>): Promise<ActionResult> | undefined => {
  if (!["tick", "judge", "ticked-sides", "note-say", "note-close"].includes(action)) {
    return undefined;
  }
  if (store === undefined) {
    return Promise.resolve(done(404, { error: "unknown review" }));
  }
  // ticking: `keys` on or off - on reads again one changed since, as of now
  // - or `all` of the review's rows (off: every tick it has)
  if (action === "tick") {
    const on = args.on === true;
    return (async () => {
      // whether its reading is kept by its leaves is the snapshot's to say
      if (!halfSeen.has(store.id)) {
        await reviewPage.snapshots.fresh(store.id).catch(() => undefined);
      }
      if (readSeen.has(store.id)) {
        return tickLeaves(store, on, args.all === true, Array.isArray(args.keys) ? args.keys.filter((key): key is string => typeof key === "string") : []);
      }
      const rows = args.all === true ? ((await reviewPage.snapshots.fresh()).stores[store.id]?.rows ?? []) : [];
      const keys = new Set(Array.isArray(args.keys) ? args.keys.filter((key): key is string => typeof key === "string") : on ? rows : []);
      await settleTicks(store, (entries) => {
        if (args.all === true && !on) {
          return [];
        }
        const kept = entries.filter((entry) => !keys.has(keyOfEntry(entry) ?? ""));
        return on ? [...kept, ...keys] : kept;
      });
      return done(200, { ticked: on ? keys.size : 0, total: rows.length || keys.size });
    })();
  }
  // the ticks judged by a snapshot not done yet - one under way since the
  // last write, else the next - before the page first draws
  if (action === "judge") {
    return reviewPage.snapshots.fresh(undefined, 0).then(
      () => done(200),
      () => done(200),
    );
  }
  // what a tick was of, both sides - the id is the one its mark says
  if (action === "ticked-sides") {
    // every PR at once's half leaves were ticked in their own PRs
    const id = String(args.id ?? "");
    const sides = store.readTicked(id) ?? reviewPage.stores().map((each) => each.readTicked(id)).find((each) => each !== undefined);
    return Promise.resolve(sides === undefined ? done(404, { error: "not kept" }) : done(200, sides));
  }
  const notes = store.notesNow();
  if (notes === undefined) {
    // being written by an agent this instant: asked again, it lands
    return Promise.resolve(done(503, { error: "the notes are being written - try again" }));
  }
  const path = String(args.path ?? "");
  const line = Number(args.line);
  if (path === "" || !Number.isInteger(line)) {
    return Promise.resolve(done(400, { error: "a note needs a file and a line" }));
  }
  const forPath = notes[path] ?? [];
  const note = forPath.find((each) => each.line === line);
  // the reviewer says something on a line: a thread of its own, or the next
  // word of one. Said twice - an answer lost on the way, sent again - is said once
  if (action === "note-say") {
    const text = String(args.text ?? "");
    const commit = typeof args.commit === "string" ? args.commit : undefined;
    const said: NoteMessage & { commit?: string } = { from: "reviewer", text, ...(commit === undefined ? {} : { commit }) };
    const last = note?.messages?.at(-1);
    if (text.trim() === "" || (last?.from === "reviewer" && last.text === text)) {
      return Promise.resolve(done(200));
    }
    // sent to a named agent, to whichever agent claims it first (""), or to
    // no agent at all: either way no claim of before stands. Not said, it
    // goes where it went
    const to = args.to === "" || args.to === noAgent || validAgentName(args.to) ? args.to : undefined;
    if (to !== undefined) {
      dropClaim(dirname(store.notesFile), path, line);
    }
    const sentTo = (thread: Note): Note => {
      if (to === undefined) {
        return thread;
      }
      const { to: _was, ...rest } = thread;
      return to === "" ? rest : { ...rest, to };
    };
    notes[path] =
      note === undefined ?
        [...forPath, sentTo({ line, messages: [said] })].sort((left, right) => (left.line ?? 0) - (right.line ?? 0))
      : forPath.map((each) => (each === note ? sentTo({ ...each, messages: [...(each.messages ?? []), said] }) : each));
  } else {
    // closed - resolved, whoever spoke last - until something is said after
    if (note === undefined) {
      return Promise.resolve(done(200));
    }
    const { closedThrough: _was, ...rest } = note;
    notes[path] = forPath.map((each) => (each === note ? (args.closed === true ? { ...rest, closedThrough: (note.messages ?? []).length } : rest) : each));
  }
  store.writeNotes(notes);
  return Promise.resolve(done(200));
};

/* ---- the checkout, its PRs and their review edits, as the page's state ----
   worked out off the main thread (repoSnapshots.ts) whenever git says
   anything moved (gitWatch.ts), a page comes or reads another PR, the page
   does something that moves them, and every second while a page is open -
   the floor under the watch, and what follows the working tree. Each part
   is set as it is now, and goes to the pages only where it changed */

let prsFrom = "";
let prsAt = 0;

/** what a snapshot says, set as the pages' state */
const publishRepo = (snapshot: RepoSnapshot): void => {
  // mid-rebase there is no checkout to speak of: the last one stands
  if (snapshot.checkout !== null) {
    liveHub.setPage("checkout", snapshot.checkout);
  }
  // by where the commit bar reads each - a set saved again is one change
  liveHub.setPage("holds", Object.fromEntries(snapshot.holds.map((held: HeldNow, at) => [heldKey(held.branch, held.anchor), { ...held, at }])));
  liveHub.setPage("stale", snapshot.stale);
  liveHub.setPage("unpushed", snapshot.unpushed);
  liveHub.setPage("pushes", snapshot.pushes);
  // every PR's notes and threads are read for it: when git moved, else every
  // few seconds, for notes and comments written meanwhile
  const prsKey = JSON.stringify([snapshot.heads, Object.values(snapshot.stores).map((store) => store.progress)]);
  if (prsKey !== prsFrom || Date.now() - prsAt > 3_000) {
    prsFrom = prsKey;
    prsAt = Date.now();
    liveHub.setPage("prs", reviewPage.stackSummary(snapshot));
  }
  liveHub.setPage("rewrites", { ...snapshot.rewrites, ...reviewPage.rewritesNow() });
  for (const id of liveHub.watched()) {
    const stops = snapshot.stores[id]?.stops;
    if (stops !== undefined) {
      liveHub.setReview(id, "stops", stops === null ? null : { order: stops.map((stop) => stop.key), byKey: Object.fromEntries(stops.map((stop) => [stop.key, stop])) });
    }
  }
};

/** how many times kept edits were carried: a snapshot begun before one
    shows them where they were */
let carries = 0;

/** the repo read again, and published: edits left on a commit rewritten
    anywhere carried onto what it became first, so no page ever sees them
    left behind - only a real clash leaves them */
const followRepo = async (): Promise<void> => {
  reviewPage.snapshots.want(liveHub.watched());
  const carriesBefore = carries;
  let snapshot = await reviewPage.snapshots.refresh();
  if (carries !== carriesBefore) {
    snapshot = await reviewPage.snapshots.refresh();
  }
  if (!snapshot.mid && snapshot.holds.some((held) => held.stranded?.rewrittenAs !== undefined && held.stranded.clash.length === 0)) {
    if (reviewPage.carryStranded(new Map(Object.entries(snapshot.rewrites)))) {
      snapshot = await reviewPage.snapshots.refresh();
    }
  }
  publishPage();
  publishRepo(snapshot);
};

let syncRunning: Promise<void> | undefined;
let syncQueued: Promise<void> | undefined;

/** followRepo, one at a time: asked while one runs, the one after it - what
    the asker wants seen may have happened after the running one looked */
const syncRepo = (): Promise<void> => {
  if (syncRunning === undefined) {
    syncRunning = followRepo()
      .catch((error: unknown) => {
        console.error(`  reading the checkout failed: ${(error as Error).message.split("\n")[0]}`);
      })
      .finally(() => {
        syncRunning = undefined;
      });
    return syncRunning;
  }
  syncQueued ??= syncRunning.then(() => {
    syncQueued = undefined;
    return syncRepo();
  });
  return syncQueued;
};

watchGit(reviewPage.repo, (changed) => {
  // a branch moved: edits kept on a commit it rewrote go with it now, before
  // anything is worked out or any page is told - what they became is plain
  // from the commit's author, date and subject; anything less plain waits
  // for the snapshot, which matched it as the branch moved
  if (changed.size === 0 || [...changed].some((name) => name.startsWith("refs/heads/") || name === "packed-refs")) {
    if (reviewPage.carryStranded(new Map(Object.entries(reviewPage.snapshots.latest?.rewrites ?? {})))) {
      carries += 1;
    }
  }
  // a branch come or gone: the stack may have changed (see followEvery)
  branchesMayHaveMoved(changed);
  void syncRepo();
});
liveHub.onWatch(() => void syncRepo());
setInterval(() => {
  if (liveHub.open) {
    void syncRepo();
  }
}, 1_000).unref();

/** each review's reading order, and what it is read from, followed - see
    liveReviews.ts */
const liveReviews = new LiveReviews(liveHub, reviewPage.repo, {
  built: (id) => reviewPage.builtReview(id),
  now: async (id) => {
    const snapshot = await reviewPage.snapshots.fresh(id);
    const at = snapshot.stores[id];
    return at === undefined ? undefined : { editable: snapshot.editable.reviewId === id, scope: at.scope, stops: at.stops ?? null };
  },
  shaOnDisk: (path) => reviewPage.fileState([path])[path],
  onDisk: (id, path) => reviewPage.fileContent(path, reviewPage.store(id)?.baseSha ?? "HEAD"),
  atBase: (id, path, from, onDisk) => {
    const store = reviewPage.store(id);
    if (store === undefined) {
      throw new Error("unknown review");
    }
    reviewPage.resolveInRepo(path);
    return reviewPage.before(store, path, from, onDisk);
  },
  ofStop: (stop, files) => reviewPage.stopSides(stop, files),
  following: () => reviewPage.following(),
  heads: async () => {
    const snapshot = await reviewPage.snapshots.fresh();
    return { mid: snapshot.mid, heads: snapshot.heads, stores: snapshot.stores };
  },
  forkBase: (baseRef, head) => forkBaseOf(reviewPage.repo, baseRef, head),
  rewritten: (was, now) => reviewPage.rewritten(was.base, was.head, now.base, now.head),
  remapAfterMove: (replaced) => reviewPage.remapAfterMove(replaced),
  movedTo: (id, base, head) => reviewPage.movedTo(id, base, head),
  rawDiff: (base, head) => {
    // each file the range changes, by where it ends up: what it was and is
    // (blob ids, no abbreviation), and where from, for a rename
    const raw = gitOut(reviewPage.repo, "diff", "--raw", "-M", "--no-abbrev", "-z", base, head) ?? "";
    const fields = raw.split("\0");
    const files = new Map<string, string>();
    for (let at = 0; at < fields.length - 1; ) {
      const [, , before, after, status = ""] = (fields[at] ?? "").split(" ");
      const letter = status.charAt(0);
      const renamed = letter === "R" || letter === "C";
      const from = renamed ? fields[at + 1] : undefined;
      const path = renamed ? fields[at + 2] : fields[at + 1];
      at += renamed ? 3 : 2;
      if (path !== undefined) {
        files.set(path, `${letter} ${before ?? ""} ${after ?? ""} ${from ?? ""}`);
      }
    }
    return files;
  },
  why: (id) => {
    const head = reviewPage.store(id)?.head;
    return gitOut(reviewPage.repo, "reflog", "-1", "--format=%gs", head === undefined ? "HEAD" : `refs/heads/${head}`) ?? "";
  },
  nameOf: (sha) => nameOfCommit(reviewPage.repo, sha),
});
liveHub.onWatching = (reviews) => liveReviews.watch(reviews);
let following: Promise<void> | undefined;
let followQueued: Promise<void> | undefined;

/** liveReviews.follow, one at a time: asked while one runs, the one after
    it - what the asker wants followed may have happened after the running
    one looked */
const followReviews = (): Promise<void> => {
  if (following === undefined) {
    following = liveReviews
      .follow()
      .catch((error: unknown) => {
        console.error(`  following the reviews failed: ${(error as Error).message.split("\n")[0]}`);
      })
      .finally(() => {
        following = undefined;
      });
    return following;
  }
  followQueued ??= following.then(() => {
    followQueued = undefined;
    return followReviews();
  });
  return followQueued;
};
setInterval(() => {
  if (following === undefined) {
    void followReviews();
  }
}, 1_000).unref();

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const path = url.pathname;
  const store = reviewPage.store(url.searchParams.get("review"));

  // /state is polled every couple of seconds, and monaco is dozens of asset
  // requests; logging them buries everything else
  if (!["/state", "/favicon.ico"].includes(path) && !path.startsWith("/vs/") && !path.startsWith("/mermaid/")) {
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
      // longer exists: it takes the new one from its socket and tries again
      respondJson(response, 403, { error: "stale token", staleToken: true });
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

// the page's one socket: the state, and its diffs, one way; actions the other
server.on("upgrade", (request, socket) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname !== "/live") {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }
  const live = acceptSocket(request, socket, request.headers.host ?? "");
  if (live !== undefined) {
    pageConnected();
    live.onClose(pageGone);
    liveHub.join(live, (url.searchParams.get("reviews") ?? "").split(",").filter((id) => id !== ""));
  }
});

// edits made in the checkout while it is on a PR's review edits are folded
// into them as they settle
setInterval(() => reviewPage.foldCheckout(), 1_000).unref();

// the first snapshot straight away: the first page load shouldn't wait for it
void syncRepo();

actionsRound();
setInterval(actionsRound, options.actionsEvery * 1_000).unref();

// the stack is followed as PRs join it or leave: read again as a branch
// comes or goes here, or GitHub says a PR of it was pushed, merged or
// closed - and every few minutes whatever happens, for what nothing says
const followEvery = reviewPage.followEveryMs();
if (followEvery !== undefined) {
  setInterval(() => void reviewPage.followStack(), followEvery).unref();
}

/* GitHub telling the server when a PR an open page reads changes - see
   prEvents.ts. The PR's comments and checks are read again when it says so,
   and its CI outputs with them as a check suite finishes. While it does,
   github.live beside the PR's github.json says so, and prComments.ts leaves
   that PR alone */
const prOfStores = new Map<string, { pr: number | undefined; at: number }>();
const prOfStore = async (store: ReviewStore): Promise<number | undefined> => {
  if (/^\d+$/.test(store.key)) {
    return Number(store.key);
  }
  const known = prOfStores.get(store.id);
  // a branch with no PR yet may have one later: asked again now and then
  if (known !== undefined && (known.pr !== undefined || Date.now() - known.at < 10 * 60_000)) {
    return known.pr;
  }
  const pr = store.readGithub()?.pr ?? (store.head === undefined ? undefined : await prForBranchLater(reviewPage.repo, store.head));
  prOfStores.set(store.id, { pr, at: Date.now() });
  return pr;
};

/** each PR listened to, by number: the review it is */
const listenedTo = new Map<number, ReviewStore>();
/** when each review's PR was last read, and its read waiting or running */
const prReads = new Map<string, { at: number; timer?: ReturnType<typeof setTimeout>; running?: Promise<void>; again?: boolean }>();

const readPr = async (store: ReviewStore, pr: number): Promise<void> => {
  const read = prReads.get(store.id) ?? { at: 0 };
  prReads.set(store.id, read);
  if (read.running !== undefined) {
    read.again = true;
    return;
  }
  // tried, whether or not it comes back: a failing read waits its turn too
  read.at = Date.now();
  read.running = fetchPrCommentsLater(reviewPage.repo, pr)
    .then((fresh) => {
      store.writeGithub(fresh);
    })
    .catch((error: unknown) => {
      console.error(`  #${pr}: reading it off GitHub failed: ${(error as Error).message.split("\n")[0]}`);
    })
    .finally(() => {
      read.running = undefined;
      if (read.again === true) {
        read.again = false;
        void readPr(store, pr);
      }
    });
  await read.running;
};

/** a PR read again in a moment: what GitHub says comes in bursts - a push
    and its checks, a review and its comments */
const readPrSoon = (store: ReviewStore, pr: number, inMs = 1_000): void => {
  const read = prReads.get(store.id) ?? { at: 0 };
  prReads.set(store.id, read);
  clearTimeout(read.timer);
  read.timer = setTimeout(() => void readPr(store, pr), inMs);
  read.timer.unref();
};

let stackTimers: ReturnType<typeof setTimeout>[] = [];
/** the stack read again in a moment, and once more a minute on: a PR is
    opened a moment after its branch is pushed */
const stackMayHaveMoved = (): void => {
  if (followEvery === undefined) {
    return;
  }
  for (const timer of stackTimers) {
    clearTimeout(timer);
  }
  stackTimers = [3_000, 60_000].map((inMs) => setTimeout(() => void reviewPage.followStack(), inMs).unref());
};

/** the branches here and as last fetched or pushed, by name: one coming or
    going may be the stack changing, a commit moving one isn't */
const branchNamesNow = (): string => gitOut(reviewPage.repo, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes") ?? "";
let branchNames = followEvery === undefined ? "" : branchNamesNow();
const branchesMayHaveMoved = (changed: Set<string>): void => {
  if (followEvery === undefined) {
    return;
  }
  if (changed.size > 0 && ![...changed].some((name) => name.startsWith("refs/heads/") || name.startsWith("refs/remotes/") || name === "packed-refs")) {
    return;
  }
  const now = branchNamesNow();
  if (now !== branchNames) {
    branchNames = now;
    stackMayHaveMoved();
  }
};

const prStreams = new PrStreams(
  reviewPage.repo,
  async () => (await repoSlugLater(reviewPage.repo)).url,
  (pr: number, what: PrHappening) => {
    const store = listenedTo.get(pr);
    if (store === undefined) {
      return;
    }
    readPrSoon(store, pr);
    if (what === "attached") {
      // github.live now, not at the next round
      listenNow();
    }
    if (what === "head") {
      // a push's checks are queued a moment after it
      setTimeout(() => readPrSoon(store, pr, 0), 20_000).unref();
    }
    if (what === "head" || what === "checks") {
      void readActionOutputs([store]);
    }
    if (what === "head" || what === "state") {
      stackMayHaveMoved();
    }
  },
);

/** what no event says - a thread resolved, a comment edited - read now and
    then all the same */
const quietReadMs = 10 * 60_000;

const listenToWhatPagesRead = async (): Promise<void> => {
  const watched = liveHub.watched();
  const wanted: number[] = [];
  for (const store of reviewPage.stores()) {
    if (!watched.has(store.id)) {
      continue;
    }
    const pr = await prOfStore(store);
    if (pr !== undefined) {
      listenedTo.set(pr, store);
      wanted.push(pr);
    }
  }
  prStreams.want(wanted);
  for (const [pr, store] of listenedTo) {
    const liveFile = join(dirname(store.githubFile), "github.live");
    if (prStreams.live(pr)) {
      if (!existsSync(liveFile) || Date.now() - statSync(liveFile).mtimeMs > 60_000) {
        writeFileSync(liveFile, `${new Date().toISOString()}\n`, "utf8");
      }
      if (Date.now() - (prReads.get(store.id)?.at ?? 0) > quietReadMs) {
        readPrSoon(store, pr, 0);
      }
    } else if (existsSync(liveFile)) {
      rmSync(liveFile, { force: true });
    }
  }
};
let listening: Promise<void> | undefined;
const listenNow = (): void => {
  listening ??= listenToWhatPagesRead()
    .catch((error: unknown) => {
      console.error(`  listening to GitHub failed: ${(error as Error).message.split("\n")[0]}`);
    })
    .finally(() => {
      listening = undefined;
    });
};
liveHub.onWatch(listenNow);
setInterval(listenNow, 5_000).unref();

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
