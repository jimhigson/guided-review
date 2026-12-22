/* what a PR of a stack is called in the page: its branch. A PR title is
   usually its first commit's message, and a layer nobody has pushed has no
   title at all - resolveStack.ts gives it its newest commit's subject - so
   neither says which branch is which, and the branch is what the reader
   checks out, rebases and pushes */

import { type ShellReview } from "./ReviewPayload.ts";

/** the PR's branch - or, for a review with none, the title it was built with */
export const prName = (review: ShellReview): string => review.head ?? review.title;

/** the PR's label and branch together, "#1240 remove-xml-conversion-references",
    without saying the branch twice where it is the label already (a layer
    with no PR) */
export const prHeading = (review: ShellReview): string =>
  prName(review) === review.label ? review.label : `${review.label} ${prName(review)}`;

/** the PR's title on the forge, where it has one - not the commit subject a
    layer with no PR is given in its place */
export const forgeTitle = (review: ShellReview): string | undefined =>
  review.url !== "" && review.title !== prName(review) && review.title !== review.label ? review.title : undefined;
