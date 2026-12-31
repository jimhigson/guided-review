/* A bar of PRs or commits can be longer than the window. It scrolls, with its
   label and "all" pinned to the left so the way back to the whole is never
   scrolled away - and whichever one is being read brought into view, since a
   bar that opens showing the wrong end of a long chain is no use.

   Until the reader has touched a bar - clicked in it, scrolled it, used a key
   in it - it keeps the one being read in the middle of what shows of it,
   through everything a page does as it loads: the review the url asks for
   coming in after the first, the commit it asks for after that, pills
   growing as their counts arrive, the fonts. Once they have, it is theirs:
   it moves only to bring the one being read into view when it isn't, as
   little as that takes - a pill they picked stays where they clicked it. A
   bar showing another list (another PR's commits) is a new bar to them.
   Scrolled away from the one being read, a bar drawn again stays where the
   reader put it. */

type BarState = { list: string; touched: boolean; current?: Element };

const states = new WeakMap<HTMLElement, BarState>();

/** room left beside a pill brought into view, so it doesn't sit on the edge */
const margin = 12;

const stateOf = (bar: HTMLElement, list: string): BarState => {
  let state = states.get(bar);
  if (state === undefined) {
    const made: BarState = { list, touched: false };
    state = made;
    states.set(bar, made);
    const touch = (): void => {
      made.touched = true;
    };
    for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) {
      bar.addEventListener(type, touch, { passive: true });
    }
    // the bar's own width changing, or the fonts coming, moves what shows
    new ResizeObserver(() => keepCurrentInView(bar, made.list)).observe(bar);
    void document.fonts?.ready.then(() => keepCurrentInView(bar, made.list));
  }
  if (state.list !== list) {
    state.list = list;
    state.touched = false;
  }
  return state;
};

/** the bar's current one in view - see above. `list` names what the bar
    shows: the stack's PRs, or one PR's commits */
export const keepCurrentInView = (bar: HTMLElement | null, list: string): void => {
  if (bar === null || !bar.isConnected) {
    return;
  }
  const state = stateOf(bar, list);
  const current = bar.querySelector(".is-current");
  if (current === null) {
    return;
  }
  // touched, the bar is the reader's: moved only for a different one being
  // read, never because it was drawn again
  const moved = current !== state.current;
  state.current = current;
  if (state.touched && !moved) {
    return;
  }
  // "all", pinned at the left: the bar from its start
  if (current.closest(".bar-pinned") !== null) {
    if (!state.touched) {
      bar.scrollLeft = 0;
    }
    return;
  }
  // what of the bar shows, less what is pinned at its left
  const view = bar.getBoundingClientRect();
  const left = bar.querySelector(".bar-pinned")?.getBoundingClientRect().right ?? view.left;
  const right = view.left + bar.clientWidth;
  const box = current.getBoundingClientRect();
  if (!state.touched) {
    const by = (box.left + box.right) / 2 - (left + right) / 2;
    if (Math.abs(by) > 1) {
      bar.scrollLeft += by;
    }
    return;
  }
  if (box.left < left) {
    bar.scrollLeft += box.left - left - margin;
  } else if (box.right > right) {
    bar.scrollLeft += box.right - right + margin;
  }
};
