import { useEffect, useRef } from "preact/hooks";

import { commitTip, prTip } from "../barTips.ts";
import { activeReview, commits, holds, selectedCommit, stops } from "../payload.ts";
import { heldKey, isHeldKey, stagedRef, uncommittedRef, workingRef } from "../ReviewPayload.ts";
import { selectCommitAndRemount } from "../reviewSwitch.ts";
import { checkoutStore } from "../checkoutSync.ts";
import { countOfCommit } from "../commentCounts.ts";
import { notesStore } from "../notes.ts";
import { useStore } from "../stores.ts";
import { CommentBubble } from "./CommentBubble.tsx";
import { keepCurrentInView } from "./barScroll.ts";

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
  useEffect(() => keepCurrentInView(bar.current), []);

  // a served review that follows its branch always has one: even a single
  // commit is worth telling apart from what is staged and what isn't
  if (commits.length < 2 && stops.length === 0 && !commits.some((commit) => isHeldKey(commit.sha))) {
    return null;
  }
  const local = (sha: string): boolean =>
    sha === uncommittedRef || sha === stagedRef || sha === workingRef || isHeldKey(sha);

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
      {commits.map((commit) => (
        <button
          type="button"
          key={commit.sha}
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
          {/* notes written reading this commit that still wait on an answer */}
          <CommentBubble count={countOfCommit(notes, commit.sha)} where="this commit" onlyOpen />
          {(commit.sha === head ||
            // the checkout on a PR's review edits
            (head !== null && holds.some((held) => heldKey(held.branch) === commit.sha && held.commit === head))) && (
            <span class="head-pointer" title="HEAD - the commit checked out here">
              HEAD
            </span>
          )}
        </button>
      ))}
    </nav>
  );
};
