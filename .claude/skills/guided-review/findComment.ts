#!/usr/bin/env node
/* Finds a comment from a link to it, as a user pastes one, or from its id:
 *
 *   node findComment.ts '<link>'        e.g. 'http://127.0.0.1:60462/?review=p6&comment=n-k3j9x0a2qz'
 *   node findComment.ts '<link or id>' --html <review.html>
 *   node findComment.ts '<link or id>' --json
 *
 * The server the link points at is asked first, and it knows every review
 * it serves. When that server isn't running, --html names the review's page:
 * its stores sit beside it. Prints where the comment is (file, line and
 * review), the whole thread, whose turn it is, and how to answer it.
 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { type FoundComment, findInStore, storesBeside } from "./commentLookup.ts";
import { noAgent } from "./src/ReviewPayload.ts";

type Found = FoundComment & { review?: string; label?: string; notesFile?: string; html?: string };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { html: { type: "string" }, json: { type: "boolean" } },
});
const [asked] = positionals;
if (asked === undefined) {
  console.log("findComment.ts '<link to a comment, or its id>' [--html <review.html>] [--json]");
  process.exit(1);
}

let id = asked;
let origin: string | undefined;
if (/^https?:\/\//.test(asked)) {
  const url = new URL(asked);
  id = url.searchParams.get("comment") ?? "";
  origin = url.origin;
}
if (id === "") {
  console.log("That link names no comment: it has no comment=<id> in it.");
  process.exit(1);
}

/** the server the link is to: what it found, nothing (it answered, without
    it), or down */
const askServer = async (): Promise<Found | "none" | "down"> => {
  if (origin === undefined) {
    return "down";
  }
  try {
    const response = await fetch(`${origin}/comment?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(3_000) });
    return response.ok ? ((await response.json()) as Found) : "none";
  } catch {
    return "down";
  }
};

const fromServer = await askServer();
let found: Found | undefined = typeof fromServer === "object" ? fromServer : undefined;
if (found === undefined && values.html !== undefined) {
  const html = resolve(values.html);
  for (const store of storesBeside(dirname(html))) {
    const inStore = findInStore(store, id);
    if (inStore !== undefined) {
      found = { ...inStore, notesFile: join(store, "notes.json"), html };
      break;
    }
  }
}
if (found === undefined) {
  console.log(
    values.html !== undefined ? `No comment ${id} in the reviews beside ${values.html}${fromServer === "none" ? `, nor at ${origin}` : ""}.`
    : fromServer === "none" ? `The server at ${origin} has no comment ${id}. If the review was served from somewhere else, pass --html <its page>.`
    : `${origin === undefined ? "A bare id names no server" : `The server at ${origin} isn't answering`}: pass --html <the review's page>, whose stores sit beside it.`,
  );
  process.exit(1);
}

if (values.json === true) {
  console.log(JSON.stringify(found, null, 2));
  process.exit(0);
}

const indented = (text: string): string =>
  text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
const review = `${found.label ?? found.review ?? found.reviewId}`;
const where = found.line === undefined || found.line === 0 ? `${found.path} (the whole file)` : `${found.path}, line ${found.line}`;
const out: string[] = [];

if (found.kind === "note") {
  const { note } = found;
  const messages = note.messages ?? (note.text === undefined ? [] : [{ from: "reviewer", text: note.text }]);
  const notesFile = found.notesFile ?? join(found.store, "notes.json");
  out.push(`Comment ${id}: ${found.message === undefined ? "" : "a message in "}a thread of review notes on ${where}.`);
  out.push(`Review ${review}. Its notes are in ${notesFile}.`, "");
  messages.forEach((message, index) => {
    const who = message.from === "agent" ? `agent${message.agent === undefined ? "" : ` ${message.agent}`}` : "reviewer";
    out.push(`${index === found.message ? "→ " : "  "}${who}${message.asking === true ? " (asking)" : ""}:`, indented(message.text ?? ""));
  });
  const last = messages.at(-1);
  out.push(
    "",
    (note.closedThrough ?? -1) >= messages.length ? "The reviewer closed this thread."
    : note.to === noAgent ? "The reviewer kept this thread to themselves (sent to no agent)."
    : last?.from === "agent" ? "An agent spoke last."
    : `The reviewer spoke last, so it's waiting on ${note.to === undefined ? "an agent" : note.to}.`,
    "To answer on it:",
    `  node ${join(dirname(fileURLToPath(import.meta.url)), "reply.ts")} --notes ${notesFile} --path ${found.path} --line ${found.line} --text '…'`,
  );
} else {
  const { thread } = found;
  out.push(
    `Comment ${id}: a GitHub thread on ${where}${found.pr === undefined ? "" : ` (PR #${found.pr})`}${thread.resolved === true ? ", resolved" : ""}${thread.outdated === true ? ", outdated" : ""}.`,
    `Review ${review}. It was read from GitHub into ${join(found.store, "github.json")}.`,
    "",
  );
  for (const comment of thread.comments ?? []) {
    out.push(`  ${comment.author ?? "someone"}:`, indented(comment.body ?? ""));
  }
  out.push("", `On GitHub: ${thread.url ?? "(no link)"}`);
}
console.log(out.join("\n"));
