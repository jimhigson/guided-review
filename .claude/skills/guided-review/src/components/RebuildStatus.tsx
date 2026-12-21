import { useEffect, useState } from "preact/hooks";

import { shell } from "../payload.ts";
import { rebuildProgressStore } from "../rebuildProgress.ts";
import { useStore } from "../stores.ts";

const seconds = (since: number, now: number): string => `${Math.max(0, Math.round((now - since) / 1_000))}s`;

/**
 * while the server rebuilds the page: that it is, why, and how far it has
 * got - the reviews being read again by name, how many are done, how long it
 * has taken. Stays until the rebuild is in; the page then takes it in place,
 * and what the reader has done stays
 */
export const RebuildStatus = () => {
  const progress = useStore(rebuildProgressStore);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (progress === null) {
      return undefined;
    }
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [progress]);
  if (progress === null) {
    return null;
  }
  const labelOf = (key: string): string => shell.reviews.find((review) => review.key === key)?.label ?? key;
  const states = Object.entries(progress.layers);
  const reading = states.filter(([, state]) => state === "reading").map(([key]) => labelOf(key));
  const kept = states.filter(([, state]) => state === "kept").length;
  const done = states.filter(([, state]) => state === "read" || state === "kept").length;
  const stack = states.length > 0;
  const what = stack ? "the page" : "the review";
  // a PR amended low in a stack moves every one above it too: named by the
  // first, the rest counted
  const movedLabels = progress.moved.map((branch) => shell.reviews.find((review) => review.head === branch)?.label ?? branch);
  const [first] = movedLabels;
  const moved =
    first === undefined ? "the branch moved"
    : movedLabels.length === 1 ? `${first} moved`
    : movedLabels.length === 2 ? `${movedLabels.join(" and ")} moved`
    : `${first} and ${movedLabels.length - 1} more PRs moved`;
  const step =
    progress.page ? `putting the page together`
    : reading.length > 0 ? `reading ${reading.join(", ")} again`
    : stack ? `checking which PRs changed`
    : `reading it again`;
  return (
    <div class="toast toast-rebuild" role="status" aria-live="polite">
      <p class="toast-text">
        <span class="rebuild-spinner" aria-hidden="true" />
        Rebuilding {what} - {moved}
        {progress.because === "" ? "" : ` (${progress.because})`}
      </p>
      <p class="toast-text rebuild-step">
        {step}
        {stack ? ` · ${done} of ${states.length} done${kept > 0 ? `, ${kept} unchanged` : ""}` : ""}
        {` · ${seconds(progress.startedAt, now)}`}
      </p>
      <p class="toast-text rebuild-after">It updates in place when it is done - ticks, notes and open diffs stay.</p>
    </div>
  );
};
