/* text from outside - the file changed on disk by an agent, a rebuild's
   new before side, a merge after a save - taken into an open editor as the
   edits that make it so, not by replacing the whole of it. As VS Code takes
   a file changed on disk into an open editor: only the lines that changed
   are touched, so a cursor, a selection and a note's place anywhere else
   stay where they were, the diff's view zones aren't pulled out from under
   it, and the change is a step of its own that can be undone. */

import { matchLines } from "./lineDiff.ts";
import { type MonacoTextModel } from "./monacoApi.ts";

/** a text as its lines, each with the line break that ends it */
const piecesOf = (text: string): string[] => (text === "" ? [] : text.split(/(?<=\n)/));

/** the model made to read `next`, changing only what differs. Nothing at
    all is done where it reads that already */
export const applyText = (model: MonacoTextModel, next: string): void => {
  const now = model.getValue();
  if (now === next) {
    return;
  }
  const before = piecesOf(now);
  const after = piecesOf(next);
  const { aToB, bToA } = matchLines(before, after);
  const offsets = [0];
  for (const piece of before) {
    offsets.push((offsets.at(-1) ?? 0) + piece.length);
  }
  const edits: { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }[] = [];
  let at = 0;
  let to = 0;
  while (at < before.length || to < after.length) {
    if (at < before.length && to < after.length && aToB[at] === to) {
      at += 1;
      to += 1;
      continue;
    }
    const fromAt = at;
    const fromTo = to;
    while (at < before.length && aToB[at] === -1) {
      at += 1;
    }
    while (to < after.length && bToA[to] === -1) {
      to += 1;
    }
    if (at === fromAt && to === fromTo) {
      // matched out of step - never, for one matching; but never loop on it
      at += 1;
      to += 1;
      continue;
    }
    const start = model.getPositionAt(offsets[fromAt] ?? now.length);
    const end = model.getPositionAt(offsets[at] ?? now.length);
    edits.push({
      range: { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
      text: after.slice(fromTo, to).join(""),
    });
  }
  model.pushStackElement();
  model.pushEditOperations(null, edits, () => null);
  model.pushStackElement();
  // a matching cut short on a huge change could leave it off by a line:
  // what it must read, it reads
  if (model.getValue() !== next) {
    model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: next }], () => null);
  }
};
