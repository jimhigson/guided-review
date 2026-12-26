/* the page's own code updated under it: the skill was updated and the page
   built again with it, and the server serves that now. Rather than the
   reader being told to reload, the page takes the new code in itself - but
   only when the reader isn't there to lose anything: the tab in the
   background, or a minute with no input at all (no key, click, pointer or
   scroll), no note or message half typed in a box, and every editor's
   edits saved. Until then it waits, and asks again at the next poll. The
   reader's place - folds, open diffs, where the page was scrolled to - is
   kept across it (readingPlace.ts), and the url keeps the PR, commit and
   file. */

import { reloadForOwnChange } from "./checkoutSync.ts";
import { liveStore } from "./live.ts";
import { liveEditors } from "./liveEditors.ts";
import { server } from "./payload.ts";

let lastInput = Date.now();
for (const event of ["keydown", "pointerdown", "pointermove", "wheel", "scroll", "touchstart", "focusin"]) {
  window.addEventListener(event, () => {
    lastInput = Date.now();
  }, { capture: true, passive: true });
}

let updating = false;

/** something typed into a box that isn't sent yet - a note, a reply, a
    commit message - which taking the new code in would lose */
const halfTyped = (): boolean =>
  [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input[type=text], input:not([type])")].some(
    (box) => box.value.trim() !== "" && box.closest(".monaco-editor") === null,
  );

/** the reader isn't using the page: it is out of sight, or untouched a while */
const away = (): boolean => document.visibilityState === "hidden" || Date.now() - lastInput > 60_000;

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
  reloadForOwnChange();
};

// which code the server serves comes over the socket; taken in once the
// reader is away - asked again every few seconds until then
const servedNow = (): string | undefined => liveStore.get()?.page.client;
liveStore.subscribe(() => void followClient(servedNow()));
setInterval(() => void followClient(servedNow()), 5_000);
