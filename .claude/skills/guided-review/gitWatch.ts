/* the repo's git directory, watched: HEAD, the index, every ref and
 * packed-refs. A commit, an amend, a rebase, a checkout, a `git add`, review
 * edits saved - made by anyone, anywhere - is said here as it happens, so
 * what the page shows of the branches follows at once, and edits kept on a
 * commit move with it the moment it is rewritten (serve.ts syncRepo).
 *
 * fs.watch can miss an event, or not be there at all (some network
 * drives): the server's own round, every second while a page is open, is
 * the floor under it. A burst - a rebase writes dozens of refs - is one
 * call, once it has settled for a moment.
 */

import { type FSWatcher, watch } from "node:fs";
import { join, resolve } from "node:path";

import { gitOut } from "./repoRead.ts";

/** watches what git keeps its state in, and calls `onChange` once a change
    to it has settled, with what changed: `refs/...`, `packed-refs`, `HEAD`,
    `index` and the like - empty where the system didn't say. Returns how to
    stop */
export const watchGit = (repo: string, onChange: (changed: Set<string>) => void, settleMs = 40): (() => void) => {
  const gitDir = resolve(repo, gitOut(repo, "rev-parse", "--git-dir") ?? ".git");
  const commonDir = resolve(repo, gitOut(repo, "rev-parse", "--git-common-dir") ?? ".git");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let names = new Set<string>();
  const changed = (name: string | null): void => {
    // a lock file comes and goes around every write: the write itself is
    // the rename onto the real name, which says so in its own event
    if (name?.endsWith(".lock") === true) {
      return;
    }
    if (name !== null) {
      names.add(name);
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      const said = names;
      names = new Set();
      onChange(said);
    }, settleMs);
  };
  const watchers: FSWatcher[] = [];
  const watchOne = (dir: string, recursive: boolean, wanted?: (name: string) => boolean, prefix = ""): void => {
    try {
      const watcher = watch(dir, { recursive, persistent: false }, (_event, name) => {
        if (wanted === undefined || (name !== null && wanted(String(name)))) {
          changed(name === null ? null : `${prefix}${String(name)}`);
        }
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // not watchable here: the server's round still follows it
    }
  };
  // HEAD and the index are the checkout's own; refs and packed-refs are
  // shared by every worktree of the repo
  const own = new Set(["HEAD", "index", "ORIG_HEAD", "packed-refs", "MERGE_HEAD", "CHERRY_PICK_HEAD"]);
  watchOne(gitDir, false, (name) => own.has(name) || name.startsWith("rebase-"));
  if (commonDir !== gitDir) {
    watchOne(commonDir, false, (name) => name === "packed-refs");
  }
  watchOne(join(commonDir, "refs"), true, undefined, "refs/");
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers) {
      watcher.close();
    }
  };
};
