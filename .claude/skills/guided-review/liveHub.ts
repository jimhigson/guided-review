/* the page's state, held here, and sent to every open page over its one
   socket (liveSocket.ts): the whole of it as a page connects, then a diff
   (src/stateDiff.ts) each time any of it changes - nothing is sent where
   nothing changed. Whatever the server learns - a file changed on disk, a
   note written, a branch moved, a PR joining the stack - it says by setting
   its part of the state here; it never tells a page in any other way.

   The state has two halves: `page`, what every PR's page shares (the stack,
   the checkout, which page code is served), and `reviews`, each review's
   own, by review id. A page is sent the reviews it watches - the one being
   read - and so each socket is sent its own diff: of what it was sent last
   against what it would be sent now. Both are mostly the very same objects
   (withValueAt keeps every object off the path it changes), so the diff
   only walks what changed.

   The page's actions come back the same way: `do`, with an id, answered
   `done` with the same id and what came of it. What an action changes, the
   page sees as the diff it makes, like any other change. */

import { type LiveSocket } from "./liveSocket.ts";
import { type ClientMessage, diffState, type Path, type ServerMessage, withValueAt } from "./src/stateDiff.ts";

export type LiveState = { page: Record<string, unknown>; reviews: Record<string, Record<string, unknown>> };

/** an action of the page's, done: how it went (an http status, as the
    actions had), and what it said */
export type ActionResult = { status: number; result: unknown };

type Watcher = { socket: LiveSocket; reviews: Set<string>; seen: unknown; version: number };

export class LiveHub {
  #state: LiveState = { page: {}, reviews: {} };
  #watchers = new Set<Watcher>();
  #pending = false;
  readonly #act: (action: string, review: string | undefined, args: Record<string, unknown>) => Promise<ActionResult>;
  /** told which reviews a page is watching, before it is sent their state,
      so their state can be read in (liveReviews.ts) */
  onWatching: (reviews: string[]) => void = () => {};

  constructor(act: (action: string, review: string | undefined, args: Record<string, unknown>) => Promise<ActionResult>) {
    this.#act = act;
  }

  /** the state as it is now */
  get state(): LiveState {
    return this.#state;
  }

  /** the reviews some page is reading now - what is worth working out for */
  watched(): Set<string> {
    return new Set([...this.#watchers].flatMap((watcher) => [...watcher.reviews]));
  }

  /** whether any page is open on the server at all */
  get open(): boolean {
    return this.#watchers.size > 0;
  }

  #onWatch: (() => void)[] = [];

  /** told when a page comes, or reads another review: what it reads is
      worth working out now, not at the next round */
  onWatch(listener: () => void): void {
    this.#onWatch.push(listener);
  }

  #watchChanged(): void {
    for (const listener of this.#onWatch) {
      listener();
    }
  }

  /** a part every PR's page shares, as it is now */
  setPage(key: string, value: unknown): void {
    this.#set(["page", key], value);
  }

  /** a part of one review's state, as it is now */
  setReview(review: string, key: string, value: unknown): void {
    this.#set(["reviews", review, key], value);
  }

  #set(path: Path, value: unknown): void {
    const next = withValueAt(this.#state, path, value);
    if (diffState(this.#state, next).length === 0) {
      return;
    }
    this.#state = next;
    // everything set in one go of the server's goes out as one diff
    if (!this.#pending) {
      this.#pending = true;
      queueMicrotask(() => {
        this.#pending = false;
        for (const watcher of this.#watchers) {
          this.#sendTo(watcher);
        }
      });
    }
  }

  #viewOf(watcher: Watcher): LiveState {
    return {
      page: this.#state.page,
      reviews: Object.fromEntries(
        [...watcher.reviews].flatMap((id) => (this.#state.reviews[id] === undefined ? [] : [[id, this.#state.reviews[id]]])),
      ),
    };
  }

  #say(watcher: Watcher, message: ServerMessage): void {
    watcher.socket.send(JSON.stringify(message));
  }

  #sendTo(watcher: Watcher): void {
    const view = this.#viewOf(watcher);
    const ops = diffState(watcher.seen, view);
    if (ops.length === 0) {
      return;
    }
    watcher.seen = view;
    watcher.version += 1;
    this.#say(watcher, { type: "diff", version: watcher.version, ops });
  }

  /** a page's socket, watching the reviews it reads: sent the state as it
      is, then every diff of it */
  join(socket: LiveSocket, reviews: string[]): void {
    const watcher: Watcher = { socket, reviews: new Set(reviews), seen: undefined, version: 0 };
    this.#watchers.add(watcher);
    this.onWatching(reviews);
    watcher.seen = this.#viewOf(watcher);
    this.#say(watcher, { type: "state", version: 0, state: watcher.seen });
    this.#watchChanged();
    socket.onClose(() => this.#watchers.delete(watcher));
    socket.onMessage((text) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(text) as ClientMessage;
      } catch {
        return;
      }
      if (message.type === "watch") {
        watcher.reviews = new Set(message.reviews);
        this.onWatching(message.reviews);
        this.#sendTo(watcher);
        this.#watchChanged();
        return;
      }
      if (message.type === "do") {
        void this.#act(message.action, message.review, message.args ?? {})
          .catch((error: unknown) => ({ status: 500, result: { error: (error as Error).message.split("\n")[0] } }))
          .then((done) => this.#say(watcher, { type: "done", id: message.id, status: done.status, result: done.result }));
      }
    });
  }
}
