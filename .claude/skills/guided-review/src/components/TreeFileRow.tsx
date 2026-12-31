import { isImagePath } from "../imagePaths.ts";
import { threadsOfFile, hasOpenThread } from "../commentCounts.ts";
import { githubStore } from "../github.ts";
import { type Note } from "../notes.ts";
import { basename, dirname } from "../paths.ts";
import { fileHref } from "../fileHref.ts";
import { tickKeyOf } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { type ReviewFile } from "../ReviewPayload.ts";
import { useStore } from "../stores.ts";
import { changedSinceRead } from "../ticks.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { FileStatusChip } from "./FileStatusChip.tsx";
import { TruncatedPathLabel } from "./PathLabel.tsx";
import { TickBox } from "./TickBox.tsx";

/** a row that is an item of a keyboard-driven tree widget, rather than a
    plain list entry: the widget owns focus, selection and what a click does */
export type TreeItemBinding = {
  /** the widget's props for the item's element - role, aria, tabindex, the
      click that selects and opens it */
  props: Record<string, unknown>;
  selected: boolean;
  /** ticking it - which may tick everything selected along with it */
  onTick: (on: boolean) => void;
};

export type TreeFileRowProps = {
  file: ReviewFile;
  state: ReadingState;
  notes: Note[];
  /** the fs tree already shows a file's directory in its nesting, so it hides this */
  showDir: boolean;
  /** what its pill names it by, before its filename, where another file of
      the same list has that name too (paths.ts distinguishingDirs) */
  pillDir?: string;
  item?: TreeItemBinding;
};

/** one file in a contents list: its tick, status/size chip, and a link that
    scrolls the reading order to it - shared by every contents view. Once
    ticked it shrinks to a pill of just the tick and name, which the list
    flows inline with its ticked neighbours to save vertical space - named
    by as much of its path as tells it apart from the rest of the list. One
    that changed since it was read is half read, and a whole row again */
/** what of the PR's comments a file's row draws */
const forgeOf = (github: ReturnType<typeof githubStore.get>, path: string): string =>
  JSON.stringify([github?.viewer, (github?.threads ?? []).filter((thread) => thread.path === path)]);

export const TreeFileRow = ({ file, state, notes, showDir, pillDir, item }: TreeFileRowProps) => {
  const read = state.ticked.has(tickKeyOf(file));
  // drawn again for this file's own threads only, not every comment's
  const github = useStore(githubStore, (value) => value, (a, b) => forgeOf(a, file.path) === forgeOf(b, file.path));
  // read, then changed since: half read, so a whole row again - only a file
  // read as it is now shrinks to a pill
  const changed = useStore(changedSinceRead, (keys) => keys.has(tickKeyOf(file))) && read;
  const ticked = read && !changed;
  // a question still open on it keeps it a whole row, ticked or not: it
  // isn't done with until the thread is
  const pill = ticked && !hasOpenThread(notes, github, file.path);
  const label = (
    <>
      {!pill && (
        <span
          class={`file-icon ${isImagePath(file.path) ? "file-icon-image" : "file-icon-text"}`}
          aria-hidden="true"
        />
      )}
      {pill && pillDir !== undefined ?
        <span class="tree-pill-name">
          <span class="tree-pill-dir">
            <span>{pillDir}/</span>
          </span>
          <span class="tree-base">{basename(file.path)}</span>
        </span>
      : <span class="tree-base">{basename(file.path)}</span>}
      {showDir && !pill && <TruncatedPathLabel class="tree-dir" path={dirname(file.path)} />}
    </>
  );
  return (
    <li
      {...item?.props}
      class={`tree-file tree-file-${file.status} ${pill ? "is-ticked" : ""} ${changed ? "is-changed" : ""} ${state.activeId === file.id ? "is-active" : ""} ${item?.selected === true ? "is-selected" : ""}`}
    >
      <TickBox
        small
        state={changed ? "half" : ticked ? "ticked" : "unticked"}
        label={`Read ${file.path}`}
        // in a tree the item is the one tab stop, and ticking isn't selecting
        tabIndex={item === undefined ? undefined : -1}
        onClick={item === undefined ? undefined : (event) => event.stopPropagation()}
        onTick={(on) => (item === undefined ? state.tickFile(file, on) : item.onTick(on))}
      />
      {!pill && <FileStatusChip path={file.path} status={file.status} />}
      {/* a tree's item is itself what's clicked and focused; a button inside
          it would be a second tab stop doing the same thing */}
      {item === undefined ?
        <button type="button" class="tree-file-link" title={file.path} onClick={() => state.goTo(file)}>
          {label}
        </button>
      : // a real link, so a middle-click or "open in new tab" opens the file
        // in a tab of its own. A plain click is the tree's: it selects the
        // file and goes to it here, as the link's own url would
        <a
          class="tree-file-link"
          href={fileHref(file)}
          title={file.path}
          tabIndex={-1}
          onClick={(event) => event.preventDefault()}
        >
          {label}
        </a>
      }
      {/* whose turn each thread is - kept on a ticked file's pill too, since
          a reply landing there is exactly what's worth noticing. The PR's own
          threads on the file count as well as the page's notes */}
      <CommentBubbles threads={threadsOfFile(notes, github, file.path)} where="this file" listed="one file" />
    </li>
  );
};
