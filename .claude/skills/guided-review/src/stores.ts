/* a store the imperative side can share with the component tree: monaco's view
   zones and the server poll live outside preact - they push into these, and
   anything rendered from them re-renders */

import { useEffect, useRef, useState } from "preact/hooks";

export type Store<T> = {
  get: () => T;
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
};

export const makeStore = <T,>(initial: T): Store<T> => {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** a store's value, rendering again when it changes - or, given `select`,
    the part of it a component draws from, rendering again only when that
    part changes (by `equal`): a row that reads its own file's notes isn't
    drawn again for a note on another file */
export function useStore<T>(store: Store<T>): T;
export function useStore<T, S>(store: Store<T>, select: (value: T) => S, equal?: (a: S, b: S) => boolean): S;
export function useStore<T, S>(store: Store<T>, select?: (value: T) => S, equal: (a: S, b: S) => boolean = Object.is): T | S {
  const [, bump] = useState(0);
  const pick = useRef(select);
  pick.current = select;
  /** the store's value as last drawn, and the part of it picked */
  const drawn = useRef<T | undefined>(undefined);
  const seen = useRef<S | undefined>(undefined);
  useEffect(() => {
    const follow = (caughtUp: boolean): void => {
      const choose = pick.current;
      if (choose === undefined) {
        // set is said: a store set to what it holds, changed in place, too
        if (!caughtUp || store.get() !== drawn.current) {
          bump((version) => version + 1);
        }
        return;
      }
      const next = choose(store.get());
      if (!equal(seen.current as S, next)) {
        seen.current = next;
        bump((version) => version + 1);
      }
    };
    const stop = store.subscribe(() => follow(false));
    // subscribed only now, after the paint: a change since the component
    // was drawn - an answer from the server just as it came up - would be
    // missed, and the component drawn from what was before until the next
    follow(true);
    return stop;
  }, [store]);
  drawn.current = store.get();
  if (select === undefined) {
    return drawn.current;
  }
  const now = select(drawn.current);
  seen.current = now;
  return now;
}

/** the same, as JSON says - for small slices built afresh each time */
export const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** bumped whenever the page's file data changes under it - a file changing on
    disk, the base moving, files coming into scope - so whatever was rendered
    from that data (counts, chips, the file list itself) renders again */
export const payloadVersionStore = makeStore(0);

export const bumpPayloadVersion = (): void => payloadVersionStore.set(payloadVersionStore.get() + 1);

export type ToastKind = "done" | "info" | "warn";

export type ToastAction = { label: string; onClick: () => void };

export type Toast = {
  id: number;
  text: string;
  kind: ToastKind;
  leaving: boolean;
  actions?: ToastAction[];
};

export const toastStore = makeStore<Toast[]>([]);

let lastToastId = 0;

const hideToast = (id: number): void => {
  toastStore.set(
    toastStore.get().map((entry) => (entry.id === id ? { ...entry, leaving: true } : entry)),
  );
};

const removeToast = (id: number): void => {
  toastStore.set(toastStore.get().filter((entry) => entry.id !== id));
};

/** dismiss immediately - what an action button does with its own toast, so it
    doesn't linger after being acted on */
export const dismissToast = (id: number): void => {
  removeToast(id);
};

type DismissTimers = { hideTimer: ReturnType<typeof setTimeout>; removeTimer: ReturnType<typeof setTimeout> };

const scheduleAutoDismiss = (id: number, onRemoved?: () => void): DismissTimers => ({
  hideTimer: setTimeout(() => hideToast(id), 7_000),
  removeTimer: setTimeout(() => {
    removeToast(id);
    onRemoved?.();
  }, 7_600),
});

/** says what was just done, with a way to take it back - gone on the usual
    timer all the same, since nothing waits on the answer */
export const toastUndoable = (text: string, undo: () => void): number => {
  const id = (lastToastId += 1);
  toastStore.set([...toastStore.get(), { id, text, kind: "info", leaving: false, actions: [{ label: "Undo", onClick: undo }] }]);
  scheduleAutoDismiss(id);
  return id;
};

/** a toast carrying actions asks for a decision, so it waits for one rather
    than vanishing on the usual timer. Returns the new toast's id, for a
    caller that wants to replace or dismiss it later */
export const toast = (text: string, kind: ToastKind = "info", actions?: ToastAction[]): number => {
  const id = (lastToastId += 1);
  toastStore.set([...toastStore.get(), { id, text, kind, leaving: false, actions }]);
  if (actions === undefined || actions.length === 0) {
    scheduleAutoDismiss(id);
  }
  return id;
};
