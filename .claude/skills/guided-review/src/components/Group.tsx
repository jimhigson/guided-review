import { memo } from "preact/compat";

import { threadsOfFiles } from "../commentCounts.ts";
import { githubStore } from "../github.ts";
import { notesStore } from "../notes.ts";
import { tickKeyOf } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { type ReviewFile, type ReviewGroup } from "../ReviewPayload.ts";
import { sameJson, useStore } from "../stores.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { changedSinceRead } from "../ticks.ts";
import { Row } from "./Row.tsx";
import { TickBox, tickStateOf } from "./TickBox.tsx";

export type GroupProps = {
  group: ReviewGroup;
  index: number;
  files: ReviewFile[];
  open: boolean;
  state: ReadingState;
};

/** what of the reading state a chapter draws: its own files' */
const drawnOf = ({ files, state }: GroupProps): string =>
  files
    .map(
      (file) =>
        `${file.id}:${state.ticked.has(tickKeyOf(file)) ? 1 : 0}${state.collapsed.has(file.id) ? 1 : 0}${state.openDiffs.has(file.id) ? 1 : 0}${state.activeId === file.id ? 1 : 0}`,
    )
    .join("|");

/** the same chapter, drawn the same: its files the same ones, each read,
    folded, open and active as it was. Any other change to the reading state
    - a file of another chapter ticked, say - leaves it alone */
const sameChapter = (before: GroupProps, after: GroupProps): boolean =>
  before.group === after.group &&
  before.index === after.index &&
  before.open === after.open &&
  before.files.length === after.files.length &&
  before.files.every((file, at) => file === after.files[at]) &&
  drawnOf(before) === drawnOf(after);

export const Group = memo(function Group({ group, index, files, open, state }: GroupProps) {
  const done = files.filter((file) => state.ticked.has(tickKeyOf(file))).length;
  const paths = files.map((file) => file.path);
  // only this chapter's part of each: its files' comments, folded, and
  // which of its files changed since read
  const threadsHere = (notes: ReturnType<typeof notesStore.get>, github: ReturnType<typeof githubStore.get>) =>
    open ? [] : threadsOfFiles(notes, github, paths);
  const notes = useStore(notesStore, (value) => value, (a, b) => sameJson(threadsHere(a, githubStore.get()), threadsHere(b, githubStore.get())));
  const github = useStore(githubStore, (value) => value, (a, b) => sameJson(threadsHere(notesStore.get(), a), threadsHere(notesStore.get(), b)));
  const changedKeys = useStore(changedSinceRead, (changed) => files.map(tickKeyOf).filter((key) => changed.has(key)).join("\n"));
  const changed = new Set(changedKeys === "" ? [] : changedKeys.split("\n"));

  return (
    <section class={`group ${open ? "is-open" : ""}`}>
      <div class="group-head" onClick={() => state.actions.openGroup(index, !open)}>
        <TickBox
          state={tickStateOf(files.map(tickKeyOf), state.ticked, changed)}
          label={`Tick every file in ${group.title}`}
          onClick={(event) => event.stopPropagation()}
          onTick={(on) => state.actions.tickGroup(index, on)}
        />
        <span class="group-title">
          {group.live === true ? group.title : `Chapter ${index + 1}: ${group.title}`}
        </span>
        <span class="group-count">
          {done}/{files.length} files
        </span>
        {/* folded, its rows' comments are out of sight - so it carries them */}
        {!open && (
          <CommentBubbles
            threads={threadsOfFiles(notes, github, files.map((file) => file.path))}
            where="this chapter"
          />
        )}
        <button
          type="button"
          class="caret"
          aria-expanded={open}
          aria-label={open ? "Collapse this group" : "Expand this group"}
          onClick={(event) => {
            event.stopPropagation();
            state.actions.openGroup(index, !open);
          }}
        >
          {open ? "" : ""}
        </button>
      </div>

      <div class="group-body" hidden={!open}>
        <p class="blurb" dangerouslySetInnerHTML={{ __html: group.blurb ?? "" }} />
        <div class="rows">
          {files.map((file) => (
            <Row
              key={file.id}
              file={file}
              ticked={state.ticked.has(tickKeyOf(file))}
              collapsed={state.collapsed.has(file.id)}
              diffOpen={state.openDiffs.has(file.id)}
              active={state.activeId === file.id}
              actions={state.actions}
            />
          ))}
        </div>
      </div>
    </section>
  );
}, sameChapter);
