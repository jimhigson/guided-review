/* a file longer than --max-side-lines isn't embedded in the page, so the
   page stays small enough to open - but a reader who wants it anyway can
   have it: a served page asks the server for its sides, as the row would
   have had them. Which files were asked for is remembered, so a rebuild
   (which leaves them out again) fetches them again rather than taking the
   diff away from under the reader */

import { liveEditors } from "./liveEditors.ts";
import { renamedFrom, reviewId, server, sides, stats } from "./payload.ts";
import { toast } from "./stores.ts";

type Sides = { before: string; after: string; sha: string; added: number; removed: number };

/** the rows whose diff the reader asked for anyway, by file key */
const shownAnyway = new Set<string>();

export const wasShownAnyway = (fileKey: string): boolean => shownAnyway.has(fileKey);

/** fetches a too-long file's sides into the payload; false when the server
    couldn't give them */
export const showAnyway = async (path: string, fileKey: string, commit: string | undefined): Promise<boolean> => {
  if (server === undefined) {
    return false;
  }
  const from = renamedFrom?.[fileKey];
  const response = await fetch(`/sides?review=${encodeURIComponent(reviewId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({ path, ...(commit === undefined ? {} : { commit }), ...(from === undefined ? {} : { from }) }),
  }).catch(() => undefined);
  if (response?.ok !== true) {
    const said = response === undefined ? "the review server didn't answer" : ((await response.json().catch(() => ({}))) as { error?: string }).error;
    toast(`couldn't load ${path}: ${said ?? "unknown error"}`, "warn");
    return false;
  }
  const fresh = (await response.json()) as Sides | undefined;
  if (fresh === undefined) {
    return false;
  }
  shownAnyway.add(fileKey);
  sides[fileKey] = { before: fresh.before, after: fresh.after, sha: fresh.sha };
  stats[fileKey] = [fresh.added, fresh.removed];
  // an editor already open on it - a rebuild that dropped it again - takes
  // the new sides in place
  liveEditors.get(fileKey)?.applyBefore(fresh.before, [fresh.added, fresh.removed], fresh.after);
  return true;
};
