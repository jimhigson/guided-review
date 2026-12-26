/* the one flow for "the file being edited here changed where it saves too,
   on the same lines" - reached either when the poll notices it, or when a
   save comes back as a clash the server couldn't merge. "Use theirs" takes
   the file as it is now, dropping the edit; "Keep mine" writes the edit over
   it. At most one toast per path: the same sha seen again is a no-op, but a
   file that moved on again (eg being edited outside this page too) replaces
   the still-unresolved toast rather than stacking another one beside it. */

import { type FileFromDisk } from "./liveEditors.ts";
import { dismissToast, toast } from "./stores.ts";

export type ConflictResolver = {
  applyFromDisk: (file: FileFromDisk) => void;
  overwriteDiskWith: (file: FileFromDisk) => void;
};

const activeConflicts = new Map<string, { sha: string; toastId: number }>();

export const notifyDiskConflict = (
  path: string,
  fresh: FileFromDisk,
  editor: ConflictResolver,
  where = "on disk",
): void => {
  const existing = activeConflicts.get(path);
  if (existing?.sha === fresh.sha) {
    return;
  }
  if (existing !== undefined) {
    dismissToast(existing.toastId);
  }

  const resolved = () => activeConflicts.delete(path);

  const toastId = toast(`${path}: you and a change made ${where} since both edited the same lines. Which should it be?`, "warn", [
    {
      label: "Use theirs",
      onClick() {
        editor.applyFromDisk(fresh);
        resolved();
      },
    },
    {
      label: "Keep mine",
      onClick() {
        editor.overwriteDiskWith(fresh);
        resolved();
      },
    },
  ]);
  activeConflicts.set(path, { sha: fresh.sha, toastId });
};
