/* The comments a bubble counts, listed: a click on one goes to it, and Clear
   closes every one still open among them. One menu for the page, opened by
   whichever bubbles were clicked (CommentBubble.tsx) - a popover, so it sits
   in the top layer where a scrolling sidebar can't clip it, and closes on
   Escape or a click elsewhere. Listed on more than one file - a chapter, a
   folder - each comment is under its file's name. */

import { Fragment } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

import { type CommentThread, type ThreadState, threadStates } from "../commentCounts.ts";
import { setClosed } from "../notes.ts";
import { pageActions } from "../pageActions.ts";
import { makeStore, toastUndoable, useStore } from "../stores.ts";

export type CommentListing = {
  /** the bubbles clicked, to put the menu by */
  anchor: HTMLElement;
  threads: CommentThread[];
  /** what they are on: "this file", a chapter's name */
  where: string;
  /** on more than one file: each listed under its file's name */
  files: boolean;
};

const listingStore = makeStore<CommentListing | undefined>(undefined);

/** the bubbles whose menu a click elsewhere just closed, and when - that
    click being on the same bubbles closes it, rather than opening it again */
let dismissed: { anchor: HTMLElement; at: number } | undefined;

/** the menu for these bubbles - or, open for them already, closed */
export const listComments = (listing: CommentListing): void => {
  const open = listingStore.get();
  const justClosed = dismissed !== undefined && dismissed.anchor === listing.anchor && performance.now() - dismissed.at < 500;
  dismissed = undefined;
  if (open?.anchor === listing.anchor || justClosed) {
    listingStore.set(undefined);
    return;
  }
  listingStore.set(listing);
};

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const said: Record<ThreadState, string> = {
  "for-you": "waiting for you",
  "from-you": "you spoke last",
  resolved: "resolved",
};

/** the threads by file, in the order the files come, each file's by line */
const byFile = (threads: CommentThread[]): [string, CommentThread[]][] => {
  const files = new Map<string, CommentThread[]>();
  for (const thread of threads) {
    files.set(thread.path, [...(files.get(thread.path) ?? []), thread]);
  }
  return [...files].map(([path, these]) => [path, these.toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))]);
};

/** what Clear closes: the page's own threads still open. The forge's are
    resolved on the forge */
const clearable = (threads: CommentThread[]): CommentThread[] =>
  threads.filter((thread) => thread.state !== "resolved" && thread.forgeAuthor === undefined && thread.line !== undefined);

const clear = (threads: CommentThread[]): void => {
  const closing = clearable(threads);
  for (const thread of closing) {
    setClosed(thread.path, thread.line ?? 0, true);
  }
  toastUndoable(`${plural(closing.length, "comment")} cleared.`, () => {
    for (const thread of closing) {
      setClosed(thread.path, thread.line ?? 0, false);
    }
  });
};

/** by its bubbles, kept on screen: below them, or above where there's no
    room below */
const place = (popover: HTMLElement, anchor: HTMLElement): void => {
  const at = anchor.getBoundingClientRect();
  popover.style.top = `${at.bottom + 4}px`;
  popover.style.left = `${at.left}px`;
  if (!popover.matches(":popover-open")) {
    popover.showPopover();
  }
  const box = popover.getBoundingClientRect();
  const over = box.right - (window.innerWidth - 8);
  if (over > 0) {
    popover.style.left = `${Math.max(8, at.left - over)}px`;
  }
  if (box.bottom > window.innerHeight - 8) {
    popover.style.top = `${Math.max(8, at.top - 4 - box.height)}px`;
  }
  popover.querySelector<HTMLElement>("[role=menuitem]")?.focus();
};

const nameOf = (path: string): [string, string] => {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? [path, ""] : [path.slice(cut + 1), path.slice(0, cut)];
};

/** the page's one comments menu - drawn beside the header, for the page's life */
export const CommentsMenu = () => {
  const listing = useStore(listingStore);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const popover = menu.current;
    if (popover === null) {
      return;
    }
    if (listing === undefined) {
      if (popover.matches(":popover-open")) {
        popover.hidePopover();
      }
      return;
    }
    place(popover, listing.anchor);
  }, [listing]);

  // closed before going anywhere, and without handing focus back to the
  // bubbles - focusing them scrolls them into view, which would stop the
  // page's scroll to the comment dead
  const close = () => {
    const popover = menu.current;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && popover?.contains(focused) === true) {
      focused.blur();
    }
    if (popover?.matches(":popover-open") === true) {
      popover.hidePopover();
    }
    listingStore.set(undefined);
  };
  const threads = listing?.threads ?? [];
  const toClear = clearable(threads);
  const onForgeOpen = threads.some((thread) => thread.forgeAuthor !== undefined && thread.state !== "resolved");
  const counts = threadStates
    .map((state) => [state, threads.filter((thread) => thread.state === state).length] as const)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => `${n} ${said[state]}`)
    .join(", ");

  return (
    <div
      class="more-menu comments-menu"
      role="menu"
      aria-label={listing === undefined ? "Comments" : `Comments on ${listing.where}`}
      popover="auto"
      ref={menu}
      onToggle={(event) => {
        if ((event as ToggleEvent).newState === "closed" && listingStore.get() !== undefined) {
          dismissed = { anchor: listingStore.get()!.anchor, at: performance.now() };
          listingStore.set(undefined);
        }
      }}
    >
      {listing !== undefined && (
        <>
          <p class="comments-menu-head">
            {plural(threads.length, "comment")} on {listing.where}
            <span class="comments-menu-counts">{counts}</span>
          </p>
          <div class="comments-menu-list">
            {byFile(threads).map(([path, these]) => {
              const [name, dir] = nameOf(path);
              return (
                <Fragment key={path}>
                  {listing.files && (
                    <p class="comments-menu-file" title={path}>
                      <span class="comments-menu-name">{name}</span>
                      {dir !== "" && <span class="comments-menu-dir">{dir}</span>}
                    </p>
                  )}
                  {these.map((thread, index) => (
                    <button
                      key={`${thread.forgeAuthor ?? ""}${thread.line ?? ""}:${index}`}
                      type="button"
                      role="menuitem"
                      class={`comments-menu-item is-${thread.state}`}
                      title={`${path}${thread.line === undefined ? "" : `:${thread.line}`} - ${said[thread.state]}`}
                      onClick={() => {
                        close();
                        pageActions.goToThread(thread);
                      }}
                    >
                      <span class={`comment-state is-${thread.state}`} aria-label={said[thread.state]} />
                      <span class="comments-menu-line">
                        {thread.line === undefined || thread.line === 0 ? "file" : `L${thread.line}`}
                      </span>
                      <span class="comments-menu-text">
                        {thread.forgeAuthor === undefined ? "" : `${thread.forgeAuthor} on GitHub: `}
                        {thread.first}
                      </span>
                    </button>
                  ))}
                </Fragment>
              );
            })}
          </div>
          {(toClear.length > 0 || onForgeOpen) && (
            <div class="comments-menu-foot">
              {toClear.length > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  class="comments-menu-clear"
                  title="Closes the open threads here - each can be opened again from its note"
                  onClick={() => {
                    close();
                    clear(threads);
                  }}
                >
                  {toClear.length === threads.length ? "Clear" : `Clear the ${toClear.length} open`}
                </button>
              )}
              {onForgeOpen && <span class="comments-menu-note">GitHub's are resolved on GitHub.</span>}
            </div>
          )}
        </>
      )}
    </div>
  );
};
