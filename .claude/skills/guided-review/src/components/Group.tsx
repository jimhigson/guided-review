import { threadsOfFiles } from "../commentCounts.ts";
import { githubStore } from "../github.ts";
import { notesStore } from "../notes.ts";
import { tickKeyOf } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { type ReviewFile, type ReviewGroup } from "../ReviewPayload.ts";
import { useStore } from "../stores.ts";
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

export const Group = ({ group, index, files, open, state }: GroupProps) => {
  const done = files.filter((file) => state.ticked.has(tickKeyOf(file))).length;
  const notes = useStore(notesStore);
  const github = useStore(githubStore);
  const changed = useStore(changedSinceRead);

  return (
    <section class={`group ${open ? "is-open" : ""}`}>
      <div class="group-head" onClick={() => state.openGroup(index, !open)}>
        <TickBox
          state={tickStateOf(files.map(tickKeyOf), state.ticked, changed)}
          label={`Tick every file in ${group.title}`}
          onClick={(event) => event.stopPropagation()}
          onTick={(on) => state.tickGroup(index, on)}
        />
        <span class="group-title">
          Chapter {index + 1}: {group.title}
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
            state.openGroup(index, !open);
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
              onTick={(on) => {
                state.tickFile(file, on);
                if (on) {
                  state.goToNext(file);
                }
              }}
              onCollapse={(on) => state.collapseFile(file.id, on)}
              onDiff={(on) => state.openDiff(file.id, on)}
            />
          ))}
        </div>
      </div>
    </section>
  );
};
