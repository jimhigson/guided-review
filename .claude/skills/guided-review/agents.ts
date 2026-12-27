/* Several agents on one review: who is listening, and whose each thread is.
 *
 * An agent that names itself (`awaitNotes.ts --as <name>`) is listed in
 * `<store>/listening/<name>.json` - its process while it waits, and when it
 * last did - which the server reads to offer it in each note's picker.
 *
 * A thread is for the agent the reviewer sent it to (the note's `to`, in
 * notes.json), or else for the first named agent to claim it: a file in
 * `<store>/claims/`, made whole and linked into place, so of two agents
 * hearing the same note at the same instant exactly one has it. Whoever has
 * a thread hears what the reviewer says next on it, until they send it to
 * someone else.
 */

import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** what an agent that didn't name itself claims a thread as - one more
    agent, first come first served, whose claims the page doesn't name: a
    review with one unnamed agent reads as it always did */
export const unnamedAgent = "agent";

/** an agent's name, as it goes in a file name and the page */
export const validAgentName = (name: unknown): name is string => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name);

/** waiting for notes now; between two waits (handling what the last one
    brought, or stopped lately); or not seen for a while */
export type ListenerState = "listening" | "busy" | "away";

const busyForMs = 30 * 60_000;
const listedForMs = 24 * 60 * 60_000;

export const listeningDir = (storeDir: string): string => join(storeDir, "listening");
export const claimsDir = (storeDir: string): string => join(storeDir, "claims");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // there, but someone else's
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** written whole, then moved into place: never read half done */
const writeWhole = (file: string, text: string): void => {
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, text, "utf8");
  renameSync(part, file);
};

/** says the agent is waiting for notes - `pid` while it is, null once it
    stops (it is busy with what it was told, or done) */
export const sayListening = (storeDir: string, name: string, pid: number | null): void => {
  mkdirSync(listeningDir(storeDir), { recursive: true });
  writeWhole(join(listeningDir(storeDir), `${name}.json`), `${JSON.stringify({ name, pid, seen: Date.now() })}\n`);
};

/** the named agents on this review, as of now */
export const listenersOf = (storeDir: string): Record<string, ListenerState> => {
  let files: string[];
  try {
    files = readdirSync(listeningDir(storeDir)).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return {};
  }
  const listeners: Record<string, ListenerState> = {};
  for (const file of files) {
    try {
      const read = JSON.parse(readFileSync(join(listeningDir(storeDir), file), "utf8")) as { name?: unknown; pid?: unknown; seen?: unknown };
      if (!validAgentName(read.name)) {
        continue;
      }
      const age = Date.now() - (typeof read.seen === "number" ? read.seen : 0);
      const state: ListenerState | undefined =
        typeof read.pid === "number" && alive(read.pid) ? "listening"
        : age < busyForMs ? "busy"
        : age < listedForMs ? "away"
        : undefined;
      if (state !== undefined) {
        listeners[read.name] = state;
      }
    } catch {
      // not an agent's
    }
  }
  return listeners;
};

const claimFile = (storeDir: string, path: string, line: number): string =>
  join(claimsDir(storeDir), `${createHash("sha256").update(`${path}:${line}`).digest("hex").slice(0, 32)}.json`);

/** every claimed thread's agent, by `<path>:<line>` */
export const claimsOf = (storeDir: string): Map<string, string> => {
  const claims = new Map<string, string>();
  let files: string[];
  try {
    files = readdirSync(claimsDir(storeDir)).filter((file) => file.endsWith(".json"));
  } catch {
    return claims;
  }
  for (const file of files) {
    try {
      const read = JSON.parse(readFileSync(join(claimsDir(storeDir), file), "utf8")) as { path?: unknown; line?: unknown; name?: unknown };
      if (typeof read.path === "string" && typeof read.line === "number" && validAgentName(read.name)) {
        claims.set(`${read.path}:${read.line}`, read.name);
      }
    } catch {
      // not a claim
    }
  }
  return claims;
};

export const claimOf = (storeDir: string, path: string, line: number): string | undefined => {
  try {
    const read = JSON.parse(readFileSync(claimFile(storeDir, path, line), "utf8")) as { name?: unknown };
    return validAgentName(read.name) ? read.name : undefined;
  } catch {
    return undefined;
  }
};

/** the thread for `name`, unless another agent has it already: whoever has
    it, after. Linked into place whole, so exactly one of two at once wins */
export const claimThread = (storeDir: string, path: string, line: number, name: string): string => {
  const file = claimFile(storeDir, path, line);
  mkdirSync(claimsDir(storeDir), { recursive: true });
  const part = `${file}.${process.pid}.${Date.now()}.part`;
  writeFileSync(part, `${JSON.stringify({ path, line, name })}\n`, "utf8");
  try {
    linkSync(part, file);
    return name;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    return claimOf(storeDir, path, line) ?? name;
  } finally {
    unlinkSync(part);
  }
};

/** the reviewer sent the thread somewhere: no agent has it by claim now */
export const dropClaim = (storeDir: string, path: string, line: number): void => {
  try {
    unlinkSync(claimFile(storeDir, path, line));
  } catch {
    // none
  }
};
