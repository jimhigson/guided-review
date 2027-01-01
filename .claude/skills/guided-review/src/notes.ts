/* A note belongs to a line of the modified side, and is a thread: what you
   asked for, and what the agent said back. Served, they persist to a json file
   beside the review; without a server there is nowhere for them to go, so the
   whole note-authoring surface stays off. */

import { noAgent } from "./ReviewPayload.ts";
import { act, followLive, liveStore, onLiveOpen, reviewPart } from "./live.ts";
import { reviewId, server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";
import { newCommentId } from "./commentIds.ts";

export type NoteMessage = {
  /** its own id (commentIds.ts), which a link to it names */
  id?: string;
  from: "agent" | "reviewer";
  text: string;
  /** the agent asked something rather than reporting what it did */
  asking?: boolean;
  /** what the reviewer was reading when they wrote it: a commit, or held
      edits (`held:<branch>`) - absent reading the PR whole. Where an edit
      they ask for belongs, as their own would go from that row */
  commit?: string;
  /** the named agent that wrote it (`reply.ts --as`) */
  agent?: string;
};

export type Note = {
  /** the thread's id (commentIds.ts), which a link to it names */
  id?: string;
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
  /** the named agent the thread is for: the one the reviewer sent it to, or
      that claimed it first (agents.ts) - absent, whichever agent claims it;
      `noAgent`, none: the reviewer's own */
  to?: string;
};

export type Notes = Record<string, Note[]>;

/** the threads agents are to hear of: all but those sent to no agent */
export { noAgent };

export const forAgents = (notes: Notes): Notes =>
  Object.fromEntries(
    Object.entries(notes)
      .map(([path, forPath]) => [path, forPath.filter((note) => note.to !== noAgent)] as const)
      .filter(([, forPath]) => forPath.length > 0),
  );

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

/* Served, the notes are the server's: the review's notes file, which agents
   write too (reply.ts, ackNote.ts), sent over the socket (live.ts) as the
   review's `notes` whenever it changes. What the reviewer says goes up as an
   action, and shows at once, laid over the server's notes until they have
   it. Said while the socket is down, it goes once it is back. */

/** something the reviewer said or did on a thread that the server hasn't
    answered yet: `apply` shows it meanwhile */
type Said = { review: string; action: string; args: Record<string, unknown>; apply: (notes: Notes) => Notes; sent: boolean; tries: number };
const saying: Said[] = [];
let sayingChanged = 0;

/** told when the notes change other than by the reviewer's own word here -
    an agent's reply: open editors draw their threads again */
const fromElsewhere = new Set<() => void>();
export const onNotesFromElsewhere = (listener: () => void): void => {
  fromElsewhere.add(listener);
};

let notesFrom: { notes: unknown; review: string; saying: number } | undefined;

/** the server's notes for the review in view, with what the reviewer said
    that it hasn't answered yet laid over them */
const followNotes = (): void => {
  const fromServer = reviewPart<Notes>(liveStore.get(), "notes");
  const from = { notes: fromServer, review: reviewId, saying: sayingChanged };
  if (notesFrom !== undefined && from.notes === notesFrom.notes && from.review === notesFrom.review && from.saying === notesFrom.saying) {
    return;
  }
  const serverMoved = notesFrom === undefined || from.notes !== notesFrom.notes || from.review !== notesFrom.review;
  notesFrom = from;
  const next = saying.filter((said) => said.review === reviewId).reduce((notes, said) => said.apply(notes), fromServer ?? {});
  if (JSON.stringify(next) === JSON.stringify(notesStore.get())) {
    return;
  }
  notesStore.set(next);
  if (serverMoved) {
    for (const listener of fromElsewhere) {
      listener();
    }
  }
};

const sendSaid = (said: Said): void => {
  said.sent = true;
  void act(said.action, said.args, said.review).then(({ status, result }) => {
    if (status === 0) {
      // the server isn't there to answer: said again once it is
      said.sent = false;
      return;
    }
    if (status === 503 && said.tries < 20) {
      // an agent was writing the notes that instant
      said.tries += 1;
      setTimeout(() => sendSaid(said), 150);
      return;
    }
    saying.splice(saying.indexOf(said), 1);
    sayingChanged += 1;
    followNotes();
    if (status !== 200) {
      // silence here would be the worst kind: the note looks written and isn't
      toast(`The note isn't saved: ${(result as { error?: string } | undefined)?.error ?? `the review server answered ${status}`}.`, "warn");
    }
  });
};

if (server !== undefined) {
  followLive(followNotes);
  onLiveOpen(() => {
    for (const said of saying.filter((each) => !each.sent)) {
      sendSaid(said);
    }
  });
}

const say = (action: string, args: Record<string, unknown>, apply: (notes: Notes) => Notes): void => {
  if (server === undefined) {
    return;
  }
  const said: Said = { review: reviewId, action, args, apply, sent: false, tries: 0 };
  saying.push(said);
  sayingChanged += 1;
  followNotes();
  sendSaid(said);
};

/** closes a thread, or opens it again - kept with the note, so every bubble,
    a reload and the agent all see it */
export const setClosed = (path: string, line: number, closed: boolean): void => {
  if (noteAt(path, line) === undefined) {
    return;
  }
  say("note-close", { path, line, closed }, (notes) => {
    const note = (notes[path] ?? []).find((each) => each.line === line);
    if (note === undefined) {
      return notes;
    }
    const { closedThrough: _was, ...rest } = note;
    const updated: Note = closed ? { ...rest, closedThrough: messagesOf(note).length } : rest;
    return { ...notes, [path]: (notes[path] ?? []).map((each) => (each === note ? updated : each)) };
  });
};

/** `to`: the named agent it is sent to, or "" for whichever claims it
    first - left out, it goes where the thread went before */
export const sayOnNote = (path: string, line: number, text: string, commit?: string, to?: string): void => {
  if (text.trim() === "") {
    return;
  }
  // made here, and sent: the server keeps the same ones, so the page's own
  // copy and the server's agree from the start
  const noteId = newCommentId("note");
  const messageId = newCommentId("message");
  const said: NoteMessage = { id: messageId, from: "reviewer", text, ...(commit === undefined ? {} : { commit }) };
  const sentTo = (note: Note): Note => {
    if (to === undefined) {
      return note;
    }
    const { to: _was, ...rest } = note;
    return to === "" ? rest : { ...rest, to };
  };
  say("note-say", { path, line, text, noteId, messageId, ...(commit === undefined ? {} : { commit }), ...(to === undefined ? {} : { to }) }, (notes) => {
    const forPath = notes[path] ?? [];
    const note = forPath.find((each) => each.line === line);
    // the server has it already: its state came before its answer
    if (messagesOf(note).some((message) => message.id === messageId) || (messagesOf(note).at(-1)?.from === "reviewer" && messagesOf(note).at(-1)?.text === text)) {
      return notes;
    }
    const updated =
      note === undefined ?
        [...forPath, sentTo({ id: noteId, line, messages: [said] })].sort((a, b) => a.line - b.line)
      : forPath.map((each) => (each === note ? sentTo({ ...each, line, messages: [...messagesOf(each), said] }) : each));
    return { ...notes, [path]: updated };
  });
};

/** the named agents listening on the review, as the server has them */
export type Listening = Record<string, "listening" | "busy" | "away">;

const noListeners: Listening = {};

export const listeningStore = makeStore<Listening>(noListeners);

if (server !== undefined) {
  followLive(() => {
    const now = reviewPart<Listening>(liveStore.get(), "listening") ?? noListeners;
    if (JSON.stringify(now) !== JSON.stringify(listeningStore.get())) {
      listeningStore.set(now);
    }
  });
}

/** the notes as an agent would be handed them: a thread sent to no agent is
    left out */
export const notesAsMarkdown = (): string =>
  Object.entries(forAgents(notesStore.get()))
    .map(
      ([path, forPath]) =>
        `### ${path}\n` +
        forPath
          .map((note) =>
            messagesOf(note)
              .map((message, index) =>
                index === 0 ?
                  `- L${note.line}: ${message.text}`
                : `  - ${message.agent ?? message.from}: ${message.text}`,
              )
              .join("\n"),
          )
          .join("\n"),
    )
    .join("\n\n");

/** the thread's last word is the reviewer's, so a reply is coming - unless
    it was sent to no agent */
export const awaitingReply = (messages: NoteMessage[], note?: Note): boolean =>
  note?.to !== noAgent &&
  server !== undefined && messages.length > 0 && messages[messages.length - 1]?.from !== "agent";

/** an agent has confirmed it has seen every message in the thread so far -
    distinct from a reply, which answers the request rather than just
    admitting to having read it */
export const isAcked = (note: Note | undefined, messages: NoteMessage[]): boolean =>
  (note?.ackedThrough ?? 0) >= messages.length;
