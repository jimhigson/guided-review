import { readerTicked } from "../readerTicked.ts";
import { setPageActions } from "../pageActions.ts";
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

import { contentsModeStore } from "../contentsMode.ts";
import { setMovedCodeOpener } from "../movedCode.ts";
import { nextUnread } from "../nextUnread.ts";
import {
  commits,
  fileKey,
  files,
  filesInGroup,
  groupKeys,
  groups,
  images,
  meta,
  reviewId,
  tickKeyOf,
  tickKeysOf,
} from "../payload.ts";
import { type ReadingActions, type ReadingState } from "../readingState.ts";
import { type ReviewFile, uncommittedRef } from "../ReviewPayload.ts";
import { keepPlace, placeToRestore, scrollBackTo } from "../readingPlace.ts";
import { type CommentThread } from "../commentCounts.ts";
import { liveEditors } from "../liveEditors.ts";
import { holdActiveFile, letGoOfRow, type RowPlace, scrollToRow, watchRows } from "../rowNodes.ts";
import { payloadVersionStore, useStore } from "../stores.ts";
import { changedSinceRead, clearAllTicks, setTicks, tickedStore, withMembership } from "../ticks.ts";
import { filePathFromUrl, recordFileInUrl } from "../urlState.ts";
import { Group } from "./Group.tsx";
import { flashNote } from "./NoteZone.tsx";
import { Intro } from "./Intro.tsx";
import { ContentsTab } from "./ContentsTab.tsx";
import { PrConversation } from "./PrConversation.tsx";
import { ActionOutputs } from "./ActionOutputs.tsx";
import { contentsWouldOverlay, Layout, useContentsOverlays } from "./Layout.tsx";
import { StrayComments } from "./StrayComments.tsx";
import { Toasts } from "./Toasts.tsx";

/** what counts as typing into something, for Space to leave alone */
const typingInto = "input, textarea, select, [contenteditable=''], [contenteditable='true'], .monaco-editor";

/* a Space just after typing elsewhere is more typing, whatever has the focus
   now: a box that lost it under the reader (redrawn, or gone) must never turn
   the next word's space into a tick */
let typedAt = 0;
window.addEventListener(
  "keydown",
  (event) => {
    if (event.target instanceof Element && event.target.closest(typingInto) !== null) {
      typedAt = Date.now();
    }
  },
  true,
);
const justTyped = (): boolean => Date.now() - typedAt < 1_500;

/** a chapter in view's key - see payload.ts */
const groupKeyAt = (index: number): string => groupKeys[index] ?? `#${index}`;

/** every chapter on the page at once, even reading by chapter - set by the
    e2e tests, which read across chapters; a reader reads one at a time */
const allChaptersAtOnce = (() => {
  try {
    return localStorage.getItem("guidedReviewAllChapters") === "1";
  } catch {
    return false;
  }
})();
const oneChapterMode = (): boolean => contentsModeStore.get() === "guided" && !allChaptersAtOnce;

export const App = () => {
  // files coming into scope add rows, and the list renders again for them
  const payloadVersion = useStore(payloadVersionStore);
  // the file a url or a reload asks to land back on - never folded away or
  // hidden behind a closed group, whatever ticked/read state says otherwise
  const restoredFile = files.find((file) => file.path === filePathFromUrl());

  // the server's, with the reader's own shown at once (ticks.ts). Ticking a
  // file changed since it was read reads it again - half becomes ticked
  const ticked = useStore(tickedStore);
  // the page reloading - for review edits committed, new page code, the
  // reader's own reload - comes back as the reader left it: folds, open
  // diffs, the file being read, the scroll. See readingPlace.ts
  const [place] = useState(placeToRestore);
  const knownBefore = new Set(place?.known ?? []);
  const readBefore = new Set(place?.read ?? []);
  const knownGroupsBefore = new Set(place?.knownGroups ?? []);
  // a file already read loads folded away, so a reload picks up where the
  // reading did rather than reopening everything - read as it is now, that
  // is: one changed since it was read is open, its chapter too
  const readNow = (file: (typeof files)[number]): boolean =>
    ticked.has(tickKeyOf(file)) && !changedSinceRead.get().has(tickKeyOf(file));
  /** where a place was kept, a file there then is as it was - unless read
      since, which folds it as a tick from elsewhere does */
  const asBefore = (file: (typeof files)[number]): boolean =>
    knownBefore.has(file.id) && !(readNow(file) && !readBefore.has(tickKeyOf(file)));
  const [collapsed, setCollapsed] = useState(
    () =>
      new Set(
        files
          .filter((file) =>
            place !== undefined && asBefore(file) ? place.collapsed.includes(file.id) : readNow(file) && file.id !== restoredFile?.id,
          )
          .map((file) => file.id),
      ),
  );
  // chapters folded away, by key: a chapter that comes or goes - emptied by
  // the change, or the live one - leaves the others folded as they were
  const [closedGroups, setClosedGroups] = useState(
    () =>
      new Set(
        groups
          .map((_group, index) => index)
          .filter((index) =>
            place !== undefined && knownGroupsBefore.has(groupKeyAt(index)) && filesInGroup(index).every(asBefore) ?
              place.closedGroups.includes(groupKeyAt(index))
            : index !== restoredFile?.groupIndex && filesInGroup(index).every(readNow),
          )
          .map(groupKeyAt),
      ),
  );
  // image rows open without a click - seeing the image IS reading the row.
  // The file a url lands on opens too, same as clicking it in the contents
  const [openDiffs, setOpenDiffs] = useState(
    () =>
      new Set([
        ...files.filter((file) => images[fileKey(file)] !== undefined).map((file) => file.id),
        ...(place === undefined ?
          restoredFile === undefined ? [] : [restoredFile.id]
        : place.openDiffs.filter((id) => files.some((file) => file.id === id))),
      ]),
  );
  const [showContents, setShowContents] = useState(() => !contentsWouldOverlay());
  const [activeId, setActiveId] = useState(
    (place?.activeId !== undefined && files.some((file) => file.id === place.activeId) ? place.activeId : undefined) ??
      restoredFile?.id ??
      // one chapter at a time, a review starts where reading left off
      (oneChapterMode() ? files.find((file) => !readNow(file))?.id : undefined) ??
      files[0]?.id,
  );
  // reading by chapter, the one chapter shown - by key, so a chapter coming
  // or going elsewhere doesn't change which it is
  const contentsMode = useStore(contentsModeStore);
  const oneChapter = contentsMode === "guided" && !allChaptersAtOnce;
  const [shownChapter, setShownChapter] = useState(() => groupKeyAt(files.find((file) => file.id === activeId)?.groupIndex ?? 0));
  const [scrollTo, setScrollTo] = useState<string | undefined>(() => (place === undefined ? restoredFile?.id : undefined));
  // where in the row scrolled to: a comment's line, gone to from its menu
  const placeIn = useRef<RowPlace | undefined>(undefined);
  // the place kept is scrolled back to once the rows are drawn
  useEffect(() => {
    if (place !== undefined) {
      if (place.activeId !== undefined) {
        holdActiveFile(place.activeId);
      }
      scrollBackTo(place);
    }
  }, []);
  // and kept again whenever the page goes
  const placeState = useRef({ ticked, collapsed, closedGroups: new Set<string>(), openDiffs: new Set<string>(), activeId });
  placeState.current = { ticked, collapsed, closedGroups, openDiffs, activeId };
  useEffect(
    () =>
      keepPlace(() => {
        const now = placeState.current;
        return {
          known: files.map((file) => file.id),
          read: files
            .filter((file) => now.ticked.has(tickKeyOf(file)) && !changedSinceRead.get().has(tickKeyOf(file)))
            .map(tickKeyOf),
          collapsed: [...now.collapsed],
          closedGroups: [...now.closedGroups],
          knownGroups: groups.map((_group, index) => groupKeyAt(index)),
          openDiffs: [...now.openDiffs],
          activeId: now.activeId,
        };
      }),
    [],
  );
  const overlays = useContentsOverlays();

  // a read file whose diff changed stays read - what was read still was -
  // but unfolds, so the change is there to see: its diff marks which of its
  // changes were read and which came since, until it is marked read again
  useEffect(
    () =>
      changedSinceRead.subscribe(() => {
        const changed = changedSinceRead.get();
        // its chapter too: one read to the end has folded away
        setClosedGroups((closed) =>
          files.reduce(
            (set, file) => (changed.has(tickKeyOf(file)) ? withMembership(set, groupKeyAt(file.groupIndex), false) : set),
            closed,
          ),
        );
        setCollapsed((folded) =>
          files.reduce(
            (set, file) => (changed.has(tickKeyOf(file)) ? withMembership(set, file.id, false) : set),
            folded,
          ),
        );
      }),
    [],
  );

  // ticked elsewhere - another tab, an agent: fold away whatever it has read
  // since - but never unfold anything, or it would reopen files deliberately
  // folded here
  const tickedBefore = useRef(ticked);
  useEffect(() => {
    const before = tickedBefore.current;
    tickedBefore.current = ticked;
    if (before === ticked) {
      return;
    }
    setCollapsed((folded) =>
      files.reduce(
        (set, file) => (ticked.has(tickKeyOf(file)) && !before.has(tickKeyOf(file)) ? withMembership(set, file.id, true) : set),
        folded,
      ),
    );
  }, [ticked]);

  const tickFile = (file: ReviewFile, on: boolean) => {
    // reading every commit at once, a file read in one of them is read in all
    // of them: the tick is against the file of a commit, and this is all the
    // commits it is in
    setTicks(tickKeysOf(file), on);
    // reading a file folds it away; changing your mind brings it back
    setCollapsed((previous) => withMembership(previous, file.id, on));
    // and the contents moves its selection on to the next one to read
    if (on) {
      readerTicked(file.id);
    }
  };

  const tickGroup = (index: number, on: boolean) => {
    const groupFiles = filesInGroup(index);
    setTicks(groupFiles.flatMap(tickKeysOf), on);
    setCollapsed((previous) =>
      groupFiles.reduce((set, file) => withMembership(set, file.id, on), previous),
    );
    setClosedGroups((previous) => withMembership(previous, groupKeyAt(index), on));
  };

  const goTo = (file: ReviewFile | undefined) => {
    if (file === undefined) {
      return;
    }
    setClosedGroups((previous) => withMembership(previous, groupKeyAt(file.groupIndex), false));
    setShownChapter(groupKeyAt(file.groupIndex));
    setCollapsed((previous) => withMembership(previous, file.id, false));
    setOpenDiffs((previous) => withMembership(previous, file.id, true));
    setActiveId(file.id);
    setScrollTo(file.id);
    if (contentsWouldOverlay()) {
      setShowContents(false);
    }
  };

  const goToNext = (file: ReviewFile) => goTo(nextUnread(files, ticked, file));

  /** to a comment: its line in its file's row - the row it was written
      reading, where the file has several - or, the file having no row now,
      its place among the comments on files no longer in the change */
  const goToThread = (thread: CommentThread) => {
    const rows = files.filter((file) => file.path === thread.path);
    const file =
      rows.find((row) => thread.commit !== undefined && row.commit === thread.commit) ??
      rows.find((row) => row.id === activeId) ??
      rows[0];
    const { line } = thread;
    if (thread.forgeAuthor === undefined && line !== undefined) {
      flashNote(thread.path, line);
    }
    if (file === undefined) {
      letGoOfRow();
      document
        .querySelector(`.stray-file[data-path="${CSS.escape(thread.path)}"]`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    goTo(file);
    placeIn.current = line === undefined || line === 0 ? undefined : () => liveEditors.get(fileKey(file))?.lineTop(line);
  };

  // Space ticks (or unticks) the file being read - the one the contents
  // highlights - unless it is being typed into: an editor, a note, a field
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== " " || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      // a tree in the contents has a Space of its own: it ticks what's selected
      if (target?.closest(`${typingInto}, [role='tree']`) != null || justTyped()) {
        return;
      }
      const file = files.find((candidate) => candidate.id === activeId);
      if (file === undefined) {
        return;
      }
      // over a button too: Space here is the review's key, not the button's
      event.preventDefault();
      // a file changed since it was ticked isn't read: Space reads it again
      const read = ticked.has(tickKeyOf(file)) && !changedSinceRead.get().has(tickKeyOf(file));
      tickFile(file, !read);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeId, ticked]);
  setMovedCodeOpener(goTo);

  // scrolling waits for the render that opened whatever the file was inside.
  // Held so the file just scrolled to is the active one for a moment, whether
  // this scroll came from a click or - on mount - a restored url
  useEffect(() => {
    if (scrollTo === undefined) {
      return;
    }
    holdActiveFile(scrollTo);
    scrollToRow(scrollTo, placeIn.current);
    placeIn.current = undefined;
    setScrollTo(undefined);
  }, [scrollTo]);

  /* which file the reader is on, so the contents tracks the main pane. Made
     once: rows coming into scope register themselves, and the order is read
     as it is when asked - an update never makes it again */
  useEffect(
    () =>
      watchRows(
        () => files.map((file) => file.id),
        setActiveId,
      ),
    [],
  );

  // keeps the url pointed at whatever file is active, whether that came from
  // a click or from scrolling past it, so a reload lands back here
  useEffect(() => {
    const active = files.find((file) => file.id === activeId);
    if (active !== undefined) {
      recordFileInUrl(active.path);
    }
  }, [activeId]);

  const collapseFile = (id: string, on: boolean): void => setCollapsed((previous) => withMembership(previous, id, on));
  const openGroup = (index: number, on: boolean): void =>
    setClosedGroups((previous) => withMembership(previous, groupKeyAt(index), !on));
  const openDiff = (id: string, on: boolean): void => setOpenDiffs((previous) => withMembership(previous, id, on));
  // the same object for the page's life, each calling this render's own: a
  // memoized row handed it isn't drawn again just because the page was
  const latest = useRef({ tickFile, tickGroup, goTo, goToNext, collapseFile, openGroup, openDiff });
  latest.current = { tickFile, tickGroup, goTo, goToNext, collapseFile, openGroup, openDiff };
  const [actions] = useState<ReadingActions>(() => ({
    tickFile: (file, on) => latest.current.tickFile(file, on),
    tickGroup: (index, on) => latest.current.tickGroup(index, on),
    goTo: (file) => latest.current.goTo(file),
    goToNext: (file) => latest.current.goToNext(file),
    collapseFile: (id, on) => latest.current.collapseFile(id, on),
    openGroup: (index, on) => latest.current.openGroup(index, on),
    openDiff: (id, on) => latest.current.openDiff(id, on),
  }));

  // the header is the page's, not this review's (main.tsx): what it does to
  // the review in view, as of this render
  setPageActions({
    tickFile,
    setAllDiffs: (on) => state.setAllDiffs(on),
    clearTicks: () => state.clearTicks(),
    goToThread,
  });

  const state: ReadingState = {
    ticked,
    collapsed,
    openDiffs,
    activeId,
    showContents,
    setShowContents,
    tickFile,
    tickGroup,
    goTo,
    goToNext,
    collapseFile,
    openGroup,
    openDiff,
    actions,
    // one control for the whole page: everything open to read, or everything
    // folded back to the bare reading order
    setAllDiffs(on) {
      setOpenDiffs(on ? new Set(files.map((file) => file.id)) : new Set());
      setCollapsed(on ? new Set() : new Set(files.map((file) => file.id)));
      if (on) {
        setClosedGroups(new Set());
      }
    },
    clearTicks() {
      clearAllTicks();
      setCollapsed(new Set());
      setClosedGroups(new Set());
    },
  };

  /** the reading order, with a heading wherever it moves to another PR or
      another commit - reading every commit at once is otherwise a flat run of
      chapters with no sign of where one commit ends and the next begins */
  const bandedGroups = () => {
    let lastPr: string | undefined;
    let lastCommit: string | undefined;
    const manyCommits = new Set(groups.map((group) => group.commit)).size > 1;
    return groups.map((group, index) => {
      const pr = group.pr !== lastPr ? group.pr : undefined;
      if (group.pr !== undefined) {
        lastPr = group.pr;
      }
      const changedCommit = manyCommits && group.commit !== undefined && group.commit !== lastCommit;
      lastCommit = group.commit;
      return {
        group,
        index,
        pr,
        commit: changedCommit ? commits.find((entry) => entry.sha === group.commit) : undefined,
      };
    });
  };

  // the chapter shown, reading one at a time: the one chosen, else the one
  // the file being read is in, else the first
  const shownIndex = (() => {
    const chosen = groups.findIndex((_group, index) => groupKeyAt(index) === shownChapter);
    return chosen !== -1 ? chosen : (files.find((file) => file.id === activeId)?.groupIndex ?? 0);
  })();
  const showChapter = (index: number) => {
    const chapterFiles = filesInGroup(index);
    const first = chapterFiles.find((file) => !ticked.has(tickKeyOf(file))) ?? chapterFiles[0];
    if (first !== undefined) {
      goTo(first);
    } else {
      setShownChapter(groupKeyAt(index));
    }
  };
  const chapterName = (index: number): string => {
    const group = groups[index];
    return group === undefined ? "" : group.live === true ? group.title : `Chapter ${index + 1}: ${group.title}`;
  };

  return (
    <>
      <ContentsTab state={state} />
      <Layout state={state} overlays={overlays}>
        <div class="shell">
          <Intro />
          <ActionOutputs />
          <PrConversation />
          <main>
            {bandedGroups()
              .filter(({ index }) => !oneChapter || index === shownIndex)
              .map(({ group, index, pr: newPr, commit: newCommit }) => {
                // alone on the page, a chapter says which PR and commit it is of
                const pr = oneChapter ? group.pr : newPr;
                const commit = oneChapter && newCommit === undefined && group.commit !== undefined && new Set(groups.map((each) => each.commit)).size > 1 ? commits.find((entry) => entry.sha === group.commit) : newCommit;
                return (
              // keyed by what the chapter is: one coming or going mustn't hand
              // its neighbours' rows - editors, notes being typed - to others
              <Fragment key={groupKeyAt(index)}>
                {pr !== undefined && <h1 class="band band-pr">{pr}</h1>}
                {commit !== undefined && (
                  <h2 class="band band-commit">
                    <span class={`commit-sha ${commit.sha === uncommittedRef ? "is-uncommitted" : ""}`}>
                      {commit.short}
                    </span>
                    <span class="band-subject">{commit.subject}</span>
                  </h2>
                )}
                <Group
                  group={group}
                  index={index}
                  files={filesInGroup(index)}
                  open={!closedGroups.has(groupKeyAt(index))}
                  state={state}
                />
              </Fragment>
                );
              })}
            {oneChapter && groups.length > 1 && (
              <nav class="chapter-nav" aria-label="Other chapters">
                {shownIndex > 0 && (
                  <button type="button" class="chapter-nav-prev" onClick={() => showChapter(shownIndex - 1)}>
                    ← {chapterName(shownIndex - 1)}
                  </button>
                )}
                {shownIndex < groups.length - 1 && (
                  <button type="button" class="chapter-nav-next" onClick={() => showChapter(shownIndex + 1)}>
                    {chapterName(shownIndex + 1)} →
                  </button>
                )}
              </nav>
            )}
            <StrayComments />
          </main>
          <footer dangerouslySetInnerHTML={{ __html: meta.footer ?? "" }} />
        </div>
      </Layout>
      <Toasts />
    </>
  );
};
