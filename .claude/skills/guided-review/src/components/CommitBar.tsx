import { useEffect, useRef } from "preact/hooks";

import { commitTip, prTip } from "../barTips.ts";
import { activeReview, commits, holds, selectedCommit, shell, stops } from "../payload.ts";
import { heldKey, isHeldKey, stagedRef, uncommittedRef, workingRef } from "../ReviewPayload.ts";
import { selectCommitAndRemount } from "../reviewSwitch.ts";
import { checkoutStore } from "../checkoutSync.ts";
import { threadsOfCommit } from "../commentCounts.ts";
import { isNotRebased, staleStore } from "../heldSync.ts";
import { notesStore } from "../notes.ts";
import { commitOnGithub } from "../onGithub.ts";
import { pushesStore } from "../pushState.ts";
import { useStore } from "../stores.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { keepCurrentInView } from "./barScroll.ts";
import { githubItem, MoreMenu } from "./MoreMenu.tsx";

/**
 * The commits of this PR, under the stack bar: a PR is a chain of commits the
 * way a stack is a chain of PRs, and reading one commit at a time is how the
 * change was written. "all" reads every commit in order, each under its own
 * heading, and is where a review starts - the PR as a whole is still the
 * thing being reviewed.
 */
export const CommitBar = () => {
  const bar = useRef<HTMLElement>(null);
  const head = useStore(checkoutStore).head;
  const notes = useStore(notesStore);
  const stale = useStore(staleStore);
  const pushes = useStore(pushesStore);
  useEffect(() => keepCurrentInView(bar.current), []);

  // a served review that follows its branch always has one: even a single
  // commit is worth telling apart from what is staged and what isn't
  if (commits.length < 2 && stops.length === 0 && !commits.some((commit) => isHeldKey(commit.sha))) {
    return null;
  }
  const local = (sha: string): boolean =>
    sha === uncommittedRef || sha === stagedRef || sha === workingRef || isHeldKey(sha);
  // the branch a commit is from: in the every-PR review, the PR the edit
  // index puts it in; otherwise this review's own
  const branchOf = (sha: string): string | undefined => {
    if (activeReview.aggregate !== true) {
      return activeReview.head;
    }
    const key = shell.edits?.commits.find((commit) => commit.sha === sha)?.review;
    return shell.reviews.find((review) => review.key === key)?.head;
  };

  return (
    <nav class="commit-bar bar-scrolls" aria-label="Commits in this PR" ref={bar}>
      <span class="bar-pinned">
        <span class="commit-label">commits</span>
        <button
          type="button"
          class={`commit-step ${selectedCommit === undefined ? "is-current" : ""}`}
          aria-pressed={selectedCommit === undefined}
          disabled={selectedCommit === undefined}
          title={`every commit, in order\n${prTip(activeReview).split("\n").slice(1).join("\n")}`.trim()}
          onClick={() => selectCommitAndRemount(undefined)}
        >
          all
        </button>
      </span>
      {commits.map((commit) => {
        // the commit's own "…": seeing it on GitHub - not for what isn't a
        // commit at all, nor for one this checkout hasn't pushed yet
        const branch = branchOf(commit.sha);
        const items =
          local(commit.sha) ?
            []
          : githubItem(
              commitOnGithub(
                commit.sha,
                branch,
                commits.filter((other) => !local(other.sha) && branchOf(other.sha) === branch).map((other) => other.sha),
                pushes,
              ),
            );
        return (
          <span class="commit-pill" key={commit.sha}>
            <button
              type="button"
              class={`commit-step ${selectedCommit === commit.sha ? "is-current" : ""}`}
              aria-pressed={selectedCommit === commit.sha}
              disabled={selectedCommit === commit.sha}
              title={commitTip(commit)}
              onClick={() => selectCommitAndRemount(commit.sha)}
            >
              <span class={`commit-sha ${local(commit.sha) ? "is-uncommitted" : ""} ${isHeldKey(commit.sha) ? "is-held" : ""}`}>
                {commit.short}
              </span>
              {!local(commit.sha) && <span class="commit-subject">{commit.subject}</span>}
              {/* the notes written reading this commit, by whose turn each is */}
              <CommentBubbles threads={threadsOfCommit(notes, commit.sha)} where="this commit" />
              {!local(commit.sha) && isNotRebased(stale, branchOf(commit.sha)) && (
                <span
                  class="commit-not-rebased"
                  title={`${branchOf(commit.sha) ?? "its PR"} isn't rebased onto the PR below as it is now - this commit still sits on the PR below as it was`}
                >
                  not rebased
                </span>
              )}
              {(commit.sha === head ||
                // the checkout on a PR's review edits
                (head !== null && holds.some((held) => heldKey(held.branch) === commit.sha && held.commit === head))) && (
                <span class="head-pointer" title="HEAD - the commit checked out here">
                  HEAD
                </span>
              )}
            </button>
            <MoreMenu label={`More for ${commit.short}`} items={items} buttonClass="commit-more" menuClass="commit-menu" />
          </span>
        );
      })}
    </nav>
  );
};
