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

   The active review's come from the page's own stores; every other PR's
   come with the stack bar's summary of the stack (stackSummary.ts), asked
   again every so often, as their notes are answered elsewhere.
   CommentBubbles draws them, everywhere */

import { githubStore } from "./github.ts";
import { type GithubReview, type GithubThread } from "./githubTypes.ts";
import { isClosed, messagesOf, noAgent, type Note, type Notes, notesStore } from "./notes.ts";
import { pathsWithRows } from "./payload.ts";
import { makeStore, payloadVersionStore, useStore } from "./stores.ts";

export type ThreadState = "for-you" | "from-you" | "resolved";

/** the bubbles' order: what needs the reader first */
export const threadStates: ThreadState[] = ["for-you", "from-you", "resolved"];

export type CommentThread = {
  /** a note's id, or the forge thread's - absent for a note from before
      notes had ids */
  id?: string;
  state: ThreadState;
  path: string;
  line?: number;
  /** the first line of its first comment, as plain text */
  first: string;
  /** on the forge: who started it. Absent for the page's own notes */
  forgeAuthor?: string;
  /** a note: the commit it was written reading, where there was one - the
      row to go to it in, of the file's rows */
  commit?: string;
};

/** whose turn a note is: the reviewer spoke last, so the agent owes them; the
    agent spoke last, asking, or with the thread its own all along - a
    finding nobody has answered - so the reader owes it; else answered. A
    thread the reviewer closed is resolved, whoever spoke last - as is one
    sent to no agent: nobody owes anybody */
export const stateOfNote = (note: Note): ThreadState => {
  if (isClosed(note) || note.to === noAgent) {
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
    return first === undefined ? [] : (
        [
          {
            ...(note.id === undefined ? {} : { id: note.id }),
            state: stateOfNote(note),
            path,
            line: note.line,
            first: firstLineOf(first.text),
            ...(first.commit === undefined ? {} : { commit: first.commit }),
          },
        ]
      );
  });

const ofForge = (threads: GithubThread[], viewer: string | undefined): CommentThread[] =>
  threads.map((thread) => ({
    id: thread.id,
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

/** a thread still open on a file - waiting for the reader, or for an answer
    to them: the file isn't done with, read or not */
export const hasOpenThread = (notes: Note[], github: GithubReview | undefined, path: string): boolean =>
  threadsOfFile(notes, github, path).some((thread) => thread.state !== "resolved");

/** the thread a link names: a note by its own id or one of its messages',
    or a forge thread by its id */
export const threadWithId = (notes: Notes, github: GithubReview | undefined, id: string): CommentThread | undefined => {
  for (const [path, forPath] of Object.entries(notes)) {
    const note = forPath.find((each) => each.id === id || messagesOf(each).some((message) => message.id === id));
    if (note !== undefined) {
      return ofNotes([note], path)[0];
    }
  }
  return ofForge((github?.threads ?? []).filter((thread) => thread.id === id), github?.viewer)[0];
};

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

/** every other PR's threads, by review key - filled by stackSummary.ts */
export const siblingCommentsStore = makeStore<Record<string, CommentThread[]>>({});

export const useSiblingComments = (): Record<string, CommentThread[]> => useStore(siblingCommentsStore);

/** the active review's threads, live */
export const useReviewComments = (): CommentThread[] =>
  threadsOfReview(useStore(notesStore), useStore(githubStore));

/** the files with comments that no row of the review shows - reverted,
    renamed away or moved to another PR since, or left out of the reading
    order - in path order. Their comments count on the PR's pill like any
    other, so they get a place of their own at the end (StrayComments) */
export const strayPathsOf = (notes: Notes, github: GithubReview | undefined, withRows: Set<string>): string[] =>
  [
    ...new Set([
      ...Object.entries(notes)
        .filter(([, forPath]) => forPath.some((note) => messagesOf(note).length > 0))
        .map(([path]) => path),
      ...(github?.threads ?? []).map((thread) => thread.path),
    ]),
  ]
    .filter((path) => !withRows.has(path))
    .sort();

/** the active review's stray files, live: as its comments come and go, and
    as files leave the change and come back */
export const useStrayPaths = (): string[] => {
  useStore(payloadVersionStore);
  return strayPathsOf(useStore(notesStore), useStore(githubStore), pathsWithRows());
};
