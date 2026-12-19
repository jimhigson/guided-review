/* which PRs have commits not pushed yet: the page reads each PR from its
   branch in this checkout, pushed or not, so a PR whose branch is ahead of
   its remote - or was never pushed at all - is labelled "unpushed", since
   what is read here isn't what the forge shows. As built, then as the server
   says on every poll, so a push clears the label without a rebuild */

import { shell } from "./payload.ts";
import { makeStore } from "./stores.ts";

/** the branches with unpushed commits */
export const unpushedStore = makeStore<Set<string>>(
  new Set(shell.reviews.flatMap((review) => (review.unpushed === true && review.head !== undefined ? [review.head] : []))),
);

export const followUnpushed = (branches: string[] | null | undefined): void => {
  if (branches === null || branches === undefined) {
    return;
  }
  const was = unpushedStore.get();
  if (branches.length !== was.size || branches.some((branch) => !was.has(branch))) {
    unpushedStore.set(new Set(branches));
  }
};
