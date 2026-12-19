/* how many comments there are on a file, a chapter, a commit or a PR, and how
   many of them are still open - so wherever the comments themselves are out
   of sight (a ticked file shrunk to a pill, a folded chapter, another commit
   or PR) a speech bubble still says they are there. Open means waiting: a
   note whose last word is the reviewer's, which the agent still owes a reply,
   or a PR thread on the forge nobody has resolved. The active review's come
   from the page's own stores; every other PR's are fetched from the server,
   and fetched again every so often, as their notes are answered elsewhere */

import { useEffect } from "preact/hooks";

import { githubStore } from "./github.ts";
import { type GithubReview } from "./githubTypes.ts";
import { awaitingReply, messagesOf, type Note, type Notes, notesStore } from "./notes.ts";
import { server, shell } from "./payload.ts";
import { makeStore, useStore } from "./stores.ts";

export type CommentCount = { total: number; open: number };

export const noComments: CommentCount = { total: 0, open: 0 };

export const addCounts = (a: CommentCount, b: CommentCount): CommentCount => ({
  total: a.total + b.total,
  open: a.open + b.open,
});

/** a file's notes, and its PR threads where the forge has any */
export const countOfFile = (notes: Note[], github: GithubReview | undefined, path: string): CommentCount => {
  const threads = (github?.threads ?? []).filter((thread) => thread.path === path);
  return {
    total: notes.length + threads.length,
    open:
      notes.filter((note) => awaitingReply(messagesOf(note))).length +
      threads.filter((thread) => !thread.resolved).length,
  };
};

/** every comment of a review: its notes, its PR threads and its PR's own
    conversation is left out - that is about the PR, not a line of it */
export const countOfReview = (notes: Notes, github: GithubReview | undefined): CommentCount => {
  const threads = github?.threads ?? [];
  const all = Object.values(notes).flat();
  return {
    total: all.length + threads.length,
    open:
      all.filter((note) => awaitingReply(messagesOf(note))).length + threads.filter((thread) => !thread.resolved).length,
  };
};

/** the notes written reading one commit (or stop) of the review */
export const countOfCommit = (notes: Notes, commit: string): CommentCount => {
  const on = Object.values(notes)
    .flat()
    .filter((note) => messagesOf(note)[0]?.commit === commit);
  return { total: on.length, open: on.filter((note) => awaitingReply(messagesOf(note))).length };
};

/** every other PR's count, by review key */
export const siblingCommentsStore = makeStore<Record<string, CommentCount>>({});

const refetchEveryMs = 15_000;

const fetchJson = async <T,>(url: string): Promise<T | undefined> => {
  const response = await fetch(url).catch(() => undefined);
  return response?.ok === true ? ((await response.json()) as T) : undefined;
};

const loadSiblingComments = async (activeKey: string): Promise<void> => {
  const counts = await Promise.all(
    shell.reviews
      .filter((review) => review.key !== activeKey && review.reviewId !== undefined)
      .map(async (review) => {
        const id = encodeURIComponent(review.reviewId ?? "");
        const [notes, github] = await Promise.all([
          fetchJson<Notes>(`/notes?review=${id}`),
          fetchJson<GithubReview | null>(`/github?review=${id}`),
        ]);
        return [review.key, countOfReview(notes ?? {}, github ?? undefined)] as const;
      }),
  );
  siblingCommentsStore.set(Object.fromEntries(counts));
};

/** keeps every other PR's count fresh while the stack bar is up */
export const useSiblingComments = (activeKey: string): Record<string, CommentCount> => {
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

/** the active review's count, live */
export const useReviewComments = (): CommentCount =>
  countOfReview(useStore(notesStore), useStore(githubStore));
