import { useEffect, useRef, useState } from "preact/hooks";

import { ImagePanel } from "../imageDiff/ImageDiff.tsx";
import { ImageFileNote } from "../imageDiff/ImageFileNote.tsx";
import { imageStatsStore, mechanicalNote } from "../imageDiff/imageStats.ts";
import { editors, editorStore } from "../editor.ts";
import { firstChangedLine } from "../firstChangedLine.ts";
import { movedLinesOf } from "../movedCode.ts";
import { notesStore } from "../notes.ts";
import { changedSinceRead, markReadAgain } from "../ticks.ts";
import { githubStore } from "../github.ts";
import { threadsOffLine } from "../githubTypes.ts";
import {
  conflict,
  fileKey,
  images,
  links,
  payload,
  renamedFrom,
  repoRoot,
  stats,
  statusLabel,
  tickKeyOf,
} from "../payload.ts";
import { type ImageRow, type ReviewFile } from "../ReviewPayload.ts";
import { registerRow, unregisterRow } from "../rowNodes.ts";
import { payloadVersionStore, useStore } from "../stores.ts";
import { countOfFile } from "../commentCounts.ts";
import { AlsoEditedIn } from "./AlsoEditedIn.tsx";
import { CommentBubble } from "./CommentBubble.tsx";
import { GithubThread } from "./GithubThread.tsx";
import { MonacoDiff } from "./MonacoDiff.tsx";
import { PathLabel } from "./PathLabel.tsx";

const formatBytes = (bytes: number): string =>
  bytes < 1_024 ? `${bytes} B` : `${(bytes / 1_024).toFixed(1)} KiB`;

/** what an image row shows where a text row shows +N −M */
const imageByteStat = (imageRow: ImageRow): string => {
  const from = imageRow.versions[imageRow.from];
  const to = imageRow.versions[imageRow.to];
  if (to === undefined) {
    return "";
  }
  return from === undefined || from === to ?
      formatBytes(to.bytes)
    : `${formatBytes(from.bytes)} → ${formatBytes(to.bytes)}`;
};

export type RowProps = {
  file: ReviewFile;
  ticked: boolean;
  collapsed: boolean;
  diffOpen: boolean;
  active: boolean;
  onTick: (on: boolean) => void;
  onCollapse: (on: boolean) => void;
  onDiff: (on: boolean) => void;
};

export const Row = ({
  file,
  ticked,
  collapsed,
  diffOpen,
  active,
  onTick,
  onCollapse,
  onDiff,
}: RowProps) => {
  const [counts, setCounts] = useState<[number, number]>(
    stats[fileKey(file)] ?? [0, 0],
  );
  const [copied, setCopied] = useState(false);
  // the file changing under the page - on disk, or its base moving - re-reads
  // the row's counts, whether or not its diff is open
  const payloadVersion = useStore(payloadVersionStore);
  useEffect(() => {
    if (payloadVersion > 0) {
      setCounts(stats[fileKey(file)] ?? [0, 0]);
    }
  }, [payloadVersion]);
  // opening a diff mounts its editor; closing only hides it, so an unsaved edit
  // survives the file being ticked away and reopened
  const [mounted, setMounted] = useState(false);
  const notes = useStore(notesStore)[file.path] ?? [];
  const prThreads = (useStore(githubStore)?.threads ?? []).filter(
    (thread) => thread.path === file.path,
  );
  const openThreads = prThreads.filter((thread) => !thread.resolved).length;
  // the diff can hold a thread on a line of the changed side; one about a line
  // the change removed, or left behind by a push, has nowhere to go there
  const strandedThreads = threadsOffLine(prThreads, file.path);
  const imageRow = images[fileKey(file)];
  const imageStats = useStore(imageStatsStore)[file.path];
  const editor = editors[useStore(editorStore)];
  const nodeRef = useRef<HTMLDivElement>(null);

  // the contents scrolls to these, and the app watches them to know which file
  // is being read
  useEffect(() => {
    const node = nodeRef.current;
    if (node === null) {
      return;
    }
    registerRow(file.id, node);
    return () => unregisterRow(file.id, node);
  }, [file.id]);

  useEffect(() => {
    if (diffOpen) {
      setMounted(true);
    }
  }, [diffOpen]);

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(file.path);
      setCopied(true);
      setTimeout(() => setCopied(false), 900);
    } catch {
      /* clipboard blocked - the path is selectable anyway */
    }
  };

  const [added, removed] = counts;
  const { movedIn, movedOut } = movedLinesOf(fileKey(file));
  const moved = [movedIn > 0 ? `${movedIn} moved in` : "", movedOut > 0 ? `${movedOut} moved out` : ""]
    .filter((part) => part !== "")
    .join(", ");
  const href = links[fileKey(file)];
  const oldPath = renamedFrom?.[fileKey(file)];
  const changedSince = useStore(changedSinceRead).has(tickKeyOf(file)) && ticked;
  const mechanical = payload.mechanical?.[fileKey(file)];

  return (
    <div
      class={`row ${ticked ? "is-ticked" : ""} ${changedSince ? "is-changed" : ""} ${active ? "is-active" : ""}`}
      ref={nodeRef}
      data-path={file.path}
    >
      <div class="row-head" onClick={() => onCollapse(!collapsed)}>
        <input
          class="tick"
          type="checkbox"
          checked={ticked}
          aria-label={`Read ${file.path}`}
          title="Read — Space ticks the file you're on"
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => onTick(event.currentTarget.checked)}
        />
        <span class={`chip chip-${file.status}`}>
          {statusLabel[file.status] ?? file.status}
        </span>
        {mechanical !== undefined && (
          <span class="chip chip-mechanical" title={`changed only mechanically: ${mechanical}`}>
            Mechanical
          </span>
        )}
        {changedSince && (
          <span
            class="chip chip-changed"
            title="its diff changed after you ticked it - the diff marks what was ticked and what came since"
          >
            Changed since ticked
            <button
              type="button"
              class="chip-action"
              title="the changes since are read too"
              onClick={(event) => {
                event.stopPropagation();
                markReadAgain(tickKeyOf(file));
              }}
            >
              Mark read
            </button>
          </span>
        )}
        {conflict?.files[file.path] === "conflicted" && (
          <span class="chip chip-conflict" title="git could not merge this file on its own">
            Conflicted
          </span>
        )}
        {conflict?.files[file.path] === "edited" && (
          <span
            class="chip chip-edited"
            title="git merged this file without a conflict (or had nothing to merge) - the resolver changed it anyway"
          >
            Edited past merge
          </span>
        )}
        <button
          type="button"
          class={`path ${copied ? "copied" : ""}`}
          title="Copy path"
          onClick={(event) => {
            event.stopPropagation();
            copyPath();
          }}
        >
          <PathLabel path={file.path} />
        </button>
        {oldPath !== undefined && (
          <span class="renamed-from" title={`renamed from ${oldPath}`}>
            <span class="renamed-from-label">from</span> <PathLabel path={oldPath} />
          </span>
        )}
        <button
          type="button"
          class={`copy-path ${copied ? "copied" : ""}`}
          aria-label={`Copy path: ${file.path}`}
          title="Copy path"
          onClick={(event) => {
            event.stopPropagation();
            copyPath();
          }}
        />
        {href !== undefined && (
          <a
            class="github"
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
          >
            GitHub ↗
          </a>
        )}
        <a
          class="open-in-editor"
          href={editor.href(`${repoRoot}/${file.path}`, firstChangedLine(file.path))}
          onClick={(event) => event.stopPropagation()}
        >
          {editor.label} ↗
        </a>
        {/* a ticked file folds to its heading: the bubble says its notes are
            still there, and whether any wait on an answer */}
        <CommentBubble count={countOfFile(notes, undefined, file.path)} where="this file" />
        {prThreads.length > 0 && (
          <span
            class={`note-count gh-count ${openThreads === 0 ? "all-resolved" : ""}`}
            title={
              `${prThreads.length} GitHub thread(s) on this file` +
              (openThreads === prThreads.length ? "" : `, ${openThreads} unresolved`)
            }
          >
            {openThreads === 0 ? prThreads.length : openThreads}
          </span>
        )}
        <button
          type="button"
          class="caret"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand this file" : "Collapse this file"}
          onClick={(event) => {
            event.stopPropagation();
            onCollapse(!collapsed);
          }}
        >
          {collapsed ? "" : ""}
        </button>
      </div>

      <div class="row-body" hidden={collapsed}>
        <div class="row-summary">
          {file.layers !== undefined && (
            <p class="row-layers">
              changed in{" "}
              {file.layers.map((layer, index) => (
                <>
                  {index > 0 && ", "}
                  <span class="layer-chip" title={layer.name}>
                    {layer.label}
                  </span>
                </>
              ))}
            </p>
          )}
          {imageRow !== undefined ?
            <span class="row-stat">{imageByteStat(imageRow)}</span>
          : <span class="row-stat">
              <span class="stat-add">+{added}</span>{" "}
              <span class="stat-rm">−{removed}</span>
              {moved !== "" && (
                <span
                  class="stat-moved"
                  title="lines the same as code elsewhere in the change, give or take indentation - boxed in the diff"
                >
                  {" "}
                  · {moved}
                </span>
              )}
            </span>
          }
          <p
            class="note"
            dangerouslySetInnerHTML={{ __html: file.note ?? "" }}
          />
          <AlsoEditedIn path={file.path} />
        </div>
        {imageRow !== undefined && imageStats !== undefined && (
          <p class="note img-note-line">{mechanicalNote(imageStats)}</p>
        )}
        <div class="diff">
          <button
            type="button"
            class="diff-toggle"
            aria-expanded={diffOpen}
            onClick={() => onDiff(!diffOpen)}
          >
            <span>
              {imageRow !== undefined ?
                diffOpen ?
                  "Hide image"
                : "Show image"
              : diffOpen ?
                "Hide diff"
              : "Show diff"}
            </span>
          </button>
          {mounted && (
            <div hidden={!diffOpen}>
              {imageRow !== undefined ?
                <ImagePanel path={file.path} row={imageRow} />
              : <MonacoDiff
                  path={file.path}
                  fileKey={fileKey(file)}
                  commit={file.commit}
                  fileStatus={file.status}
                  setCounts={setCounts}
                />
              }
            </div>
          )}
        </div>
        {strandedThreads.length > 0 && (
          <div class="gh-stranded">
            {strandedThreads.map((thread) => (
              <GithubThread key={thread.id} thread={thread} />
            ))}
          </div>
        )}
        {imageRow !== undefined && <ImageFileNote path={file.path} />}
      </div>
    </div>
  );
};
