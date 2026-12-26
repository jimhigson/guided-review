/* what can become of a PR's review edits, and of the PRs above a PR that
   moved. Whatever is typed and not saved yet is saved first - committing
   takes it along, and nothing is lost to a question about it. Then the
   server does it, and the page shows the branches where they are now. One
   at a time: while one runs, the others wait (busy) */

import { reloadForOwnChange } from "./checkoutSync.ts";
import { liveEditors } from "./liveEditors.ts";
import { reviewId, server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";

/** which of these is under way - its buttons show it, and the rest wait */
export const heldBusyStore = makeStore<string | undefined>(undefined);

const run = async (busyKey: string, path: string, body: unknown, what: string): Promise<void> => {
  if (server === undefined || heldBusyStore.get() !== undefined) {
    return;
  }
  heldBusyStore.set(busyKey);
  let moving = false;
  try {
    const saved = await Promise.all([...liveEditors.values()].map((editor) => editor.saveNow()));
    if (saved.includes(false)) {
      toast(`${what} waited: an edit isn't saved yet (its file says why). Press it again once that's saved.`, "warn");
      return;
    }
    const response = await fetch(`${path}?review=${encodeURIComponent(reviewId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
      body: JSON.stringify(body),
    }).catch(() => undefined);
    const result =
      response === undefined ? { error: "the review server isn't answering" }
      : ((await response.json().catch(() => ({}))) as { error?: string; conflict?: string; files?: string[] });
    if (response?.ok === true && result.conflict === undefined) {
      // the branches moved: the page comes back up showing them - nothing
      // is unsaved, so nothing is lost
      moving = true;
      reloadForOwnChange();
      return;
    }
    toast(
      result.conflict !== undefined ?
        `${what} stopped on a conflict, before anything moved: a later commit changes the same lines${
          result.files === undefined || result.files.length === 0 ? "" : ` in ${result.files.join(", ")}`
        }. The agent has been asked to resolve it - its note is on that file.`
      : `${what} didn't happen: ${result.error ?? "the review server gave no reason"}`,
      "warn",
    );
  } finally {
    if (!moving) {
      heldBusyStore.set(undefined);
    }
  }
};

const keyOf = (doing: string, branch: string, anchor: string): string => `${doing} ${branch} ${anchor}`;

export const commitHeld = (branch: string, anchor: string, message: string): Promise<void> =>
  run(keyOf("commit", branch, anchor), "/held/commit", { branch, anchor, mode: "new", message }, "The new commit");

export const amendHeld = (branch: string, anchor: string): Promise<void> =>
  run(keyOf("amend", branch, anchor), "/held/commit", { branch, anchor, mode: "amend" }, `Amending ${anchor.slice(0, 7)}`);

export const discardHeld = (branch: string, anchor: string): Promise<void> =>
  run(keyOf("discard", branch, anchor), "/held/discard", { branch, anchor }, "Discarding the edits");

export const restack = (): Promise<void> => run("restack", "/restack", {}, "Rebasing upstack");

export const busyKeyOf = keyOf;
