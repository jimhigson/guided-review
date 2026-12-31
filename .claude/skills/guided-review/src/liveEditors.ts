/* the diff editors currently on the page, so the poll can update them: when an
   agent acts on a note the diff catches up on its own rather than going quietly
   out of date */

export type FileFromDisk = {
  after: string;
  sha: string;
  added: number;
  removed: number;
};

export type LiveEditor = {
  sha: () => string;
  /** the file as the editor has it now */
  content: () => string;
  refreshNotes: () => void;
  /** loads disk content into the editor unconditionally - the caller decides
      whether discarding any unsaved edit is the right call first */
  applyFromDisk: (file: FileFromDisk) => void;
  /** writes the editor's current (possibly unsaved) content to disk, adopting
      the given file's sha as the base - how the reader's edit wins over a
      conflicting change made elsewhere */
  overwriteDiskWith: (file: FileFromDisk) => void;
  /** unsaved edits - a review switch would lose them, so it asks first */
  isDirty: () => boolean;
  /** saves whatever is unsaved, now: true once nothing is unsaved */
  saveNow: () => Promise<boolean>;
  /** the review's base moved: a new before side, and the line counts against
      it - and, where the right side isn't the disk, a new after side too */
  applyBefore: (before: string, counts: [number, number], after?: string, rebuiltSha?: string) => void;
  /** re-draw the moved-code boxes from whatever the payload now says */
  refreshMoves: () => void;
  /** the checkout moved, so where this row's edits go may have: taken in
      where it is. A row no longer saved to disk reads `committed` - the
      branch's own content - in place of the disk's; one now saved to disk
      keeps what it has, until the poll says what the disk holds */
  retarget: (committed: { after: string; sha: string; counts: [number, number] } | undefined) => void;
  /** the row's commit was rewritten: the same editor, under its new key
      (rewrites.ts) */
  rekey: (nextKey: string, nextCommit: string | undefined) => void;
  /** how far down the screen a line of the after side is - unfolded first
      where an unchanged stretch hides it; undefined before the editor is laid
      out */
  lineTop: (line: number) => number | undefined;
};

export const liveEditors = new Map<string, LiveEditor>();
