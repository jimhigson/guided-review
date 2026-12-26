import { sortByDiffSize } from "../diffSizeOrder.ts";
import { distinguishingDirs } from "../paths.ts";
import { files } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { ContentsTree, readFirst } from "./ContentsTree.tsx";
import { changedSinceRead } from "../ticks.ts";
import { useStore } from "../stores.ts";

export type DiffSizeOrderProps = { state: ReadingState };

/** every file flattened and sorted by how much changed - biggest first,
    images at the top since they have no line count to sort by */
export const DiffSizeOrder = ({ state }: DiffSizeOrderProps) => {
  const pillDirs = distinguishingDirs(files.map((file) => file.path));
  // a file read then changed since moves out of the read ones' pills
  useStore(changedSinceRead);
  return (
    <ContentsTree
      state={state}
      nodes={readFirst(
        state,
        sortByDiffSize(files).map((file) => ({
          kind: "file",
          id: `f:${file.id}`,
          file,
          showDir: true,
          pillDir: pillDirs.get(file.path),
        })),
      )}
      label="Changed files, biggest change first"
      as="ul"
      rootClass="tree tree-flat"
    />
  );
};
