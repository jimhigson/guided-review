import { useLayoutEffect, useMemo, useRef } from "preact/hooks";

import { commitHere, goToPlace } from "../alsoEditedIn.ts";
import { activeReview, shell } from "../payload.ts";
import { isHeldKey, type ShellReview } from "../ReviewPayload.ts";
import { fillWithMarkdown, htmlOfMarkdown } from "../richMarkdown.ts";

/** a link to a file of this page - `?review=…&commit=…&file=…`, as reply.ts
    writes for the files an agent edited - and where it goes */
const placeIn = (href: string): { review: ShellReview; commit: string | undefined; path: string } | undefined => {
  const url = new URL(href, window.location.href);
  const path = url.searchParams.get("file");
  if (url.origin !== window.location.origin || url.pathname !== window.location.pathname || path === null) {
    return undefined;
  }
  const review = shell.reviews.find((candidate) => candidate.key === (url.searchParams.get("review") ?? activeReview.key));
  if (review?.block === undefined) {
    return undefined;
  }
  const commit = url.searchParams.get("commit") ?? undefined;
  // held edits since committed or discarded: the file is in the PR read whole
  const gone = commit !== undefined && isHeldKey(commit) && review.key === activeReview.key && !commitHere(commit);
  return { review, commit: gone ? undefined : commit, path };
};

/**
 * markdown someone else wrote - an agent's message, a PR's comment - as
 * GitHub renders it (richMarkdown.ts): tables, task lists, raw html
 * sanitised, <details> that fold, mermaid charts. A link to a file of the
 * review reads it here, in place, as the contents does (a modified click is
 * the browser's - a new tab, say); any other opens in a tab of its own, so
 * following it never leaves the review, or an edit not yet saved with it.
 *
 * The html is put in by hand, and only when the text itself changes: a
 * redraw that brings the same text again must leave a fold the reader
 * opened, or a chart drawn, as they are
 */
export const Markdown = ({ text, className = "" }: { text: string; className?: string }) => {
  const box = useRef<HTMLDivElement>(null);
  const html = useMemo(() => htmlOfMarkdown(text), [text]);
  useLayoutEffect(() => {
    if (box.current !== null) {
      fillWithMarkdown(box.current, html, (href) => placeIn(href) !== undefined);
    }
  }, [html]);
  return (
    <div
      class={`md ${className}`}
      ref={box}
      onClick={(event) => {
        const link = (event.target as Element | null)?.closest?.("a.md-file-link");
        if (link === null || link === undefined || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        const place = placeIn(link.getAttribute("href") ?? "");
        if (place === undefined) {
          return;
        }
        event.preventDefault();
        void goToPlace(place.review, place.commit, place.path);
      }}
    />
  );
};
