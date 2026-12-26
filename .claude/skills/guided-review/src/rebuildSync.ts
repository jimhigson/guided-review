/* what the server says of its rebuilds. When the branch or its base moves -
   a commit, a rebase, an amend - the server builds the review again the way
   it was first built, and the new build reaches the page as the review's
   state (followReview.ts): its rows, chapters and the rest, each taken in
   where it changed, while what the reader has done - notes, ticks, open
   diffs, where they are, unsaved edits - stays. All that is left here is a
   rebuild that failed. */

import { server } from "./payload.ts";
import { toast } from "./stores.ts";

/** what the server says the page it serves was built at */
export type ServerBuild = {
  baseSha: string;
  headSha: string | null;
  rebuilding: boolean;
  movedBecause: string;
  /** why the last rebuild failed - the page then still shows the old build */
  failure?: string;
};

let toldFailure = "";

export const followBuild = async (build: ServerBuild | undefined): Promise<void> => {
  if (server === undefined || build === undefined || build.headSha === null || build.rebuilding) {
    return;
  }
  if (build.failure !== undefined && build.failure !== "" && build.failure !== toldFailure) {
    toldFailure = build.failure;
    toast(`couldn't rebuild the review — this is still the old build: ${build.failure}`, "warn");
  }
  return Promise.resolve();
};
