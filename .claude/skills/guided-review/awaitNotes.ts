#!/usr/bin/env node
/* Print each new reviewer note as it's written, for as long as this runs.
 *
 * Which mode to use depends on how the agent's host can wake it - SKILL.md's
 * "Keeping the notes channel open" sorts hosts into categories. Streaming,
 * it never exits on its own, for a host that wakes the agent on each line
 * of a running command (eg Claude Code's Monitor):
 *
 *   node awaitNotes.ts --notes <review>/notes.json
 *
 * Stop it once the review is done.
 *
 * For a host that wakes the agent only when a background command exits, or
 * not at all (so it waits in the foreground), --once waits for new notes,
 * prints them and exits, to be re-run after each:
 *
 *   node awaitNotes.ts --notes <review>/notes.json --once [--timeout <seconds>]
 *
 * What has been reported is kept in awaited.json beside notes.json, so a note
 * written while the agent was busy between two waits is still news to the
 * next one - which then returns straight away - rather than being taken as
 * already seen. --timeout gives up after that long with "no new notes", for a
 * terminal tool that kills long commands; the answer to that is to re-run.
 *
 * Several agents can listen on one review, each named with --as <name>:
 *
 *   node awaitNotes.ts --notes <review>/notes.json --as ed
 *
 * Each hears only its own threads: those the reviewer sent it, and those it
 * was first to claim of the ones sent to no one - then whatever the reviewer
 * says next on them (agents.ts). The page offers every named agent in each
 * note's picker. Unnamed, it is one more agent, claiming threads sent to no
 * one as the others do - but not offered in the picker, nor named on the page.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { claimOf, claimThread, sayListening, unnamedAgent, validAgentName } from "./agents.ts";
import { readShell, reviewOfNotes } from "./editPlace.ts";
import { noAgent, parseHeldKey } from "./src/ReviewPayload.ts";
import { requireInstalled } from "./installed.ts";

type NoteMessage = { from?: string; text?: string; commit?: string };
type Note = { line?: number; text?: string; messages?: NoteMessage[]; to?: string };
type Notes = Record<string, Note[]>;

const { values } = parseArgs({
  options: {
    notes: { type: "string" },
    once: { type: "boolean", default: false },
    timeout: { type: "string" },
    as: { type: "string" },
  },
});

if (values.notes === undefined || (values.as !== undefined && !validAgentName(values.as))) {
  console.log("awaitNotes.ts --notes <review>/notes.json [--as <name>] [--once [--timeout <seconds>]]");
  if (values.as !== undefined) {
    console.log("a name is letters, digits, '.', '_' and '-', up to 40 of them");
  }
  process.exit(1);
}

const notesFile = values.notes;
const once = values.once === true;
/** this agent's name, when several listen on the review */
const name = values.as;
const storeDir = dirname(resolve(notesFile));
/** what has already been reported, shared by every run of this agent on
    this review - each named agent keeps its own */
const awaitedFile = join(dirname(notesFile), name === undefined ? "awaited.json" : `awaited-${name}.json`);

/** undefined when the file was caught mid-write - read as empty, it would
    make every note in it look new the next time it reads whole */
const read = (): Notes | undefined => {
  if (!existsSync(notesFile)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(notesFile, "utf8")) as Notes;
  } catch {
    return undefined;
  }
};

/** the reviewer's side of each thread - your own replies must not wake you */
const flatten = (notes: Notes): Map<string, string> => {
  const said = (note: Note): string => {
    // a note is a thread; the single-text shape it started as is its first
    // message. Anything else is read as empty rather than crashing the wait
    const messages =
      Array.isArray(note.messages) ? note.messages
      : note.text === undefined ? []
      : [{ from: "reviewer", text: note.text }];
    return messages
      .filter((message) => message.from !== "agent")
      .map((message) => message.text ?? "")
      .join(" | ");
  };

  return new Map(
    Object.entries(notes).flatMap(([path, forPath]) =>
      forPath
        .filter((note) => note.line !== undefined)
        .map((note) => [`${path}:${note.line}`, said(note)] as const),
    ),
  );
};

/** what the reviewer was reading when they last spoke on a thread - a
    commit, or held edits - where the PR read whole says nothing */
/** a held key as a reader would say it: the PR, and the commit edited at */
const heldPlace = (key: string): string => {
  const named = parseHeldKey(key);
  return named?.anchor === undefined ? (named?.branch ?? key) : `${named.branch} at ${named.anchor.slice(0, 9)}`;
};

const readingAt = (notes: Notes, where: string): string => {
  const colon = where.lastIndexOf(":");
  const note = notes[where.slice(0, colon)]?.find((candidate) => candidate.line === Number(where.slice(colon + 1)));
  const commit = [...(Array.isArray(note?.messages) ? note.messages : [])]
    .reverse()
    .find((message) => message.from !== "agent")?.commit;
  return (
    commit === undefined ? ""
    : commit.startsWith("held:") ? ` (reading the review edits on ${heldPlace(commit)})`
    : ` (reading ${commit.length > 12 ? commit.slice(0, 9) : commit})`
  );
};

/** the page this review's store sits beside, for the commands to name */
const pageOf = (): string | undefined => {
  const storeDir = dirname(resolve(notesFile));
  const id = basename(storeDir);
  return readdirSync(dirname(storeDir))
    .filter((name) => name.endsWith(".html"))
    .map((name) => join(dirname(storeDir), name))
    .find((path) => readFileSync(path, "utf8").includes(`"reviewId":"${id}"`));
};

/** how to get the checkout where an edit for the note belongs - the commit
    the reviewer was reading when they wrote it */
const toEdit = (notes: Notes, where: string, html: string | undefined): string => {
  const colon = where.lastIndexOf(":");
  const note = notes[where.slice(0, colon)]?.find((candidate) => candidate.line === Number(where.slice(colon + 1)));
  const reading = [...(Array.isArray(note?.messages) ? note.messages : [])].reverse().find((message) => message.from !== "agent")?.commit;
  if (reading === "staged") {
    return "it was written reading what is staged, which isn't edited - edit the files as they are on disk";
  }
  if (reading?.startsWith("held:") === true) {
    const named = parseHeldKey(reading);
    return named?.anchor === undefined ?
        `git checkout --detach refs/guided-review/hold/${named?.branch ?? ""}`
      : `git checkout --detach refs/guided-review/edits/${named.branch}/${named.anchor}`;
  }
  if (reading !== undefined && reading !== "working" && reading !== "uncommitted") {
    return `git checkout --detach ${reading}`;
  }
  const review = html === undefined ? undefined : reviewOfNotes(readShell(html), notesFile, html);
  if (review?.aggregate === true) {
    return "it was written reading every PR at once - ask the reviewer which PR the edit belongs in";
  }
  return review?.head === undefined ?
      "edit the files in the checkout as they are"
    : `with ${review.head} checked out, edit its files as they are; otherwise git checkout --detach ${review.head}`;
};

/** what an earlier run already reported, if one has run on this review */
const readAwaited = (): Map<string, string> | undefined => {
  if (!existsSync(awaitedFile)) {
    return undefined;
  }
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(awaitedFile, "utf8")) as Record<string, string>));
  } catch {
    return undefined;
  }
};

const recordAwaited = (reported: Map<string, string>): void => {
  writeFileSync(awaitedFile, `${JSON.stringify(Object.fromEntries(reported), null, 2)}\n`, "utf8");
};

// a changed note counts as new: the reviewer edited it to say more. A thread
// the agent started on its own has nothing of theirs in it and is not news.
// A run picks up where the last one left off, so nothing written between
// two runs is missed - the first ever run starts from what's there now
let known = readAwaited() ?? flatten(read() ?? {});

/** a thread this agent is to hear: sent to it, or claimed first by it of
    those sent to no one in particular. One the reviewer sent to no agent is
    nobody's */
const isMine = (notes: Notes, where: string): boolean => {
  const colon = where.lastIndexOf(":");
  const path = where.slice(0, colon);
  const line = Number(where.slice(colon + 1));
  const me = name ?? unnamedAgent;
  const sentTo = notes[path]?.find((candidate) => candidate.line === line)?.to;
  if (sentTo === noAgent) {
    return false;
  }
  const to = sentTo ?? claimOf(storeDir, path, line);
  return (to ?? claimThread(storeDir, path, line, me)) === me;
};
const printFresh = (): void => {
  const notes = read();
  if (notes === undefined) {
    // the write that caught it half-done fires another event when it lands
    return;
  }
  const current = flatten(notes);
  const fresh = [...current].filter(([key, text]) => text !== "" && known.get(key) !== text && isMine(notes, key));
  known = current;
  recordAwaited(current);
  if (fresh.length === 0) {
    return;
  }
  console.log(`${fresh.length} new review note(s)${name === undefined ? "" : ` for ${name}`}:`);
  const html = pageOf();
  for (const [where, text] of fresh.sort(([left], [right]) => (left < right ? -1 : 1))) {
    console.log(`- ${where}${readingAt(notes, where)} — ${text}`);
    console.log(`  to edit for it: ${toEdit(notes, where, html)}`);
  }
  // said with every batch, so whoever is handed these knows how to answer
  // without going back to the skill's docs
  const skill = dirname(fileURLToPath(import.meta.url));
  const as = name === undefined ? "" : ` --as ${name}`;
  console.log(
    "edit with your usual tools, in the served checkout - an edit goes where the reviewer's own would from that row. " +
      "Checked out at a PR's commit (detached), everything you change - deletions and renames too - is folded within a " +
      "second or two into that PR's \"review edits\" commit after it, for the reviewer to commit or amend when they're " +
      "happy: don't commit, amend or check anything else out yourself, and leave the checkout where it is when done\n" +
      `answer each in its own thread - the text is markdown (\`code\`, **bold**, lists, links, fenced blocks):\n` +
      `  node ${join(skill, "reply.ts")} --notes ${notesFile}${as} --path <file> --line <n> --text '<markdown>'\n` +
      "having edited files for it, name every one - the reply lists them as links to each in the review:\n" +
      `  ... --html ${html ?? "<review.html>"} --repo <checkout> --edited <file> [--edited <file> ...]`,
  );
  if (once) {
    console.log(`re-run awaitNotes.ts --once${as} after handling these, or no further notes will reach you`);
    process.exit(0);
  }
};
// named, the page lists this agent: waiting while this runs, busy once it
// stops - the next run picks up from awaited-<name>.json all the same
if (name !== undefined) {
  sayListening(storeDir, name, process.pid);
  process.on("exit", () => sayListening(storeDir, name, null));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => process.exit(0));
  }
}

// anything written since the last run is news straight away
printFresh();
// chokidar only once the install is known to be whole (installed.ts)
requireInstalled(dirname(fileURLToPath(import.meta.url)));
const { default: chokidar } = await import("chokidar");
// a write is often a truncate and then the content: waiting for the file to
// settle means one event for the finished write, not one for the empty file
chokidar
  .watch(notesFile, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 } })
  .on("all", printFresh);

if (once && values.timeout !== undefined) {
  setTimeout(() => {
    console.log(`no new notes - re-run awaitNotes.ts --once${name === undefined ? "" : ` --as ${name}`} to keep listening`);
    process.exit(0);
  }, Number(values.timeout) * 1_000);
}
