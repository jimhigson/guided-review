/* A note belongs to a line of the modified side, and is a thread: what you
   asked for, and what the agent said back. Served, they persist to a json file
   beside the review; without a server there is nowhere for them to go, so the
   whole note-authoring surface stays off. */

import { reviewId, server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";

/** notes belong to one review of the page - the server routes on this */
const notesUrl = (): string => `/notes?review=${encodeURIComponent(reviewId)}`;

export type NoteMessage = {
  from: "agent" | "reviewer";
  text: string;
  /** the agent asked something rather than reporting what it did */
  asking?: boolean;
  /** what the reviewer was reading when they wrote it: a commit, or held
      edits (`held:<branch>`) - absent reading the PR whole. Where an edit
      they ask for belongs, as their own would go from that row */
  commit?: string;
};

export type Note = {
  line: number;
  messages?: NoteMessage[];
  /** the single-text shape a note started as */
  text?: string;
  /** how many messages existed when an agent last confirmed it's on this
      thread - behind messages.length again the moment a new one arrives, so
      an old ack can never be mistaken for having seen a later message */
  ackedThrough?: number;
  /** how many messages the thread had when the reviewer closed it: closed -
      resolved, whoever spoke last - until a message comes after that, which
      opens it again, being news */
  closedThrough?: number;
};

export type Notes = Record<string, Note[]>;

export const notesStore = makeStore<Notes>({});

export const notesFor = (path: string): Note[] => notesStore.get()[path] ?? [];

export const noteAt = (path: string, line: number): Note | undefined =>
  notesFor(path).find((note) => note.line === line);

/** the single-text shape a note started as reads as its first message */
export const messagesOf = (note: Note | undefined): NoteMessage[] =>
  note === undefined ? []
  : note.messages ?? (note.text === undefined ? [] : [{ from: "reviewer", text: note.text }]);

/** the reviewer closed the thread, and nothing has been said on it since */
export const isClosed = (note: Note | undefined): boolean =>
  note?.closedThrough !== undefined && note.closedThrough >= messagesOf(note).length;

/** closes a thread, or opens it again - kept with the note, so every bubble,
    a reload and the agent all see it */
export const setClosed = (path: string, line: number, closed: boolean): void => {
  const note = noteAt(path, line);
  if (note === undefined) {
    return;
  }
  const { closedThrough: _was, ...rest } = note;
  const updated: Note = closed ? { ...rest, closedThrough: messagesOf(note).length } : rest;
  notesStore.set({ ...notesStore.get(), [path]: notesFor(path).map((each) => (each.line === line ? updated : each)) });
  saveNotes();
};

/** a served review's notes - asked for before the page switches to it */
export const fetchNotes = async (id: string): Promise<Notes> => {
  const response = await fetch(`/notes?review=${encodeURIComponent(id)}`).catch(() => undefined);
  return response?.ok === true ? ((await response.json().catch(() => ({}))) as Notes) : {};
};

/** the review in view's notes */
export const loadNotes = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const forReview = reviewId;
  const read = await fetchNotes(forReview);
  if (reviewId === forReview) {
    notesStore.set(read);
  }
};

export const saveNotes = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const response = await fetch(notesUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify(notesStore.get()),
  }).catch(() => undefined);

  // silence here would be the worst kind: the note looks written and isn't
  if (response?.ok !== true) {
    toast(
      response === undefined ?
        "The note isn't saved yet - the review server isn't answering. It's kept here and saved once the server's back."
      : `The note isn't saved yet - the review server answered ${response.status}. It's kept here and saved with your next note.`,
      "warn",
    );
  }
};

export const sayOnNote = (path: string, line: number, text: string, commit?: string): void => {
  if (text.trim() === "") {
    return;
  }
  const forPath = notesFor(path);
  const said: NoteMessage = { from: "reviewer", text, ...(commit === undefined ? {} : { commit }) };
  const updated =
    noteAt(path, line) === undefined ?
      [...forPath, { line, messages: [said] }].sort((a, b) => a.line - b.line)
    : forPath.map((note) =>
        note.line === line ? { ...note, line, messages: [...messagesOf(note), said] } : note,
      );
  notesStore.set({ ...notesStore.get(), [path]: updated });
  saveNotes();
};

export const notesAsMarkdown = (): string =>
  Object.entries(notesStore.get())
    .map(
      ([path, forPath]) =>
        `### ${path}\n` +
        forPath
          .map((note) =>
            messagesOf(note)
              .map((message, index) =>
                index === 0 ?
                  `- L${note.line}: ${message.text}`
                : `  - ${message.from}: ${message.text}`,
              )
              .join("\n"),
          )
          .join("\n"),
    )
    .join("\n\n");

/** the thread's last word is the reviewer's, so a reply is coming */
export const awaitingReply = (messages: NoteMessage[]): boolean =>
  server !== undefined && messages.length > 0 && messages[messages.length - 1]?.from !== "agent";

/** an agent has confirmed it has seen every message in the thread so far -
    distinct from a reply, which answers the request rather than just
    admitting to having read it */
export const isAcked = (note: Note | undefined, messages: NoteMessage[]): boolean =>
  (note?.ackedThrough ?? 0) >= messages.length;
