/* A bar of PRs or commits can be longer than the window. It scrolls, with its
   label and "all" pinned to the left so the way back to the whole is never
   scrolled away - and whichever one is being read brought into view, since a
   bar that opens showing the wrong end of a long chain is no use. */

/** what each bar was last shown with */
const shown = new WeakMap<HTMLElement, string>();

/** the bar's current one in view: centred the first time the bar shows its
    list (`list`: the stack's PRs, or one PR's commits), and after that moved
    only if it is out of view, and only as far as it takes - a pill the
    reader picked is where they clicked it */
export const keepCurrentInView = (bar: HTMLElement | null, list: string): void => {
  if (bar === null) {
    return;
  }
  const current = bar.querySelector(".is-current");
  if (current === null) {
    return;
  }
  if (shown.get(bar) !== list) {
    shown.set(bar, list);
    if (current.closest(".bar-pinned") !== null) {
      bar.scrollLeft = 0;
    } else {
      current.scrollIntoView({ inline: "center", block: "nearest" });
    }
    return;
  }
  // what of the bar is in view, less what is pinned at its left
  const view = bar.getBoundingClientRect();
  const pinned = bar.querySelector(".bar-pinned")?.getBoundingClientRect().right ?? view.left;
  const box = current.getBoundingClientRect();
  if (current.closest(".bar-pinned") !== null || (box.left >= Math.max(view.left, pinned) - 1 && box.right <= view.right + 1)) {
    return;
  }
  bar.scrollLeft += box.left < pinned ? box.left - pinned : box.right - view.right;
};
