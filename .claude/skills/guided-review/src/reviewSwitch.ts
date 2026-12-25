/* the stack bar asks for a different review through here; main.tsx owns what
   switching actually involves (reload notes and ticks, remount the app) and
   registers itself at startup */

/** shows another review - true once it is in view; false where it isn't
    (unsaved edits the reader chose to keep, a server that couldn't give it,
    or a later switch that won) */
export type ReviewSwitcher = (
  /** the shell `key` of the review to make active */
  key: string,
) => Promise<boolean>;

let switcher: ReviewSwitcher = () => Promise.resolve(false);

/** switching commit is the same kind of move as switching review: the files
    in view change, so the app remounts around them */
export type CommitSwitcher = (sha: string | undefined) => void;

let commitSwitcher: CommitSwitcher = () => {};

export const setCommitSwitcher = (next: CommitSwitcher): void => {
  commitSwitcher = next;
};

export const selectCommitAndRemount = (sha: string | undefined): void => {
  commitSwitcher(sha);
};

export const setReviewSwitcher = (next: ReviewSwitcher): void => {
  switcher = next;
};

export const switchReview = (key: string): Promise<boolean> => switcher(key);
