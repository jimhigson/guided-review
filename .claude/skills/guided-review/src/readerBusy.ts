/* whether the reader is using the page right now: what changed elsewhere
   (a branch moved, files came into scope, the stack changed) waits until
   they pause, rather than moving the page under them. A change to a file
   open in an editor doesn't wait: it lands as an edit (applyText), keeping
   the cursor. */

let lastInput = 0;
for (const type of ["keydown", "pointerdown", "wheel", "touchstart", "focusin"]) {
  window.addEventListener(type, () => (lastInput = Date.now()), { capture: true, passive: true });
}

/** input in the last few seconds, or typing in an editor, a note or a field
    in the last ten. A hidden page is never busy */
export const readerBusy = (): boolean => {
  if (document.visibilityState === "hidden") {
    return false;
  }
  const since = Date.now() - lastInput;
  const typing = document.activeElement?.closest(".monaco-editor, textarea, input, [contenteditable]") != null;
  return since < 3_000 || (typing && since < 10_000);
};
