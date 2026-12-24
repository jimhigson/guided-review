/* Where a PR, or a commit of one, can be seen on GitHub - what "View on
   GitHub" in their "…" menus opens. Nothing is asked of GitHub: the urls
   follow from the repo's own page, which the build read off the origin
   remote, and what this checkout knows of what has been pushed. */

import { shell } from "./payload.ts";
import { type PushState, type ShellReview } from "./ReviewPayload.ts";

/** a page on GitHub, or why there is none yet - undefined where the repo
    isn't on GitHub at all, and the menu says nothing of it */
export type OnGithub = { url: string } | { missing: string } | undefined;

/** the repo on GitHub: as the build read it, or - from a page built before
    it did - from any PR's own url */
export const githubRoot = (): string | undefined =>
  shell.forge ??
  shell.reviews
    .map((review) => /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+/.exec(review.url)?.[1])
    .find((root) => root !== undefined);

/** a PR's page, or its branch's where it has no PR - a branch never pushed
    has neither */
export const reviewOnGithub = (review: ShellReview, pushes: Record<string, PushState>): OnGithub => {
  if (review.url !== "") {
    return { url: review.url };
  }
  const root = githubRoot();
  if (root === undefined) {
    return undefined;
  }
  if (/^\d+$/.test(review.key) && review.label === `#${review.key}`) {
    return { url: `${root}/pull/${review.key}` };
  }
  if (review.head === undefined) {
    return undefined;
  }
  const push = pushes[review.head] ?? review.push;
  if (review.local === true && push !== undefined && push.remote === undefined) {
    return { missing: `${review.head} has never been pushed, so GitHub hasn't got it` };
  }
  return { url: `${root}/tree/${encodeURI(review.head)}` };
};

/**
 * a commit's page - unless it is among the newest of its branch that this
 * checkout hasn't pushed yet (or the branch never was), which GitHub hasn't
 * got. `ofBranch` is the branch's commits, oldest first
 */
export const commitOnGithub = (
  sha: string,
  branch: string | undefined,
  ofBranch: readonly string[],
  pushes: Record<string, PushState>,
): OnGithub => {
  const root = githubRoot();
  if (root === undefined) {
    return undefined;
  }
  const push = branch === undefined ? undefined : pushes[branch];
  if (push !== undefined) {
    const unpushed = push.remote === undefined ? ofBranch.length : push.ahead;
    if (unpushed > 0 && ofBranch.slice(-unpushed).includes(sha)) {
      return { missing: `${sha.slice(0, 7)} isn't pushed yet, so GitHub hasn't got it` };
    }
  }
  return { url: `${root}/commit/${sha}` };
};
