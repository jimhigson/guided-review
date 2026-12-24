import { useLayoutEffect, useRef } from "preact/hooks";

/**
 * how read something is. A file is ticked, or not - or **half**: ticked,
 * and its diff has changed since, so some of what it shows now wasn't read.
 * Anything made of files (a chapter, a directory, a PR) is as read as the
 * least read of them: one file not ticked leaves it unticked, and every one
 * ticked but one changed since makes it half.
 */
export type TickState = "unticked" | "half" | "ticked";

/** the least read of a set of rows, by their tick keys - none at all is unticked */
export const tickStateOf = (
  keys: readonly string[],
  ticked: ReadonlySet<string>,
  changed: ReadonlySet<string>,
): TickState => {
  if (keys.length === 0 || keys.some((key) => !ticked.has(key))) {
    return "unticked";
  }
  return keys.some((key) => changed.has(key)) ? "half" : "ticked";
};

/** what a tooltip says of a half-ticked box */
export const halfTip = "ticked, and changed since - tick to read it as it is now";

export type TickBoxProps = {
  state: TickState;
  small?: boolean;
  /** ticked (true) or unticked (false). A half box ticks: it is read again,
      as it is now */
  onTick: (on: boolean) => void;
  label: string;
  title?: string;
  tabIndex?: number;
  onClick?: (event: MouseEvent) => void;
};

/**
 * every tick box on the page: the native checkbox, drawn by page.css, with
 * its mixed state as the half one - a "–" on yellow. A half box is
 * unchecked underneath, so a click checks it, which reads it again
 */
export const TickBox = ({ state, small = false, onTick, label, title, tabIndex, onClick }: TickBoxProps) => {
  const box = useRef<HTMLInputElement>(null);
  // a click clears the browser's own indeterminate flag, whatever the state
  // says after it - so it is set from the state on every draw
  useLayoutEffect(() => {
    if (box.current !== null) {
      box.current.indeterminate = state === "half";
    }
  });
  return (
    <input
      ref={box}
      class={`tick ${small ? "small" : ""} ${state === "half" ? "is-half" : ""}`}
      type="checkbox"
      checked={state === "ticked"}
      aria-checked={state === "half" ? "mixed" : state === "ticked"}
      aria-label={label}
      title={state === "half" ? halfTip : title}
      tabIndex={tabIndex}
      onClick={onClick}
      onChange={(event) => onTick(event.currentTarget.checked)}
    />
  );
};
