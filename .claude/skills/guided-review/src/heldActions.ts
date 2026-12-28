/* what can become of a PR's review edits, and of the PRs above a PR that
   moved. Whatever is typed and not saved yet is saved first - committing
   takes it along, and nothing is lost to a question about it. Then the
   server does it, over the page's socket, and what it moved comes back as
   the server's state changing, before the server says it is done: the
   commit bar, the review edits and the rows take it in where the reader is
   (repoSync.ts), the stop being read carried on to what it became - and the
   button is busy until the page has. One at a time: while one runs, the
   others wait (busy) */

import { act } from "./live.ts";
import { liveEditors } from "./liveEditors.ts";
import { server } from "./payload.ts";
import { repoSettled } from "./repoSync.ts";
import { makeStore, toast } from "./stores.ts";

/** which of these is under way - its buttons show it, and the rest wait */
export const heldBusyStore = makeStore<string | undefined>(undefined);

const run = async (busyKey: string, action: string, args: Record<string, unknown>, what: string): Promise<void> => {
  if (server === undefined || heldBusyStore.get() !== undefined) {
    return;
  }
  heldBusyStore.set(busyKey);
  try {
    const saved = await Promise.all([...liveEditors.values()].map((editor) => editor.saveNow()));
    if (saved.includes(false)) {
      toast(`${what} waited: an edit isn't saved yet (its file says why). Press it again once that's saved.`, "warn");
      return;
    }
    const done = await act(action, args);
    // busy until the page shows what moved: the stop being read carried on,
    // the edits bar and the commit bar as they are now
    await repoSettled();
    const result =
      done.status === 0 ? { error: "the review server isn't answering" }
      : ((done.result ?? {}) as { error?: string; conflict?: string; files?: string[] });
    if (done.status === 200 && result.conflict === undefined) {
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
    heldBusyStore.set(undefined);
  }
};

const keyOf = (doing: string, branch: string, anchor: string): string => `${doing} ${branch} ${anchor}`;

export const commitHeld = (branch: string, anchor: string, message: string): Promise<void> =>
  run(keyOf("commit", branch, anchor), "held/commit", { branch, anchor, mode: "new", message }, "The new commit");

export const amendHeld = (branch: string, anchor: string): Promise<void> =>
  run(keyOf("amend", branch, anchor), "held/commit", { branch, anchor, mode: "amend" }, `Amending ${anchor.slice(0, 7)}`);

export const discardHeld = (branch: string, anchor: string): Promise<void> =>
  run(keyOf("discard", branch, anchor), "held/discard", { branch, anchor }, "Discarding the edits");

export const restack = (): Promise<void> => run("restack", "restack", {}, "Rebasing upstack");

export const busyKeyOf = keyOf;
