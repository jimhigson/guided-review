import { useEffect, useRef, useState } from "preact/hooks";

import { prTip } from "../barTips.ts";
import { adoptCheckout, checkoutStore, type CheckoutNow } from "../checkoutSync.ts";
import { type CommentThread, useReviewComments, useSiblingComments } from "../commentCounts.ts";
import { restack } from "../heldActions.ts";
import { staleStore } from "../heldSync.ts";
import { pushesStore, pushLabel, pushTip, unpushedStore } from "../pushState.ts";
import { rebuildProgressStore } from "../rebuildProgress.ts";
import { prName } from "../prName.ts";
import { liveEditors } from "../liveEditors.ts";
import { activeReview, files, holds, server, shell, tickKeyOf } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { type ShellReview } from "../ReviewPayload.ts";
import { switchReview } from "../reviewSwitch.ts";
import { loadStackProgress, setSiblingTicked, stackProgressStore } from "../stackProgress.ts";
import { keepCurrentInView } from "./barScroll.ts";
import { toast, useStore } from "../stores.ts";
import { changedSinceRead } from "../ticks.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { TickBox, type TickState, tickStateOf } from "./TickBox.tsx";

/** checks the PR's branch out in the served checkout (`gh stack checkout`),
    taken in where the reader is - see checkoutSync.ts */
const switchCheckoutTo = async (branch: string): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const dirty = [...liveEditors.values()].some((editor) => editor.isDirty());
  if (dirty && !window.confirm(`Unsaved edits are lost on switching the checkout to ${branch}. Switch anyway?`)) {
    return;
  }
  const response = await fetch("/switch", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: JSON.stringify({ branch }),
  }).catch(() => undefined);
  if (response?.ok === true) {
    // taken in where the reader is: the folds, the scroll, the notes stay
    adoptCheckout(((await response.json()) as { checkout?: CheckoutNow | null }).checkout);
    toast(`checked out ${branch}`, "done");
    return;
  }
  const said = response === undefined ? "the review server didn't answer" : ((await response.json()) as { error?: string }).error;
  toast(`couldn't switch to ${branch}: ${said ?? "unknown error"}`, "warn");
};

/** beside a PR of a served stack whose branch is checked out: HEAD, as git
    names it */
const CheckoutPointer = ({ branch }: { branch: string | undefined }) => {
  const checkedOut = useStore(checkoutStore).branch;
  if (server === undefined || branch === undefined || checkedOut !== branch) {
    return null;
  }
  return (
    <span class="head-pointer stack-checked-out" title={`HEAD - ${branch} is checked out here`}>
      HEAD
    </span>
  );
};

/** the "…" at the right of a PR's pill: what can be done to the PR itself,
    as against reading it. A popover, so it sits in the top layer - the bar
    scrolls sideways, and would clip anything positioned inside it - and
    closes itself on Escape or a click elsewhere */
const PrMenu = ({ branch, title }: { branch: string | undefined; title: string }) => {
  const checkedOut = useStore(checkoutStore).branch;
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  if (server === undefined || branch === undefined) {
    return null;
  }
  const isCheckedOut = checkedOut === branch;
  const show = () => {
    const at = button.current?.getBoundingClientRect();
    const popover = menu.current;
    if (at === undefined || popover === null) {
      return;
    }
    popover.style.top = `${at.bottom + 4}px`;
    popover.style.left = `${at.left}px`;
    popover.showPopover();
    // kept on screen at the bar's right-hand end
    const overflow = popover.getBoundingClientRect().right - (window.innerWidth - 8);
    if (overflow > 0) {
      popover.style.left = `${Math.max(8, at.left - overflow)}px`;
    }
    popover.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  };
  return (
    <>
      <button
        type="button"
        class="stack-pr-more"
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More for ${title}`}
        title="more"
        onClick={() => (open ? menu.current?.hidePopover() : show())}
      >
        …
      </button>
      <div
        class="stack-pr-menu"
        role="menu"
        popover="auto"
        ref={menu}
        onToggle={(event) => setOpen((event as ToggleEvent).newState === "open")}
      >
        <button
          type="button"
          role="menuitem"
          disabled={isCheckedOut}
          title={isCheckedOut ? `${branch} is already checked out` : `gh stack checkout ${branch}`}
          onClick={() => {
            menu.current?.hidePopover();
            void switchCheckoutTo(branch);
          }}
        >
          Switch working copy to here
        </button>
      </div>
    </>
  );
};

export type StackBarProps = { state: ReadingState };

/**
 * The PR-stack strip along the top: every PR of the stack in order, trunk end
 * first, with the active review highlighted, and - where the build made one -
 * an "all" switch at the end for reading every layer at once. A sibling whose review the page
 * carries is a button that switches to it in place - every PR, a reading
 * order written for it or not (one without is in path order, and says so).
 * Only one whose commits couldn't be had here at all is greyed, and links to
 * the forge in a new tab. Each carried review gets a checkbox
 * showing whether every one of its files has been ticked - live for the
 * active review, fetched once for the others - and ticking it there ticks
 * every file of that review at once.
 */
export const StackBar = ({ state }: StackBarProps) => {
  const progress = useStore(stackProgressStore);
  const changed = useStore(changedSinceRead);
  const stale = useStore(staleStore);
  const unpushed = useStore(unpushedStore);
  const pushes = useStore(pushesStore);
  const rebuilding = useStore(rebuildProgressStore);
  const bar = useRef<HTMLElement>(null);
  // a PR with comments says so on its pill, and whose turn they are
  const ownComments = useReviewComments();
  const siblingComments = useSiblingComments(activeReview.key);
  const commentsOf = (review: ShellReview): CommentThread[] =>
    review.key === activeReview.key ? ownComments : (siblingComments[review.key] ?? []);

  useEffect(() => {
    loadStackProgress();
  }, []);

  // a long stack scrolls; the one being read should be on screen when it does
  useEffect(() => keepCurrentInView(bar.current), []);

  if (shell.reviews.length < 2) {
    return null;
  }
  const active = activeReview;
  const layers = shell.reviews.filter((review) => review.aggregate !== true);
  const everyLayer = shell.reviews.find((review) => review.aggregate === true);
  const readingEveryLayer = active.aggregate === true;

  const readCheckbox = (review: ShellReview) => {
    const isActiveReview = review.key === active.key;
    // the files ticked, not the ticks: a tick of a file the review no longer
    // has (it left the PR) is no part of reading it. As read as the least
    // read of them: one changed since it was ticked makes the PR half
    const sibling = progress[review.key];
    const read: TickState =
      isActiveReview ? tickStateOf(files.map(tickKeyOf), state.ticked, changed)
      : sibling === undefined || sibling.total === 0 || sibling.ticked < sibling.total ? "unticked"
      : sibling.changed > 0 ? "half"
      : "ticked";
    const onToggle = (on: boolean) => {
      if (isActiveReview) {
        for (const file of files) {
          state.tickFile(file, on);
        }
        return;
      }
      if (review.block === undefined) {
        return;
      }
      setSiblingTicked({ ...review, block: review.block }, on);
    };
    return (
      // the checkbox alone is much shorter than the pill around it - wrapped
      // in a label stretched to its full height, a click anywhere in that
      // column reaches the checkbox, not just its own small square
      <label class="stack-tick-hit">
        <TickBox small state={read} label={`Tick every file in ${prName(review)}`} onTick={onToggle} />
      </label>
    );
  };

  /** what is true of a PR's branch right now, inside its pill so there is
      no doubt which PR each is about */
  const labelsOf = (review: ShellReview, index: number) => (
    <>
      {rebuilding?.layers[review.key] === "reading" && (
        <span class="stack-rebuilding" title={`${review.label} changed - the page is reading it from git again, and takes it in when done`}>
          rebuilding
        </span>
      )}
      {review.unordered === true && (
        <span
          class="stack-unordered"
          title={`no reading order has been written for ${review.label} yet${
            review.awaitingContribution === true ? " - one has been asked of its agent" : ""
          }, so its files are in path order, one chapter per directory`}
        >
          {review.awaitingContribution === true ? "awaiting review" : "path order"}
        </span>
      )}
      {review.head !== undefined && unpushed.has(review.head) && (
        <span class="stack-unpushed" title={pushTip(review.head, pushes[review.head], review.url !== "")}>
          {pushLabel(pushes[review.head])}
        </span>
      )}
      {review.head !== undefined && stale.includes(review.head) && (
        <span
          class="stack-not-rebased"
          title={(() => {
            const below = layers[index - 1]?.head;
            const which = below === undefined ? "the PR below" : below;
            return `${review.head} isn't on ${which} as it is now - ${
              stale.includes(below ?? "") ? `${which} isn't rebased either` : `${which} was amended or committed to since`
            }. This page reads it as it is, on the old ${which}${server === undefined ? "" : `; "Rebase ${stale.length} upstack" replays it`}`;
          })()}
        >
          not rebased
        </span>
      )}
      {holds.some((held) => held.branch === review.head) && (
        <span class="stack-held" title={`${review.head ?? ""} has review edits, not committed into it yet`}>
          review edits
        </span>
      )}
    </>
  );

  return (
    <nav class="stack-bar bar-scrolls" aria-label="PR stack" ref={bar}>
      <span class="bar-pinned">
      <span class="stack-label">stack</span>
      {everyLayer !== undefined && (
        // not a step of the chain - a way of reading the whole chain at once,
        // so it sits apart from the arrows rather than in them. A plain
        // button, not a checkbox: the checkboxes along this bar mean "every
        // file of this one is read", and this means "show me all of them"
        <button
          type="button"
          class={`stack-all ${readingEveryLayer ? "is-current" : ""} ${rebuilding?.layers[everyLayer.key] === "reading" ? "is-rebuilding" : ""}`}
          aria-pressed={readingEveryLayer}
          title={`${prTip(everyLayer)}\nevery file once, with what each PR said about it`}
          disabled={readingEveryLayer}
          onClick={() => switchReview(everyLayer.key)}
        >
          all
        </button>
      )}
      </span>
      {layers.map((review, index) => (
        <span class="stack-step" key={review.key}>
          {index > 0 && <span class="stack-arrow">→</span>}
          {review.key === active.key ?
            <span class="stack-pr-pill is-current">
              {readCheckbox(review)}
              <span class="stack-pr in-pill is-current" title={prTip(review, `PR ${index + 1}/${layers.length}`)} aria-current="page">
                <span class="stack-number">{review.label}</span>
                {prName(review) !== review.label && <span class="stack-title stack-branch">{prName(review)}</span>}
                <CommentBubbles threads={commentsOf(review)} where="this PR" />
                {labelsOf(review, index)}
              </span>
              <PrMenu branch={review.head} title={prName(review)} />
            </span>
          : review.block !== undefined ?
            <span class="stack-pr-pill">
              {readCheckbox(review)}
              <button
                type="button"
                class="stack-pr in-pill"
                title={prTip(review, `PR ${index + 1}/${layers.length}`)}
                onClick={() => switchReview(review.key)}
              >
                <span class="stack-number">{review.label}</span>
                {prName(review) !== review.label && <span class="stack-title stack-branch">{prName(review)}</span>}
                <CommentBubbles threads={commentsOf(review)} where="this PR" />
                {labelsOf(review, index)}
              </button>
              <PrMenu branch={review.head} title={prName(review)} />
            </span>
          : // a layer of a local stack has no forge page to link to, so it
            // stands as plain text rather than a link back to this page
            (() => {
              const inside = (
                <>
                  <span class="stack-number">{review.label}</span>
                  {prName(review) !== review.label && <span class="stack-title stack-branch">{prName(review)}</span>}
                  {review.awaitingContribution === true && (
                    <span class="stack-awaiting">awaiting review</span>
                  )}
                  {labelsOf(review, index)}
                  {review.url !== "" && <span class="stack-forge">↗</span>}
                </>
              );
              const describe = `${prTip(review, `PR ${index + 1}/${layers.length}`)}\n${
                review.awaitingContribution === true ?
                  "review requested from its agent, not yet contributed"
                : "no review in this page"
              }`;
              const entry = review.url === "" ?
                  <span class="stack-pr is-unreviewed" title={describe}>
                    {inside}
                  </span>
                : <a
                    class="stack-pr is-unreviewed"
                    href={review.url}
                    target="_blank"
                    rel="noreferrer"
                    title={describe}
                  >
                    {inside}
                  </a>;
              return (
                <>
                  {entry}
                  <PrMenu branch={review.head} title={prName(review)} />
                </>
              );
            })()
          }
          <CheckoutPointer branch={review.head} />
        </span>
      ))}
      {stale.length > 0 && server !== undefined && (
        <button
          type="button"
          class="stack-restack"
          title={`replay ${stale.join(", ")} onto the PR below, which has moved - all of them, or none if any conflicts`}
          onClick={() => void restack()}
        >
          Rebase {stale.length} upstack
        </button>
      )}
    </nav>
  );
};
