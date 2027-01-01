import { useLayoutEffect, useRef, useState } from "preact/hooks";

import { awaitingReply, isAcked, isClosed, listeningStore, messagesOf, noAgent, noteAt, notesStore, sayOnNote, setClosed } from "../notes.ts";
import { server } from "../payload.ts";
import { offlineStore } from "../offline.ts";
import { makeStore, useStore } from "../stores.ts";
import { stateOfNote } from "../commentCounts.ts";
import { StateBubble } from "./CommentBubble.tsx";
import { CopyCommentLink } from "./CopyCommentLink.tsx";
import { Markdown } from "./Markdown.tsx";

/** what has been typed but not sent, so a redraw mid-sentence loses nothing */
const drafts = new Map<string, string>();

/** the agent picked to send the next word to, likewise */
const picks = new Map<string, string>();

/** the named agent an `@name` in what was typed sends it to */
const mentionIn = (text: string, names: string[]): string | undefined =>
  names.find((name) => new RegExp(`(^|[^\\w.-])@${name.replace(/[.-]/g, "\\$&")}(?![\\w.-])`).test(text));

/** the one line whose box should take the caret on this draw */
let focusLine: number | undefined;

export const focusNoteOnLine = (line: number): void => {
  focusLine = line;
};

/** the thread just gone to from the comments menu, lit for a moment so it's
    plain which of a file's it is */
const goneToStore = makeStore<string | undefined>(undefined);
let goneToTimer: ReturnType<typeof setTimeout> | undefined;

export const flashNote = (path: string, line: number): void => {
  clearTimeout(goneToTimer);
  goneToStore.set(`${path}:${line}`);
  goneToTimer = setTimeout(() => goneToStore.set(undefined), 2_500);
};

/** over a thread whose line is folded away in an unchanged stretch, drawn
    at the fold instead: which line, and a way to show it */
export const FoldedLine = ({ line, show }: { line: number; show: () => void }) => (
  <div class="note-folded">
    On line {line}, in the unchanged lines folded here.{" "}
    <button type="button" class="note-show-line" onClick={show}>
      Show the line
    </button>
  </div>
);

export type NoteZoneProps = {
  path: string;
  line: number;
  /** its line is folded away in an unchanged stretch: how to show it */
  folded?: () => void;
  /** the zone is finished with: rebuild them */
  done: () => void;
  /** the commit the row reads, recorded with what the reviewer says */
  commit?: string;
};

/**
 * the note ui that sits in a monaco view zone under its line: the thread so
 * far, and a box that is always open, because replying is the point rather
 * than a mode you have to enter
 */
export const NoteZone = ({ path, line, done, commit, folded }: NoteZoneProps) => {
  useStore(notesStore);
  const offline = useStore(offlineStore);
  const note = noteAt(path, line);
  const messages = messagesOf(note);
  const draftKey = `${path}:${line}`;
  const goneTo = useStore(goneToStore, (gone) => gone === draftKey);
  const [draft, setDraft] = useState(drafts.get(draftKey) ?? "");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // several agents listening: who the thread is for, and who it can go to
  const listening = useStore(listeningStore);
  const sentTo = note?.to;
  const names = [...new Set([...Object.keys(listening), ...(sentTo === undefined || sentTo === noAgent ? [] : [sentTo])])].sort();
  const [pick, setPick] = useState(picks.get(draftKey));

  // only the box just opened takes the caret - a poll redrawing every zone must
  // not steal it from wherever you are typing
  useLayoutEffect(() => {
    if (focusLine !== line) {
      return;
    }
    focusLine = undefined;
    // monaco puts a zone's dom into the document on its own render frame, not
    // when the zone is added, and focusing an element that is not in the
    // document yet does nothing at all - so ask until it takes
    let attempts = 0;
    const takeCaret = () => {
      const textarea = textareaRef.current;
      if (textarea === null) {
        return;
      }
      textarea.focus();
      if (document.activeElement !== textarea && (attempts += 1) < 10) {
        requestAnimationFrame(takeCaret);
      }
    };
    takeCaret();
  }, [line]);

  const send = () => {
    // picked, else named in it - and only said where it moves the thread
    const chosen = pick ?? mentionIn(draft, names);
    sayOnNote(path, line, draft, commit, chosen === undefined || chosen === (sentTo ?? "") ? undefined : chosen);
    drafts.delete(draftKey);
    picks.delete(draftKey);
    setPick(undefined);
    // the zone is the same one after the send - it keeps the caret itself
    done();
  };

  const type = (value: string) => {
    drafts.set(draftKey, value);
    setDraft(value);
  };

  // closing is kept with the note, not in this zone: a poll's redraw remounts
  // every zone, and every bubble counts a closed thread as resolved
  const closeConversation = () => setClosed(path, line, true);
  const reopen = () => setClosed(path, line, false);

  // the zone's own dom node belongs to monaco, which writes an inline display
  // onto it - so the layout lives on a wrapper of ours inside it
  if (isClosed(note)) {
    return (
      <div class={`note-zone note-zone-closed ${goneTo ? "is-gone-to" : ""}`}>
        {folded !== undefined && <FoldedLine line={line} show={folded} />}
        <button type="button" class="note-reopen" onClick={reopen}>
          <StateBubble state="resolved" />
          {messages.length} note{messages.length === 1 ? "" : "s"} · closed · reopen
        </button>
        <CopyCommentLink id={note?.id} />
      </div>
    );
  }

  return (
    <div class={`note-zone ${goneTo ? "is-gone-to" : ""}`}>
      {folded !== undefined && <FoldedLine line={line} show={folded} />}
      {messages.length > 0 && (
        <div class="note-thread">
          {messages.map((message, index) => (
            <div class={`note-message note-from-${message.from}`} key={index}>
              {index === 0 && note !== undefined && <StateBubble state={stateOfNote(note)} />}
              <span class="note-who">{message.from === "agent" ? (message.agent ?? "agent") : "you"}</span>
              {/* an agent writes markdown - code, lists, links - and it reads as
                  that; what the reviewer typed is shown as typed */}
              {message.from === "agent" ?
                <Markdown text={message.text} />
              : <span class="note-text">{message.text}</span>}
            </div>
          ))}
          {sentTo === noAgent && (
            <div class="note-pending note-own">
              <span>kept for you — sent to no agent</span>
            </div>
          )}
          {awaitingReply(messages, note) &&
            (offline ?
              <div class="note-pending">
                <span>saved locally — an agent will pick this up later</span>
              </div>
            : isAcked(note, messages) ?
              <div class="note-pending">
                <span class="dots">
                  <i />
                  <i />
                  <i />
                </span>
                <span>{sentTo ?? "the agent"} is on it — the reply lands here</span>
              </div>
            : <div class="note-pending note-unacked">
                <span>
                  {sentTo === undefined ?
                    "sent — waiting for an agent to notice"
                  : listening[sentTo] === "listening" ?
                    `sent to ${sentTo} — waiting for them to notice`
                  : listening[sentTo] === "busy" ?
                    `sent to ${sentTo}, who is busy — they get it on their next wait`
                  : `sent to ${sentTo}, who isn't listening — send it to another agent below`}
                </span>
              </div>)}
        </div>
      )}

      <textarea
        ref={textareaRef}
        rows={2}
        value={draft}
        placeholder={
          messages.length > 0 ? "reply…"
            // line 0 is a whole-file note: images have no lines to note on
          : line === 0 ? "note on this file — ask for a change, or say what you think"
          : `note on line ${line} — ask for a change, or say what you think`
        }
        onInput={(event) => type(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            send();
          }
        }}
      />

      <div class="note-actions">
        <button type="button" onClick={send}>
          Send
        </button>
        {server !== undefined && (
          <label class="note-to">
            to
            <select
              aria-label="send to"
              value={pick ?? sentTo ?? ""}
              onChange={(event) => {
                picks.set(draftKey, event.currentTarget.value);
                setPick(event.currentTarget.value);
              }}
            >
              <option value="">{sentTo === undefined || sentTo === noAgent ? "any agent" : "any agent (first to claim)"}</option>
              {names.map((name) => (
                <option value={name} key={name}>
                  {name}
                  {listening[name] === "listening" ? "" : listening[name] === "busy" ? " (busy)" : " (away)"}
                </option>
              ))}
              <option value={noAgent}>no agent — just for you</option>
            </select>
          </label>
        )}
        {messages.length === 0 ?
          <button
            type="button"
            onClick={() => {
              drafts.delete(draftKey);
              done();
            }}
          >
            Cancel
          </button>
        : <button type="button" onClick={closeConversation}>
            Close conversation
          </button>
        }
        <CopyCommentLink id={note?.id} />
        <span class="note-stamp">
          {line === 0 ? "whole file" : `line ${line}`} · ⌘↵ sends
        </span>
      </div>
    </div>
  );
};
