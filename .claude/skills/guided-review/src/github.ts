/* The PR's comments, as the page has them: the server's - what prComments.ts
   wrote, sent over the socket as the review's `github` whenever it changes
   (null where there are none) - and replied to through it. Unserved there
   are none - the page has no way to reach the forge on its own. */

import { type GithubReview } from "./githubTypes.ts";
import { act, followLive, liveStore, reviewPart } from "./live.ts";
import { server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";

export const githubStore = makeStore<GithubReview | undefined>(undefined);

if (server !== undefined) {
  // the review in view's, the very object the server's state has
  followLive(() => {
    const github = reviewPart<GithubReview | null>(liveStore.get(), "github") ?? undefined;
    if (github !== githubStore.get()) {
      githubStore.set(github);
    }
  });
}

/**
 * says something back on the forge - in an inline thread when `replyTo` names
 * one, else in the PR's own conversation. It posts as whoever `gh` is signed
 * in as, so nothing here happens without a deliberate click.
 */
export const sayOnGithub = async (
  replyTo: number | undefined,
  text: string,
): Promise<boolean> => {
  const github = githubStore.get();
  if (server === undefined || github === undefined || text.trim() === "") {
    return false;
  }
  const { status, result } = await act("github-reply", { pr: github.pr, ...(replyTo === undefined ? {} : { replyTo }), body: text });
  if (status !== 200) {
    toast(`not posted to GitHub — ${(result as { error?: string } | undefined)?.error ?? "the review server isn't answering"}`, "warn");
    return false;
  }
  // the server posts and re-reads in one go: the thread with the reply in
  // it came in its state, before this answer
  toast(replyTo === undefined ? "commented on the PR" : "replied on GitHub", "done");
  return true;
};

/** how long ago, in the units a reviewer thinks in */
export const whenSaid = (createdAt: string): string => {
  const at = Date.parse(createdAt);
  if (Number.isNaN(at)) {
    return "";
  }
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
};
