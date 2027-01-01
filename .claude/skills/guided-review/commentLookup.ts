/* finding a comment by its id in a review's store: a thread of notes, by
   its own id or one of its messages', or a GitHub thread read into the
   store. Used by serve.ts's /comment and by findComment.ts, which an agent
   runs on a link to a comment pasted into its conversation */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export type StoredMessage = { id?: string; from?: string; text?: string; asking?: boolean; agent?: string; commit?: string };
export type StoredNote = { id?: string; line?: number; text?: string; messages?: StoredMessage[]; closedThrough?: number; to?: string };
export type StoredGithubThread = {
  id: string;
  path: string;
  line?: number;
  resolved?: boolean;
  outdated?: boolean;
  url?: string;
  comments?: { author?: string; body?: string; url?: string }[];
};

export type FoundComment =
  | { kind: "note"; id: string; store: string; reviewId: string; path: string; line: number; message?: number; note: StoredNote }
  | { kind: "github"; id: string; store: string; reviewId: string; path: string; line?: number; pr?: number; thread: StoredGithubThread };

const readJson = (file: string): unknown => {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : undefined;
  } catch {
    return undefined;
  }
};

/** the comment with this id in one store (a review's directory), if it is there */
export const findInStore = (store: string, id: string): FoundComment | undefined => {
  const reviewId = basename(store);
  const notes = readJson(join(store, "notes.json"));
  if (notes !== null && typeof notes === "object") {
    for (const [path, forPath] of Object.entries(notes as Record<string, unknown>)) {
      for (const note of Array.isArray(forPath) ? (forPath as StoredNote[]) : []) {
        const message = (note.messages ?? []).findIndex((each) => each.id === id);
        if (note.id === id || message >= 0) {
          return { kind: "note", id, store, reviewId, path, line: note.line ?? 0, ...(message >= 0 ? { message } : {}), note };
        }
      }
    }
  }
  const github = readJson(join(store, "github.json")) as { pr?: number; threads?: StoredGithubThread[] } | undefined;
  const thread = (github?.threads ?? []).find((each) => each.id === id);
  return thread === undefined ? undefined : (
      { kind: "github", id, store, reviewId, path: thread.path, ...(thread.line === undefined ? {} : { line: thread.line }), ...(github?.pr === undefined ? {} : { pr: github.pr }), thread }
    );
};

/** the stores beside a page: the directories by it holding notes or GitHub threads */
export const storesBeside = (htmlDir: string): string[] =>
  existsSync(htmlDir) ?
    readdirSync(htmlDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(htmlDir, entry.name))
      .filter((dir) => existsSync(join(dir, "notes.json")) || existsSync(join(dir, "github.json")))
  : [];
