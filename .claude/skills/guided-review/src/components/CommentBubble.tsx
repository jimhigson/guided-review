import { type CommentThread, type ThreadState, threadStates } from "../commentCounts.ts";
import { listComments } from "./CommentsMenu.tsx";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const said: Record<ThreadState, string> = {
  "for-you": "waiting for you",
  "from-you": "where you spoke last",
  resolved: "resolved",
};

/** one thread's own bubble, in the thread itself: its icon in the colour of
    whose turn it is now - the same as the bubbles that count it */
export const StateBubble = ({ state }: { state: ThreadState }) => {
  const one = { "for-you": "waiting for you", "from-you": "you spoke last", resolved: "resolved" }[state];
  return <span class={`note-state comment-state is-${state}`} role="img" aria-label={one} title={one} />;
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
 * them. Listed - the comments are this page's, there to go to - a click opens
 * the comments menu (CommentsMenu.tsx) on every one of them, whichever bubble
 * it was, and nothing else: not the row, the chapter or the file it sits in.
 * The one component every bubble in the page is drawn by
 */
export const CommentBubbles = ({
  threads,
  where,
  listed,
}: {
  threads: CommentThread[];
  /** what the comments are on, for the tooltip: "this file", "this PR" */
  where: string;
  /** a click lists them: on one file, or on several, each under its name */
  listed?: "one file" | "files";
}) => {
  if (threads.length === 0) {
    return null;
  }
  const open =
    listed === undefined ? undefined : (
      (event: MouseEvent) => {
        event.stopPropagation();
        event.preventDefault();
        listComments({ anchor: event.currentTarget as HTMLElement, threads, where, files: listed === "files" });
      }
    );
  return (
    <span
      class={`note-bubbles ${listed === undefined ? "" : "is-listed"} ${listed === "files" ? "is-branch" : ""}`}
      {...(open === undefined ? {} : { onClick: open, role: "button", tabIndex: -1, "aria-haspopup": "menu" })}
    >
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
