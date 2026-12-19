import { type CommentCount } from "../commentCounts.ts";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** a speech bubble for comments out of sight: hollow while any wait on an
    answer, filled once every one has its answer. The number is how many
    there are - or, shown only while some are waiting, how many wait */
export const CommentBubble = ({
  count,
  where,
  onlyOpen = false,
}: {
  count: CommentCount;
  /** what the comments are on, for the tooltip: "this file", "this PR" */
  where: string;
  /** shown only while something is waiting - for a PR or a commit, where an
      answered conversation is nothing to go back for */
  onlyOpen?: boolean;
}) => {
  if (count.total === 0 || (onlyOpen && count.open === 0)) {
    return null;
  }
  const open = count.open > 0;
  return (
    <span
      class={`note-count note-bubble ${open ? "is-waiting" : "is-answered"}`}
      title={
        open ?
          `${plural(count.total, "comment")} on ${where}, ${count.open} unresolved`
        : `${plural(count.total, "comment")} on ${where}, all answered`
      }
    >
      {onlyOpen ? count.open : count.total}
    </span>
  );
};
