/* every other PR of the stack as its pill shows it - how much of it is read,
   and its comment threads - in one ask of the server (GET /stack), made as
   the stack bar comes up, after each switch, and every so often while it is
   up, since a PR out of view is still being read and answered elsewhere.
   The server works the counts out from what it already keeps: the page
   never holds another PR's payload just to count its rows. A page opened
   without a server counts from the payloads it carries (stackProgress.ts) */

import { useEffect } from "preact/hooks";

import { type CommentThread, siblingCommentsStore, threadsOfReview } from "./commentCounts.ts";
import { type GithubReview } from "./githubTypes.ts";
import { type Notes } from "./notes.ts";
import { activeReview, server, shell } from "./payload.ts";
import { loadStackProgress, type StackProgress, stackProgressStore } from "./stackProgress.ts";
import { makeStore } from "./stores.ts";

type Summary = Record<
  string,
  {
    progress: StackProgress | null;
    headSha?: string | null;
    notes: Notes;
    github: Pick<GithubReview, "threads" | "viewer"> | null;
  }
>;

/** each PR's head as the server last built it, by review key - a PR out of
    view may have been built again since the page loaded it */
export const builtHeadsStore = makeStore<Record<string, string>>({});

const refreshEveryMs = 10_000;

export const loadStackSummary = async (): Promise<void> => {
  if (server === undefined || shell.reviews.length < 2) {
    return;
  }
  const response = await fetch("/stack").catch(() => undefined);
  if (response?.ok !== true) {
    return;
  }
  const summary = (await response.json().catch(() => ({}))) as Summary;
  const progress: Record<string, StackProgress> = {};
  const comments: Record<string, CommentThread[]> = {};
  const heads: Record<string, string> = {};
  for (const [key, review] of Object.entries(summary)) {
    if (typeof review.headSha === "string") {
      heads[key] = review.headSha;
    }
    if (review.progress !== null) {
      progress[key] = review.progress;
    }
    if (key !== activeReview.key) {
      comments[key] = threadsOfReview(review.notes, (review.github ?? undefined) as GithubReview | undefined);
    }
  }
  stackProgressStore.set(progress);
  siblingCommentsStore.set(comments);
  if (JSON.stringify(heads) !== JSON.stringify(builtHeadsStore.get())) {
    builtHeadsStore.set(heads);
  }
};

/** keeps every other PR's pill up to date while the stack bar is up */
export const useStackSummary = (): void => {
  useEffect(() => {
    if (server === undefined) {
      void loadStackProgress();
      return;
    }
    void loadStackSummary();
    const timer = setInterval(() => void loadStackSummary(), refreshEveryMs);
    return () => clearInterval(timer);
  }, []);
};
