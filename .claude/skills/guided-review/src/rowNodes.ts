/* which file the reader is on, and how to get to one.
 *
 * Rows register themselves here as they mount, and the watcher observes
 * whatever is registered whenever it is registered - rows are remounted (the
 * layout changing under a window resize does it), and an observer that only
 * ever saw the first set of nodes would go on watching detached ones and quietly
 * stop tracking the reading.
 */

/** every rendered file row, so the contents can scroll to one by id */
const rowNodes = new Map<string, HTMLElement>();

const inView = new Set<string>();

let observer: IntersectionObserver | undefined;

/** a file gone to - clicked in the contents, landed on from a url - is the
    current one until the reader moves the page themselves: whatever rows
    cross the viewport as it scrolls there, or as editors above it load and
    push it about, it stays the one being read, Space ticks it, and the page
    keeps it where it was put */
let held: string | undefined;

const navigationKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const typingInto = "input, textarea, select, [contenteditable=''], [contenteditable='true'], .monaco-editor";

/** the reader moving the page: what is read is what they move to */
const letGo = (): void => {
  if (held === undefined) {
    return;
  }
  held = undefined;
  report?.();
};
for (const event of ["wheel", "touchmove"]) {
  window.addEventListener(event, letGo, { capture: true, passive: true });
}
window.addEventListener(
  "keydown",
  (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (navigationKeys.has(event.key) && target?.closest(typingInto) == null && target?.closest("[role='tree']") == null) {
      letGo();
    }
  },
  { capture: true },
);
// a drag of the page's scrollbar: a press outside anything drawn in it
window.addEventListener(
  "pointerdown",
  (event) => {
    if (event.target === document.documentElement) {
      letGo();
    }
  },
  { capture: true },
);

export const holdActiveFile = (id: string): void => {
  held = id;
};

/** going somewhere no row is - a comment on a file the change no longer
    has: the file held is let go, so nothing pulls the page back to it */
export const letGoOfRow = (): void => letGo();

/** the file being held as the one read, if one is */
export const heldFile = (): string | undefined => held;

export const registerRow = (id: string, node: HTMLElement): void => {
  node.dataset.rowId = id;
  rowNodes.set(id, node);
  observer?.observe(node);
};

export const unregisterRow = (id: string, node: HTMLElement): void => {
  rowNodes.delete(id);
  inView.delete(id);
  observer?.unobserve(node);
};

/** the row at the top of the screen, just under the header, and how far
    down the screen its top is - where the reader is, to come back to */
export const rowAtTop = (): { id: string; top: number } | undefined => {
  const header = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
  let best: { id: string; top: number } | undefined;
  for (const [id, node] of rowNodes) {
    const box = node.getBoundingClientRect();
    if (box.height === 0 || box.bottom <= header) {
      continue;
    }
    if (best === undefined || box.top < best.top) {
      best = { id, top: box.top };
    }
  }
  return best;
};

/** a row's top on screen, while it is drawn */
export const rowTopOf = (id: string): number | undefined => {
  const node = rowNodes.get(id);
  return node === undefined || !node.isConnected ? undefined : node.getBoundingClientRect().top;
};

/** how far below the top of the window a row is put: under the header */
const headerBottom = (): number => document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;

/** a place in a row to go to rather than its top - a line of its diff: how
    far down the screen it is now, or undefined until that can be told (the
    row's editor not built yet) */
export type RowPlace = () => number | undefined;

/** where a place gone to is put: a little under the header, so the lines
    before it show too */
const placeTop = (): number => headerBottom() + Math.min(160, (window.innerHeight - headerBottom()) / 4);

/** how long a place is waited for, its row held meanwhile - an editor can
    take a while to build on a busy machine */
const placeWait = 8_000;

/** scrolls to a row, smoothly - or to a place in it - and once there, keeps
    it there as whatever is above it settles (a diff opening, an editor
    loading, a chapter drawing), for as long as it is the file held and a
    little while. A place not known yet holds the row's top until it is */
export const scrollToRow = (id: string, place?: RowPlace): void => {
  const node = rowNodes.get(id);
  if (node === undefined) {
    return;
  }
  const at = place?.();
  if (at === undefined) {
    node.scrollIntoView({ block: "start", behavior: "smooth" });
  } else {
    window.scrollBy({ top: at - placeTop(), behavior: "smooth" });
  }
  let found = at !== undefined;
  let started = false;
  const keep = (): void => {
    if (started) {
      return;
    }
    started = true;
    const gaveUp = performance.now() + placeWait;
    let until = performance.now() + 1_500;
    const step = (): void => {
      const now = rowNodes.get(id);
      if (held !== id || now === undefined || !now.isConnected) {
        return;
      }
      const there = place?.();
      if (there !== undefined && !found) {
        found = true;
        until = performance.now() + 1_500;
      }
      const off = there === undefined ? now.getBoundingClientRect().top - headerBottom() : there - placeTop();
      if (Math.abs(off) > 2) {
        window.scrollBy({ top: off, behavior: "instant" });
      }
      if (performance.now() < until || (place !== undefined && !found && performance.now() < gaveUp)) {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  };
  if ("onscrollend" in window) {
    window.addEventListener("scrollend", keep, { once: true });
    // a place in a row already on screen: nothing scrolls, and no scroll
    // ends - but the place is still to be gone to, once it can be told
    const y = window.scrollY;
    if (place !== undefined) {
      setTimeout(() => {
        if (window.scrollY === y) {
          keep();
        }
      }, 150);
    }
  } else {
    setTimeout(keep, 600);
  }
};

/** says again which file is in the band, as the reader lets go of one held */
let report: (() => void) | undefined;

/** reports the first file in reading order that is in the top band of the
    viewport, which is the one being read. Made once for the page: rows come
    and go by registering, and the order is asked for as it is now - so an
    update to the page never makes it again, and never reports a file the
    reader hasn't moved to */
export const watchRows = (
  readingOrder: () => string[],
  onReading: (id: string) => void,
): (() => void) => {
  const say = (): void => {
    if (held !== undefined) {
      return;
    }
    const first = readingOrder().find((id) => inView.has(id));
    if (first !== undefined) {
      onReading(first);
    }
  };
  report = say;
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const {rowId} = (entry.target as HTMLElement).dataset;
        if (rowId === undefined) {
          continue;
        }
        if (entry.isIntersecting) {
          inView.add(rowId);
        } else {
          inView.delete(rowId);
        }
      }
      say();
    },
    // only the top band of the viewport counts as "where you are"
    { rootMargin: "-25% 0px -60% 0px" },
  );
  // rows mount before the app's own effects run, so the ones already here have
  // to be picked up rather than waited for
  for (const node of rowNodes.values()) {
    observer.observe(node);
  }
  const watching = observer;
  return () => {
    watching.disconnect();
    inView.clear();
    if (observer === watching) {
      observer = undefined;
      report = undefined;
    }
  };
};
