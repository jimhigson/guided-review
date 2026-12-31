import { useEffect } from "preact/hooks";

import { threadsOfFiles, useStrayPaths } from "../commentCounts.ts";
import { type ContentsMode, contentsModeStore, setContentsMode } from "../contentsMode.ts";
import { githubStore } from "../github.ts";
import { notesStore } from "../notes.ts";
import { files } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { payloadVersionStore, useStore } from "../stores.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { DiffSizeOrder } from "./DiffSizeOrder.tsx";
import { FsTree } from "./FsTree.tsx";
import { GuidedOrder } from "./GuidedOrder.tsx";
import { SelectControl } from "./SelectControl.tsx";
import { StrayCommentsLink } from "./StrayComments.tsx";

export type SidebarProps = {
  state: ReadingState;
  /** closed: kept, folds, selection and scroll and all, just not shown */
  hidden?: boolean;
};

/** the contents' root: every comment its files and the stray comments hold,
    together - its children's, as every parent's bubbles are - and a click
    lists the lot, to go to any of them or clear them all */
const AllComments = () => {
  useStore(payloadVersionStore);
  const notes = useStore(notesStore);
  const github = useStore(githubStore);
  const stray = useStrayPaths();
  const paths = [...new Set([...files.map((file) => file.path), ...stray])];
  return (
    <span class="sidebar-comments">
      <CommentBubbles threads={threadsOfFiles(notes, github, paths)} where="everything here" listed="files" />
    </span>
  );
};

export const Sidebar = ({ state, hidden = false }: SidebarProps) => {
  const contentsMode = useStore(contentsModeStore);

  // whichever file the main pane is on stays in view here too, so the
  // contents keeps tracking the reading order without being scrolled to by
  // hand - but not while the reader is in the contents (the pointer over it,
  // or the focus in it): what they are looking at there stays put. Only the
  // contents' own list scrolls, never the page
  useEffect(() => {
    const aside = document.querySelector<HTMLElement>(".sidebar");
    const nav = aside?.querySelector<HTMLElement>(":scope > nav");
    const item = nav?.querySelector<HTMLElement>(".tree-file.is-active");
    if (aside == null || nav == null || item == null || aside.matches(":hover") || aside.contains(document.activeElement)) {
      return;
    }
    const box = nav.getBoundingClientRect();
    const at = item.getBoundingClientRect();
    if (at.top < box.top) {
      nav.scrollTop -= box.top - at.top;
    } else if (at.bottom > box.bottom) {
      nav.scrollTop += at.bottom - box.bottom;
    }
  }, [state.activeId]);

  return (
    <aside class="sidebar" id="contents" aria-label="Contents" hidden={hidden}>
      <div class="sidebar-head">
        <button
          type="button"
          class="contents-hide"
          aria-expanded={true}
          aria-controls="contents"
          title="Hide the contents"
          onClick={() => state.setShowContents(false)}
        >
          {"\uf284"}
        </button>
        <SelectControl
          label="view"
          ariaLabel="Contents view"
          value={contentsMode}
          onChange={(mode) => setContentsMode(mode as ContentsMode)}
        >
          <option value="guided">chapters</option>
          <option value="tree">fs tree</option>
          <option value="size">diff size</option>
        </SelectControl>
        <AllComments />
      </div>
      <nav>
        {contentsMode === "tree" ? <FsTree state={state} />
        : contentsMode === "size" ? <DiffSizeOrder state={state} />
        : <GuidedOrder state={state} />}
        <StrayCommentsLink />
      </nav>
    </aside>
  );
};
