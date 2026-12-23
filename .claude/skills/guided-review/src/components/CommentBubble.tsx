import { type CommentThread, type ThreadState, threadStates } from "../commentCounts.ts";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const said: Record<ThreadState, string> = {
  "for-you": "waiting for you",
  "from-you": "where you spoke last",
  resolved: "resolved",
};

/** the most a tooltip lists before it counts the rest */
const listed = 12;

/** what hovering one bubble says: how many, and each one's file and first line */
const tipOf = (state: ThreadState, threads: CommentThread[], where: string): string =>
  [
    `${plural(threads.length, "comment")} on ${where} ${said[state]}`,
    ...threads
      .slice(0, listed)
      .map(
        (thread) =>
          `${thread.path}${thread.line === undefined ? "" : `:${thread.line}`} - ` +
          `${thread.forgeAuthor === undefined ? "" : `${thread.forgeAuthor} on GitHub: `}${thread.first}`,
      ),
    ...(threads.length > listed ? [`…and ${threads.length - listed} more`] : []),
  ].join("\n");

/**
 * speech bubbles for comments out of sight, one for each state any of them
 * is in, most pressing first: red and filled while any wait for the reader,
 * yellow and filled where the reader spoke last, grey and hollow once
 * resolved (see commentCounts.ts). Each counts its own, and hovering it lists
 * them. The one component every bubble in the page is drawn by
 */
export const CommentBubbles = ({
  threads,
  where,
}: {
  threads: CommentThread[];
  /** what the comments are on, for the tooltip: "this file", "this PR" */
  where: string;
}) => {
  if (threads.length === 0) {
    return null;
  }
  return (
    <span class="note-bubbles">
      {threadStates.map((state) => {
        const these = threads.filter((thread) => thread.state === state);
        if (these.length === 0) {
          return null;
        }
        const tip = tipOf(state, these, where);
        return (
          <span key={state} class={`note-count note-bubble is-${state}`} title={tip} aria-label={tip.split("\n")[0]}>
            {these.length}
          </span>
        );
      })}
    </span>
  );
};
