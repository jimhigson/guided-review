/* the page's one connection to the server: a websocket (liveHub.ts at the
   other end). The server sends its state - all of it once, then a diff each
   time it changes - and this keeps the page's copy of it in `liveStore`,
   the diff applied (stateDiff.ts): every part that didn't change is the very
   same object as before, so whatever draws from a part (useStore with a
   selector) draws again only when that part changes.

   Dropped - the server restarted, the laptop slept - it connects again on
   its own, and the state it is sent then is taken in as the diff from the
   copy here: what didn't change while it was away doesn't redraw.

   The reader's actions go up the same socket (`act`), and come back as what
   they said - what they changed arrives as a diff, like any other change. */

import { reviewId, server } from "./payload.ts";
import { applyDiff, type ClientMessage, diffState, type ServerMessage } from "./stateDiff.ts";
import { makeStore } from "./stores.ts";

export type LiveView = {
  /** what every PR's page shares */
  page: { client?: string; [part: string]: unknown };
  /** each watched review's own, by review id */
  reviews: Record<string, Record<string, unknown> | undefined>;
};

export const liveStore = makeStore<LiveView | undefined>(undefined);

/** a part of the review being read, as the server has it now */
export const reviewPart = <Part,>(view: LiveView | undefined, part: string, review: string = reviewId): Part | undefined =>
  view?.reviews[review]?.[part] as Part | undefined;

export type ActResult = { status: number; result: unknown };

let socket: WebSocket | undefined;
let watching: string[] = [reviewId];
let nextId = 1;
const pending = new Map<number, (done: ActResult) => void>();
let wait = 500;

const connect = (): void => {
  const live = new WebSocket(
    `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/live?reviews=${encodeURIComponent(watching.join(","))}`,
  );
  socket = live;
  live.addEventListener("open", () => {
    wait = 500;
    // what was asked to be watched while connecting
    live.send(JSON.stringify({ type: "watch", reviews: watching } satisfies ClientMessage));
    for (const listener of openListeners) {
      listener();
    }
  });
  live.addEventListener("message", (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data) as ServerMessage;
    if (message.type === "state") {
      const here = liveStore.get();
      const next = message.state as LiveView;
      if (here === undefined) {
        liveStore.set(next);
      } else {
        const ops = diffState(here, next);
        if (ops.length > 0) {
          liveStore.set(applyDiff(here, ops));
        }
      }
    } else if (message.type === "diff") {
      liveStore.set(applyDiff(liveStore.get() ?? { page: {}, reviews: {} }, message.ops));
    } else {
      pending.get(message.id)?.({ status: message.status, result: message.result });
      pending.delete(message.id);
    }
  });
  live.addEventListener("close", () => {
    if (socket === live) {
      socket = undefined;
    }
    // what was asked and not answered: no answer - the caller says so, or
    // asks again, as it would of a server that didn't answer
    for (const answer of pending.values()) {
      answer({ status: 0, result: undefined });
    }
    pending.clear();
    setTimeout(connect, wait);
    wait = Math.min(wait * 2, 5_000);
  });
};

const followers = new Set<() => void>();

/** which reviews the page is reading - sent their parts of the state */
export const watchReviews = (reviews: string[]): void => {
  watching = reviews;
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "watch", reviews } satisfies ClientMessage));
  }
  // the review in view may be another now
  for (const follower of followers) {
    follower();
  }
};

/** what the page draws from a part of the review in view's state, worked
    out again each time the state changes, and when the page switches review */
export const followLive = (follower: () => void): void => {
  followers.add(follower);
  liveStore.subscribe(follower);
  follower();
};

/** one of the reader's actions, done by the server: what it said, once it
    has - status 0 where the server isn't there to say */
/** when the page last moved the repo itself - a commit, an amend, a
    discard, a restack, a switch - whose effect is taken in at once, the
    reader busy or not (repoSync.ts) */
let movedAt = 0;
/** moves sent and not answered yet: however long the server takes over one,
    what it moved is the reader's own doing until a while after it answers */
let movesOut = 0;
const moves = new Set(["held/commit", "held/discard", "restack", "switch", "held/save"]);
export const movedLately = (ms: number): boolean => movesOut > 0 || Date.now() - movedAt < ms;

export const act = (action: string, args: Record<string, unknown>, review: string = reviewId): Promise<ActResult> =>
  new Promise((resolve) => {
    const move = moves.has(action);
    if (move) {
      movedAt = Date.now();
    }
    if (socket?.readyState !== WebSocket.OPEN) {
      resolve({ status: 0, result: undefined });
      return;
    }
    const id = nextId;
    nextId += 1;
    if (move) {
      movesOut += 1;
    }
    pending.set(id, (done) => {
      if (move) {
        movesOut -= 1;
        movedAt = Date.now();
      }
      resolve(done);
    });
    socket.send(JSON.stringify({ type: "do", id, action, review, args } satisfies ClientMessage));
  });

const openListeners = new Set<() => void>();

/** told each time the socket is open again - what couldn't be sent while
    it was down goes then */
export const onLiveOpen = (listener: () => void): void => {
  openListeners.add(listener);
};

/** a review's parts of the state, once the server has sent them all - or
    false after `ms`, where it hasn't. Asked of a review being switched to,
    it is watched as well as the one in view until then */
export const reviewArrived = (review: string, parts: readonly string[], ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const has = (): boolean => parts.every((part) => reviewPart(liveStore.get(), part, review) !== undefined);
    if (has()) {
      resolve(true);
      return;
    }
    if (!watching.includes(review)) {
      watchReviews([...watching, review]);
    }
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, ms);
    const stop = liveStore.subscribe(() => {
      if (has()) {
        clearTimeout(timer);
        stop();
        resolve(true);
      }
    });
  });

/** connects, where the page is served - a page opened as a file has no server */
export const startLive = (): void => {
  if (server !== undefined && socket === undefined) {
    connect();
  }
};
