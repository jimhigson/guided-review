import { Fragment } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

import { commitTip, prTip } from "../barTips.ts";
import { activeReview, commits, files, holds, selectedCommit, shell, stops } from "../payload.ts";
import { heldKey, isHeldKey, stagedRef, tickKey, uncommittedRef, workingRef } from "../ReviewPayload.ts";
import { changedSinceRead, tickedStore } from "../ticks.ts";
import { ReadPie, readCounts } from "./ReadPie.tsx";
import { selectCommitAndRemount } from "../reviewSwitch.ts";
import { identitiesOf } from "../rewrites.ts";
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
  const ticked = useStore(tickedStore);
  const changed = useStore(changedSinceRead);
  const { head, branch: checkedOut } = useStore(checkoutStore);
  const notes = useStore(notesStore);
  const stale = useStore(staleStore);
  const pushes = useStore(pushesStore);
  // the commit being read on screen: brought there as the bar shows a PR's
  // commits, and after only where it isn't - a commit picked is where it was
  // clicked
  useLayoutEffect(() => keepCurrentInView(bar.current, activeReview.key), [selectedCommit, activeReview.key]);

  // there whenever there is anything to read on its own: even a single
  // commit is worth telling apart from what is staged and what isn't, and
  // is where HEAD is shown
  if (commits.length === 0) {
    return null;
  }
  // a commit's files: as the server lists its stop, or its rows here
  const filesOfCommit = (sha: string): string[] =>
    stops.find((stop) => stop.key === sha)?.files.map((file) => file.path) ??
    files.filter((file) => file.commit === sha).map((file) => file.path);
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

  // HEAD: in the pill of the commit it is at - or of the review edits it is
  // on - and when its branch has moved on past every commit the bar shows,
  // just after the last of them: commits the page doesn't show yet
  const isHead = (sha: string): boolean =>
    sha === head ||
    (head !== null && holds.some((held) => heldKey(held.branch, held.anchor) === sha && held.commit === head));
  const headAfter =
    head === null || checkedOut === null || commits.some((commit) => isHead(commit.sha)) ?
      undefined
    : commits.filter((commit) => !local(commit.sha) && branchOf(commit.sha) === checkedOut).at(-1)?.sha;
  // each pill by its commit's identity: one rewritten under the page is the
  // same pill (rewrites.ts)
  const named = identitiesOf(commits.map((commit) => commit.sha));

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
          <Fragment key={named.get(commit.sha) ?? commit.sha}>
          <span class="commit-pill">
            <button
              type="button"
              class={`commit-step ${selectedCommit === commit.sha ? "is-current" : ""}`}
              aria-pressed={selectedCommit === commit.sha}
              disabled={selectedCommit === commit.sha}
              title={commitTip(commit)}
              onClick={() => selectCommitAndRemount(commit.sha)}
            >
              <ReadPie {...readCounts(filesOfCommit(commit.sha).map((path) => tickKey(path, commit.sha)), ticked, changed)} />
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
              {isHead(commit.sha) && (
                <span class="head-pointer is-in-pill" title="HEAD - the commit checked out here">
                  HEAD
                </span>
              )}
            </button>
            <MoreMenu label={`More for ${commit.short}`} items={items} buttonClass="commit-more" menuClass="commit-menu" />
          </span>
          {commit.sha === headAfter && (
            <span
              class="head-pointer is-after"
              title={`HEAD - ${checkedOut ?? "the branch"} is checked out at ${head?.slice(0, 9) ?? "?"}, moved on past ${commit.short}: commits this page doesn't show yet`}
            >
              HEAD
            </span>
          )}
          </Fragment>
        );
      })}
    </nav>
  );
};
