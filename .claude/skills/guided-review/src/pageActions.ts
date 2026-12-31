/* What the header (and the page's comments menu) asks of the review being read. The header - the stack bar,
   the commit bar, the title and its controls - is the page's for its life:
   picking another PR or commit changes what is in it, never its nodes, so a
   bar scrolled along stays where it is. The reading below it is remade for
   each review (main.tsx), and hands the header what it does through here,
   each render's own. */

import { type ReviewFile } from "./ReviewPayload.ts";
import { type CommentThread } from "./commentCounts.ts";

export type PageActions = {
  /** ticks a file of the review in view, as its row does */
  tickFile: (file: ReviewFile, on: boolean) => void;
  /** every diff open to read, or every one folded back */
  setAllDiffs: (on: boolean) => void;
  clearTicks: () => void;
  /** to a comment of the review: its line, in its file's row - or its place
      among the comments on files no longer in the change */
  goToThread: (thread: CommentThread) => void;
};

let current: PageActions = {
  tickFile: () => undefined,
  setAllDiffs: () => undefined,
  clearTicks: () => undefined,
  goToThread: () => undefined,
};

/** the review in view's actions, as of its last render */
export const setPageActions = (next: PageActions): void => {
  current = next;
};

/** the actions of the review in view now - called when used, never kept */
export const pageActions: PageActions = {
  tickFile: (file, on) => current.tickFile(file, on),
  setAllDiffs: (on) => current.setAllDiffs(on),
  clearTicks: () => current.clearTicks(),
  goToThread: (thread) => current.goToThread(thread),
};
