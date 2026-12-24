/* every comment thread on a file, a chapter, a commit or a PR, and whose turn
   it is on each - so wherever the comments themselves are out of sight (a
   ticked file shrunk to a pill, a folded chapter, another commit or PR) its
   bubbles still say they are there, and which need the reader:

     for-you   red, filled: the agent wrote to the reader - a finding of its
               own, or a question - and the reader hasn't answered; or a forge
               thread someone else spoke last on
     from-you  yellow, filled: the reader spoke last
     resolved  grey, hollow: the agent answered what the reader asked, or a
               forge thread is resolved

   The active review's come from the page's own stores; every other PR's are
   fetched from the server, and fetched again every so often, as their notes
   are answered elsewhere. CommentBubbles draws them, everywhere */

import { useEffect } from "preact/hooks";

import { githubStore } from "./github.ts";
import { type GithubReview, type GithubThread } from "./githubTypes.ts";
import { isClosed, messagesOf, type Note, type Notes, notesStore } from "./notes.ts";
import { server, shell } from "./payload.ts";
import { makeStore, useStore } from "./stores.ts";

export type ThreadState = "for-you" | "from-you" | "resolved";

/** the bubbles' order: what needs the reader first */
export const threadStates: ThreadState[] = ["for-you", "from-you", "resolved"];

export type CommentThread = {
  state: ThreadState;
  path: string;
  line?: number;
  /** the first line of its first comment, as plain text */
  first: string;
  /** on the forge: who started it. Absent for the page's own notes */
  forgeAuthor?: string;
};

/** whose turn a note is: the reviewer spoke last, so the agent owes them; the
    agent spoke last, asking, or with the thread its own all along - a
    finding nobody has answered - so the reader owes it; else answered. A
    thread the reviewer closed is resolved, whoever spoke last */
export const stateOfNote = (note: Note): ThreadState => {
  if (isClosed(note)) {
    return "resolved";
  }
  const messages = messagesOf(note);
  const last = messages.at(-1);
  if (last === undefined || last.from !== "agent") {
    return "from-you";
  }
  return last.asking === true || messages.every((message) => message.from === "agent") ? "for-you" : "resolved";
};

/** a forge thread: resolved, or the reader's last (when the forge said who
    the reader is), or waiting on them */
export const stateOfForgeThread = (thread: GithubThread, viewer: string | undefined): ThreadState =>
  thread.resolved ? "resolved"
  : viewer !== undefined && thread.comments.at(-1)?.author === viewer ? "from-you"
  : "for-you";

/** a comment's first line as a tooltip can show it: no markdown marks, and
    not too long */
export const firstLineOf = (text: string): string => {
  const line = (text.split("\n").find((each) => each.trim() !== "") ?? "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > 110 ? `${line.slice(0, 109)}…` : line;
};

const ofNotes = (notes: Note[], path: string): CommentThread[] =>
  notes.flatMap((note) => {
    const messages = messagesOf(note);
    const [first] = messages;
    return first === undefined ? [] : [{ state: stateOfNote(note), path, line: note.line, first: firstLineOf(first.text) }];
  });

const ofForge = (threads: GithubThread[], viewer: string | undefined): CommentThread[] =>
  threads.map((thread) => ({
    state: stateOfForgeThread(thread, viewer),
    path: thread.path,
    ...(thread.line === undefined ? {} : { line: thread.line }),
    first: firstLineOf(thread.comments[0]?.body ?? ""),
    forgeAuthor: thread.comments[0]?.author ?? "someone",
  }));

/** a file's notes, and its PR threads where the forge has any */
export const threadsOfFile = (notes: Note[], github: GithubReview | undefined, path: string): CommentThread[] => [
  ...ofNotes(notes, path),
  ...ofForge((github?.threads ?? []).filter((thread) => thread.path === path), github?.viewer),
];

/** every file's of these, once each */
export const threadsOfFiles = (notes: Notes, github: GithubReview | undefined, paths: string[]): CommentThread[] =>
  [...new Set(paths)].flatMap((path) => threadsOfFile(notes[path] ?? [], github, path));

/** every comment of a review: its notes and its PR threads - the PR's own
    conversation is left out, being about the PR, not a line of it */
export const threadsOfReview = (notes: Notes, github: GithubReview | undefined): CommentThread[] => [
  ...Object.entries(notes).flatMap(([path, forPath]) => ofNotes(forPath, path)),
  ...ofForge(github?.threads ?? [], github?.viewer),
];

/** the notes written reading one commit (or stop) of the review */
export const threadsOfCommit = (notes: Notes, commit: string): CommentThread[] =>
  Object.entries(notes).flatMap(([path, forPath]) =>
    ofNotes(
      forPath.filter((note) => messagesOf(note)[0]?.commit === commit),
      path,
    ),
  );

/** every other PR's threads, by review key */
export const siblingCommentsStore = makeStore<Record<string, CommentThread[]>>({});

const refetchEveryMs = 15_000;

const fetchJson = async <T,>(url: string): Promise<T | undefined> => {
  const response = await fetch(url).catch(() => undefined);
  return response?.ok === true ? ((await response.json()) as T) : undefined;
};

const loadSiblingComments = async (activeKey: string): Promise<void> => {
  const threads = await Promise.all(
    shell.reviews
      .filter((review) => review.key !== activeKey && review.reviewId !== undefined)
      .map(async (review) => {
        const id = encodeURIComponent(review.reviewId ?? "");
        const [notes, github] = await Promise.all([
          fetchJson<Notes>(`/notes?review=${id}`),
          fetchJson<GithubReview | null>(`/github?review=${id}`),
        ]);
        return [review.key, threadsOfReview(notes ?? {}, github ?? undefined)] as const;
      }),
  );
  siblingCommentsStore.set(Object.fromEntries(threads));
};

/** keeps every other PR's threads fresh while the stack bar is up */
export const useSiblingComments = (activeKey: string): Record<string, CommentThread[]> => {
  useEffect(() => {
    if (server === undefined || shell.reviews.length < 2) {
      return;
    }
    void loadSiblingComments(activeKey);
    const timer = setInterval(() => void loadSiblingComments(activeKey), refetchEveryMs);
    return () => clearInterval(timer);
  }, [activeKey]);
  return useStore(siblingCommentsStore);
};

/** the active review's threads, live */
export const useReviewComments = (): CommentThread[] =>
  threadsOfReview(useStore(notesStore), useStore(githubStore));
