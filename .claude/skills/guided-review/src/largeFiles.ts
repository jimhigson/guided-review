/* a file longer than --max-side-lines isn't embedded in the page, so the
   page stays small enough to open - but a reader who wants it anyway can
   have it: a served page asks the server to read its row whole, into the
   review's state (liveReviews.ts), and the server keeps it whole from then
   on, through a change on disk or a build */

import { act } from "./live.ts";
import { renamedFrom, sides } from "./payload.ts";
import { toast } from "./stores.ts";

/** the rows whose diff the reader asked for anyway, by file key */
const shownAnyway = new Set<string>();

export const wasShownAnyway = (fileKey: string): boolean => shownAnyway.has(fileKey);

/** a too-long file's row read whole into the state, and so into the
    payload; false when the server couldn't give it */
export const showAnyway = async (path: string, fileKey: string, commit: string | undefined): Promise<boolean> => {
  const from = renamedFrom?.[fileKey];
  const done = await act("show-whole", { path, ...(commit === undefined ? {} : { commit }), ...(from === undefined ? {} : { from }) });
  if (done.status !== 200 || (done.result as { ok?: boolean } | undefined)?.ok !== true) {
    const said = done.status === 0 ? "the review server didn't answer" : (done.result as { error?: string } | undefined)?.error;
    toast(`couldn't load ${path}: ${said ?? "unknown error"}`, "warn");
    return false;
  }
  shownAnyway.add(fileKey);
  // its row came in the state, before this answer did
  return sides[fileKey] !== undefined;
};
