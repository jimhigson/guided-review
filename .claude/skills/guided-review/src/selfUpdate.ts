/* the page's own code updated under it: the skill was updated and the page
   built again with it, and the server serves that now. Rather than the
   reader being told to reload, the page takes the new code in itself - but
   only out of sight: the tab in the background, no note or message half
   typed in a box, and every editor's edits saved. Never while the page is
   in view, however long since the last input - a reader reading a long
   diff touches nothing for minutes, and a reload under them rebuilds every
   editor they are looking at. Until then it waits, and asks again as the
   tab goes and at every poll. The reader's place - folds, open diffs, where
   the page was scrolled to - is kept across it (readingPlace.ts), and the
   url keeps the PR, commit and file. */

import { liveStore } from "./live.ts";
import { liveEditors } from "./liveEditors.ts";
import { server } from "./payload.ts";

let updating = false;

/** something typed into a box that isn't sent yet - a note, a reply, a
    commit message - which taking the new code in would lose */
const halfTyped = (): boolean =>
  [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input[type=text], input:not([type])")].some(
    (box) => box.value.trim() !== "" && box.closest(".monaco-editor") === null,
  );

/** the page is out of sight: nothing on it is being read */
const away = (): boolean => document.visibilityState === "hidden";

const followClient = async (client: string | null | undefined): Promise<void> => {
  if (server?.client === undefined || server.client === "" || client === undefined || client === null || client === "" || client === server.client) {
    return;
  }
  if (updating || !away() || halfTyped()) {
    return;
  }
  updating = true;
  const saved = await Promise.all([...liveEditors.values()].map((editor) => editor.saveNow()));
  if (saved.includes(false) || halfTyped() || !away()) {
    updating = false;
    return;
  }
  window.location.reload();
};

// which code the server serves comes over the socket; taken in once the
// page is out of sight - asked as the tab goes, and every few seconds
const servedNow = (): string | undefined => liveStore.get()?.page.client;
liveStore.subscribe(() => void followClient(servedNow()));
document.addEventListener("visibilitychange", () => void followClient(servedNow()));
setInterval(() => void followClient(servedNow()), 5_000);
