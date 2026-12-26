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
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { type ActionResult, LiveHub } from "./liveHub.ts";
import { acceptSocket } from "./liveSocket.ts";
import { watchGit } from "./gitWatch.ts";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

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

/** the slice of a review's payload this server reads */
type PayloadSlice = {
  groups: { commit?: string; live?: boolean; items: { path: string }[] }[];
  leftOut?: string[];
  images?: Record<string, { block: string }>;
};

import { forkBaseOf } from "./forkPoint.ts";
import { gitOut, type HeldNow, RepoReader, sha256, type ShellReview } from "./repoRead.ts";
import { type RepoSnapshot, RepoSnapshots } from "./repoSnapshots.ts";
import { ActionOutputReader } from "./actionOutputs.ts";
import { requireInstalled } from "./installed.ts";
import { commentOnPr, fetchPrComments, replyToThread } from "./github.ts";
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
import { type EditIndex, heldKey, type PushState, type RebuildProgress, type RebuildRecipe, type ReviewStop, stagedRef, uncommittedRef, workingRef } from "./src/ReviewPayload.ts";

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
    this.#seen = flatten(this.readNotes());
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
      this.#github = { stamp, read: undefined };
      return undefined;
    }
    try {
      this.#github = { stamp, read: JSON.parse(raw) as GithubReview };
      return this.#github.read;
    } catch {
      // written while being read, like the notes - the next poll gets it whole
      return undefined;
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

/** in a page's client only once it fetches the reviews it doesn't carry
    (src/payload.ts loadReview): the url it ticks a whole one with, a string
    any bundling keeps */
const fetchingClientMark = "/ticks-all?review=";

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
        store.baseSha = review.baseSha ?? store.baseSha;
        store.headSha = review.headSha;
        store.baseRef = review.baseRef;
        store.head = review.head;
      }
    }
    // what each review's build says about its rows is read off the main
    // thread, by the reader in the worker - the main thread parses no payload
    const readerShell = {
      html: this.html,
      reviews: this.#reviews,
      ...(this.#edits === undefined ? {} : { edits: this.#edits }),
      follows: this.#recipe !== undefined && this.#recipe.follow !== false,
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

  /**
   * the branch or its base has moved since the page was built - a commit, a
   * rebase, an amend, merging the base in: build the review again, the same
   * way it was first built, so that everything worked out from them (sides,
   * counts, moved code, renames, images) is as a fresh build would make it.
   * Notes and ticks are the review's own files, kept by its pinned id. The
   * page notices the new build on its next poll and takes it in
   */
  maybeRebuild(store: ReviewStore, snapshot: RepoSnapshot): void {
    const recipe = this.#recipe;
    if (recipe === undefined || recipe.follow === false || store.rebuilding || store.headSha === undefined || snapshot.mid) {
      return;
    }
    const at = snapshot.stores[store.id];
    if (at === undefined) {
      return;
    }
    const head = at.headNow ?? undefined;
    const base = at.baseNow;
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
      this.#rewrote(replaced);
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
    // the page's blocks are indexed once per build of it (#indexed): a
    // switch asks for one, and the page whole is tens of megabytes
    const { text, blocks } = this.#indexed();
    const raw = (id: string): string | undefined => {
      const range = blocks.get(id);
      return range === undefined ? undefined : text.slice(text.indexOf(">", range.start) + 1, range.end - "</script>".length);
    };
    const payload = raw(review.block);
    if (payload === undefined) {
      return undefined;
    }
    const imageRefs = (JSON.parse(payload) as { images?: Record<string, { block: string }> }).images ?? {};
    const images: Record<string, string> = {};
    for (const { block } of Object.values(imageRefs)) {
      const content = block === "" ? undefined : raw(block);
      if (content !== undefined) {
        images[block] = content;
      }
    }
    return { review, payload, images };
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
  maybeRebuildStack(snapshot: RepoSnapshot): void {
    const recipe = this.#recipe;
    if (recipe?.kind !== "stack" || this.#stackRebuilding || snapshot.mid) {
      return;
    }
    this.#refreshShell();
    const heads = new Map(Object.entries(snapshot.heads));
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
    this.#rewrote(replaced);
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
    this.#afterMove(plan.replaced);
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
    this.#afterMove(plan.replaced);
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
    const opening = text.includes(fetchingClientMark) ? this.#openingReview(asked) : undefined;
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

  /** ticks every row of a review, or none - from the stack bar, for a PR not
      in view, whose rows the page doesn't hold */
  tickAll(store: ReviewStore, on: boolean, snapshot: RepoSnapshot): { ticked: number; total: number } {
    const rows = snapshot.stores[store.id]?.rows ?? [];
    store.writeTicks(on ? rows : []);
    return { ticked: on ? rows.length : 0, total: rows.length };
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
    const ticks = { ticked: store.readTicks(), fresh: !existsSync(store.ticksFile) };
    if (query.get("scope") !== "1") {
      respondJson(response, 200, ticks);
      return;
    }
    // asked by the stack bar of a page from before GET /stack: the files it
    // covers now, and which of its ticked rows changed since
    answerLater(response, async () => {
      const at = (await reviewPage.snapshots.fresh(undefined, 3_000)).stores[store.id];
      respondJson(response, 200, { ...ticks, scope: at?.scope ?? null, changed: at?.changed ?? [] });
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
  if (["/save", "/held/save", "/held/commit", "/held/discard", "/restack", "/ticks", "/ticks-all"].includes(path)) {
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
  if (path === "/ticks-all") {
    answerLater(response, async () => {
      respondJson(response, 200, reviewPage.tickAll(store, body.on === true, await reviewPage.snapshots.fresh()));
      reviewPage.snapshots.invalidate();
    });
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
    // since the page was built, which starts a rebuild. What git says is the
    // snapshot's (repoSnapshots.ts), worked out off this thread
    answerLater(response, async () => {
      const snapshot = await reviewPage.snapshots.fresh(store.id);
      reviewPage.maybeRebuild(store, snapshot);
      reviewPage.maybeRebuildStack(snapshot);
      const at = snapshot.stores[store.id];
      if (at !== undefined) {
        store.announceScope(at.news);
      }
      const editableNow = store.id === snapshot.editable.reviewId;
      const github = store.readGithub() ?? null;
      const actions = actionOutputs.get(store.id) ?? null;
      respondJson(response, 200, {
        notes: store.readNotes(),
        ticked: store.readTicks(),
        // the PR's comments and what its CI said, where the page doesn't
        // have them as they are already - they are big, and seldom change
        ...(body.githubAt === undefined || body.githubAt !== (github?.fetchedAt ?? null) ? { github } : {}),
        ...(body.actionsAt === undefined || body.actionsAt !== (actions?.fetchedAt ?? null) ? { actions } : {}),
        files: editableNow ? reviewPage.fileState((body.paths as string[]) ?? []) : {},
        // a rebuild under way, PR by PR
        rebuild: reviewPage.rebuildProgress(store),
        // what the page now being served was built at - a page built at
        // something else takes the new build in
        build: {
          baseSha: store.baseSha,
          headSha: store.headSha ?? null,
          rebuilding: store.rebuilding,
          movedBecause: store.movedBecause,
          failure: store.failure,
        },
        // the files the scope covers now - the page adds any that came into
        // it since the review was written
        scope: at?.scope ?? null,
      });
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
          reviewPage.before(store, file, from, editable())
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
    const onDisk = editable();
    for (const file of files) {
      try {
        reviewPage.resolveInRepo(file.path);
        result[file.path] = reviewPage.before(store, file.path, file.from, onDisk);
      } catch {
        // outside the repo: not this review's file to read
      }
    }
    respondJson(response, 200, { base: store.baseSha, files: result });
    return;
  }
  if (path === "/file") {
    if (!editable()) {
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
  void syncRepo();
});
liveHub.onWatch(() => void syncRepo());
setInterval(() => {
  if (liveHub.open) {
    void syncRepo();
  }
}, 1_000).unref();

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
