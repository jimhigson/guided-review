/* the files the reader has just ticked, for the contents to move its
   selection on past them (ContentsTree.tsx). Only the reader's own ticks -
   a tick from another page, or the server, moves nothing - and only for a
   moment: a tick that changed nothing is not taken for one made later */

let pending: { ids: string[]; at: number } = { ids: [], at: 0 };

/** the reader ticked this file, just now */
export const readerTicked = (fileId: string): void => {
  const now = Date.now();
  pending = { ids: now - pending.at < 1_000 ? [...pending.ids, fileId] : [fileId], at: now };
};

/** the files ticked since this was last asked, in the order they were */
export const takeReaderTicked = (): string[] => {
  const { ids, at } = pending;
  pending = { ids: [], at: 0 };
  return Date.now() - at < 1_000 ? ids : [];
};
