import { ReadPie, readCounts } from "./ReadPie.tsx";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

import { prTip } from "../barTips.ts";
import { checkoutStore } from "../checkoutSync.ts";
import { type CommentThread, useReviewComments, useSiblingComments } from "../commentCounts.ts";
import { heldBusyStore, restack } from "../heldActions.ts";
import { BusyButton } from "./BusyButton.tsx";
import { staleStore } from "../heldSync.ts";
import { pushesStore, pushLabel, pushTip, unpushedStore } from "../pushState.ts";
import { liveStore } from "../live.ts";
import { prName } from "../prName.ts";
import { act } from "../live.ts";
import { liveEditors } from "../liveEditors.ts";
import { activeReview, files, holds, server, shell, tickKeyOf } from "../payload.ts";
import { type ReadingState } from "../readingState.ts";
import { type ShellReview } from "../ReviewPayload.ts";
import { switchReview } from "../reviewSwitch.ts";
import { switchingStore } from "../loading.ts";
import { setSiblingTicked, stackProgressStore } from "../stackProgress.ts";
import { builtHeadsStore, useStackSummary } from "../stackSummary.ts";
import { keepCurrentInView } from "./barScroll.ts";
import { makeStore, useStore } from "../stores.ts";
import { changedSinceRead } from "../ticks.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { TickBox, type TickState, tickStateOf } from "./TickBox.tsx";
import { githubItem, type MenuItem, MoreMenu } from "./MoreMenu.tsx";
import { reviewOnGithub } from "../onGithub.ts";

/** the working copy on its way to a PR's branch, or why it couldn't get
    there: said in that PR's pill, where HEAD shows once it is there */
const workingCopyMove = makeStore<{ branch: string; failed?: string } | undefined>(undefined);

/** checks the PR's branch out in the served checkout (`gh stack checkout`),
    taken in where the reader is - see checkoutSync.ts */
const switchCheckoutTo = async (branch: string): Promise<void> => {
  if (server === undefined) {
    return;
  }
  workingCopyMove.set({ branch });
  // whatever is typed is saved first, where it saves now; one that can't be
  // yet saves where its row saves after the switch, merged with what is there
  await Promise.all([...liveEditors.values()].map((editor) => editor.saveNow()));
  const done = await act("switch", { branch });
  // a later move is that one's to say
  if (workingCopyMove.get()?.branch !== branch) {
    return;
  }
  if (done.status === 200) {
    // the checkout comes as the server's state, before this answer: HEAD is
    // in the pill now, taken in where the reader is - the folds, the scroll,
    // the notes stay
    workingCopyMove.set(undefined);
    return;
  }
  const said = done.status === 0 ? "the review server didn't answer" : (done.result as { error?: string } | undefined)?.error;
  workingCopyMove.set({ branch, failed: said ?? "unknown error" });
};

/** where HEAD will be: a spinner while the working copy moves to this PR,
    or a red "!" saying, on hover, why it couldn't - until the next move, or
    the checkout gets there some other way */
const WorkingCopyMove = ({ review }: { review: ShellReview }) => {
  const move = useStore(workingCopyMove);
  const checkedOut = useStore(checkoutStore).branch;
  if (move === undefined || review.head === undefined || move.branch !== review.head || checkedOut === move.branch) {
    return null;
  }
  return move.failed === undefined ?
      <span class="working-copy-moving" role="status" aria-label={`moving the working copy to ${move.branch}`} title={`moving the working copy to ${move.branch}…`} />
    : <span class="working-copy-failed" role="img" aria-label={`couldn't move the working copy here: ${move.failed}`} title={`couldn't move the working copy to ${move.branch}: ${move.failed}`}>
        !
      </span>;
};

type Checkout = { branch: string | null; head: string | null };

/** where HEAD is against a PR of a served stack: "in" its pill when the
    checkout is the PR exactly as the page has it built, "after" it when its
    branch is checked out but has moved on - commits the page doesn't show
    yet, until it is built again. `built`: each PR's head as the server last
    built it - the PR in view is the build the page holds; any other, the
    one the server has, which switching to it shows */
const headAt = (review: ShellReview, checkout: Checkout, built: Record<string, string>): "in" | "after" | undefined => {
  if (server === undefined || review.head === undefined) {
    return undefined;
  }
  const version = review.key === activeReview.key ? review.headSha : (built[review.key] ?? review.headSha);
  const onIt = checkout.branch === review.head;
  if (version !== undefined && checkout.head === version && (onIt || checkout.branch === null)) {
    return "in";
  }
  return onIt ? "after" : undefined;
};

/** HEAD, as git names it: in a PR's pill, or just after it */
const HeadPointer = ({ review, at, checkout }: { review: ShellReview; at: "in" | "after"; checkout: Checkout }) => (
  <span
    class={`head-pointer stack-checked-out ${at === "in" ? "is-in-pill" : "is-after"}`}
    title={
      at === "in" ?
        `HEAD - ${checkout.branch ?? checkout.head?.slice(0, 9) ?? "it"} is checked out here, at this version of it`
      : `HEAD - ${review.head ?? "its branch"} is checked out at ${checkout.head?.slice(0, 9) ?? "?"}, moved on from the version this page has`
    }
  >
    HEAD
  </span>
);

/** the "…" at the right of a PR's pill: what can be done to the PR itself,
    as against reading it - switching the working copy to it (served), and
    seeing it on GitHub */
const PrMenu = ({ review }: { review: ShellReview }) => {
  const checkedOut = useStore(checkoutStore).branch;
  const pushes = useStore(pushesStore);
  const branch = review.head;
  const items: MenuItem[] = [];
  if (server !== undefined && branch !== undefined) {
    const isCheckedOut = checkedOut === branch;
    items.push({
      label: "Switch working copy to here",
      disabled: isCheckedOut,
      title: isCheckedOut ? `${branch} is already checked out` : `gh stack checkout ${branch}`,
      onSelect: () => void switchCheckoutTo(branch),
    });
  }
  items.push(...githubItem(reviewOnGithub(review, pushes)));
  return <MoreMenu label={`More for ${prName(review)}`} items={items} buttonClass="stack-pr-more" menuClass="stack-pr-menu" />;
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
 *
 * A PR with nothing left to do in it - every file read and none changed
 * since, no review edits, no conversation open - is greyed out, so the PRs
 * still to read stand out; when the whole bar doesn't fit, it also shrinks
 * to its checkbox and its number, and says the rest on hover. The PR being
 * read never does either.
 */
export const StackBar = ({ state }: StackBarProps) => {
  const progress = useStore(stackProgressStore);
  const changed = useStore(changedSinceRead);
  const stale = useStore(staleStore);
  const unpushed = useStore(unpushedStore);
  const pushes = useStore(pushesStore);
  // the PRs whose diff a move of their branch changed, while the server
  // takes it in: their pills pulse, and nothing else says so
  const updating = useStore(liveStore, (view) => (view?.page.updating as string[] | undefined)?.join("\n") ?? "");
  const isUpdating = (key: string | undefined): boolean => key !== undefined && updating.split("\n").includes(key);
  // the PR being switched to, while it loads: its pill says so
  const switching = useStore(switchingStore);
  // HEAD: in the pill of the PR checked out, or after it once it moved on
  const checkout = useStore(checkoutStore);
  const builtHeads = useStore(builtHeadsStore);
  // a commit, amend or rebase under way: the restack button shows it, or waits
  const busy = useStore(heldBusyStore);
  const headIn = (review: ShellReview) =>
    headAt(review, checkout, builtHeads) === "in" && <HeadPointer review={review} at="in" checkout={checkout} />;
  const bar = useRef<HTMLElement>(null);
  // a PR with comments says so on its pill, and whose turn they are
  const ownComments = useReviewComments();
  const siblingComments = useSiblingComments();
  const commentsOf = (review: ShellReview): CommentThread[] =>
    review.key === activeReview.key ? ownComments : (siblingComments[review.key] ?? []);

  useStackSummary();

  // a long stack scrolls; the one being read should be on screen when it does
  useEffect(() => keepCurrentInView(bar.current), []);

  const active = activeReview;
  const layers = shell.reviews.filter((review) => review.aggregate !== true);
  const everyLayer = shell.reviews.find((review) => review.aggregate === true);
  const readingEveryLayer = active.aggregate === true;

  /** the files ticked, not the ticks: a tick of a file the review no longer
      has (it left the PR) is no part of reading it. As read as the least
      read of them: one changed since it was ticked makes the PR half */
  const readOf = (review: ShellReview): TickState => {
    const sibling = progress[review.key];
    return (
      review.key === active.key ? tickStateOf(files.map(tickKeyOf), state.ticked, changed)
      : sibling === undefined || sibling.total === 0 || sibling.ticked < sibling.total ? "unticked"
      : sibling.changed > 0 ? "half"
      : "ticked"
    );
  };

  /** a PR with nothing left to do in it: every file read and none changed
      since, no review edits, no conversation open */
  const settled = (review: ShellReview): boolean =>
    review.key !== active.key &&
    review.block !== undefined &&
    readOf(review) === "ticked" &&
    !holds.some((held) => held.branch === review.head) &&
    commentsOf(review).every((thread) => thread.state === "resolved");

  // the bar too long for the screen: settled PRs shrink to their checkbox
  // and number. How wide it is in full is known from when it was last drawn
  // in full, so it grows back once the screen is wide enough for that - and
  // a different set of settled PRs is measured in full again, before paint
  const [squeezed, setSqueezed] = useState(false);
  const squeezedNow = useRef(false);
  squeezedNow.current = squeezed;
  const fullWidth = useRef(0);
  const settledKeys = layers.filter(settled).map((review) => review.key).join("\n");
  useLayoutEffect(() => {
    if (squeezedNow.current) {
      setSqueezed(false);
    }
  }, [settledKeys]);
  useLayoutEffect(() => {
    const nav = bar.current;
    if (nav === null || squeezedNow.current) {
      return;
    }
    fullWidth.current = nav.scrollWidth;
    if (settledKeys !== "" && nav.scrollWidth > nav.clientWidth + 1) {
      setSqueezed(true);
    }
  });
  useEffect(() => {
    const nav = bar.current;
    if (nav === null) {
      return undefined;
    }
    const fits = new ResizeObserver(() => {
      if (squeezedNow.current ? fullWidth.current <= nav.clientWidth : nav.scrollWidth > nav.clientWidth + 1) {
        setSqueezed(!squeezedNow.current);
      }
    });
    fits.observe(nav);
    return () => fits.disconnect();
  }, []);

  if (shell.reviews.length < 2) {
    return null;
  }

  /** a settled PR's pill, shrunk: what the rest of it said */
  const settledTip = (review: ShellReview, index: number): string => {
    const resolved = commentsOf(review).length;
    const below = layers[index - 1]?.head;
    return [
      prTip(review, `PR ${index + 1}/${layers.length}`),
      "every file read, none changed since; no review edits; no conversation open",
      ...(resolved > 0 ? [`${resolved} ${resolved === 1 ? "conversation" : "conversations"} resolved`] : []),
      ...(review.head !== undefined && unpushed.has(review.head) ? [pushTip(review.head, pushes[review.head], review.url !== "")] : []),
      ...(review.head !== undefined && stale.includes(review.head) ? [`not rebased: ${review.head} isn't on ${below ?? "the PR below"} as it is now`] : []),
      ...(headAt(review, checkout, builtHeads) === "in" ? [`HEAD - ${review.head ?? "it"} is checked out here`] : []),
    ].join("\n");
  };

  const readCheckbox = (review: ShellReview) => {
    const isActiveReview = review.key === active.key;
    const sibling = progress[review.key];
    const read = readOf(review);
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
      <>
        <label class="stack-tick-hit">
          <TickBox small state={read} label={`Tick every file in ${prName(review)}`} onTick={onToggle} />
        </label>
        <ReadPie
          {...(isActiveReview ?
            readCounts(files.map(tickKeyOf), state.ticked, changed)
          : { read: (sibling?.ticked ?? 0) - (sibling?.changed ?? 0), half: sibling?.changed ?? 0, total: sibling?.total ?? 0 })}
        />
      </>
    );
  };

  /** what is true of a PR's branch right now, inside its pill so there is
      no doubt which PR each is about */
  const labelsOf = (review: ShellReview, index: number) => (
    <>
      {review.unordered === true && (
        <span
          class="stack-unordered"
          title={`no reading order or notes have been generated for ${review.label} yet${
            review.awaitingContribution === true ? " - one has been asked of its agent" : ""
          }, so its files are in path order, one chapter per directory`}
        >
          {review.awaitingContribution === true ? "awaiting review" : "!generated notes"}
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
          class={`stack-all ${readingEveryLayer ? "is-current" : ""} ${isUpdating(everyLayer.key) ? "is-updating" : ""}`}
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
            <span class={`stack-pr-pill is-current${isUpdating(review.key) ? " is-updating" : ""}`}>
              {readCheckbox(review)}
              <span class="stack-pr in-pill is-current" title={prTip(review, `PR ${index + 1}/${layers.length}`)} aria-current="page">
                <span class="stack-number">{review.label}</span>
                {prName(review) !== review.label && <span class="stack-title stack-branch">{prName(review)}</span>}
                <CommentBubbles threads={commentsOf(review)} where="this PR" />
                {labelsOf(review, index)}
                {headIn(review)}
                <WorkingCopyMove review={review} />
              </span>
              <PrMenu review={review} />
            </span>
          : review.block !== undefined ?
            (() => {
              // shrunk, the same pill with less in it: nothing is made anew
              const shrunk = squeezed && settled(review);
              return (
                <span
                  class={`stack-pr-pill${settled(review) ? " is-done" : ""}${shrunk ? " is-shrunk" : ""}${isUpdating(review.key) ? " is-updating" : ""}`}
                  title={shrunk ? settledTip(review, index) : undefined}
                >
                  {readCheckbox(review)}
                  <button
                    type="button"
                    class={`stack-pr in-pill${switching === review.key ? " is-loading" : ""}`}
                    title={shrunk ? undefined : prTip(review, `PR ${index + 1}/${layers.length}`)}
                    aria-busy={switching === review.key}
                    onClick={() => switchReview(review.key)}
                  >
                    <span class="stack-number">{review.label}</span>
                    {!shrunk && prName(review) !== review.label && <span class="stack-title stack-branch">{prName(review)}</span>}
                    {!shrunk && <CommentBubbles threads={commentsOf(review)} where="this PR" />}
                    {!shrunk && labelsOf(review, index)}
                    {!shrunk && headIn(review)}
                    <WorkingCopyMove review={review} />
                  </button>
                  {!shrunk && <PrMenu review={review} />}
                </span>
              );
            })()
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
                  {headIn(review)}
                  <WorkingCopyMove review={review} />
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
                  <PrMenu review={review} />
                </>
              );
            })()
          }
          {headAt(review, checkout, builtHeads) === "after" && <HeadPointer review={review} at="after" checkout={checkout} />}
        </span>
      ))}
      {stale.length > 0 && server !== undefined && (
        <BusyButton
          class="stack-restack"
          busy={busy === "restack"}
          disabled={busy !== undefined}
          title={`Replay ${stale.join(", ")} onto the PR below, which has moved - all of them, or none if any of them clashes`}
          onClick={restack}
        >
          Rebase {stale.length} upstack
        </BusyButton>
      )}
    </nav>
  );
};
