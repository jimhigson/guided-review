/* every other PR of the stack as its pill shows it - how much of it is read,
   and its comment threads - as the server's state has it (`prs`; repoSync.ts
   takes it in), since a PR out of view is still being read and answered
   elsewhere. The server works the counts out from what it already keeps:
   the page never holds another PR's payload just to count its rows. A page
   opened without a server counts from the payloads it carries
   (stackProgress.ts) */

import { useEffect } from "preact/hooks";

import { type CommentThread, siblingCommentsStore, threadsOfReview } from "./commentCounts.ts";
import { type GithubReview } from "./githubTypes.ts";
import { type Notes } from "./notes.ts";
import { activeReview, server } from "./payload.ts";
import { loadStackProgress, type StackProgress, stackProgressStore } from "./stackProgress.ts";
import { makeStore } from "./stores.ts";

export type Summary = Record<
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

let taken: { summary: Summary; active: string } | undefined;

/** the stack's PRs as the server's state has them, taken in */
export const followPrs = (summary: Summary | null | undefined): void => {
  if (summary === null || summary === undefined || (taken?.summary === summary && taken.active === activeReview.key)) {
    return;
  }
  taken = { summary, active: activeReview.key };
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

/** a page opened without a server counts every PR's pill from the payloads
    it carries, as the stack bar comes up */
export const useStackSummary = (): void => {
  useEffect(() => {
    if (server === undefined) {
      void loadStackProgress();
    }
  }, []);
};
