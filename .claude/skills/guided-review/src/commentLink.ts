/* a link to a comment: the page's url with the review and `comment=<id>`.
   Opened, the page goes to that comment once its thread is in - the notes
   are in before the first paint, a GitHub thread may come a little later -
   and drops `comment` from the url, so a reload keeps the reader's place
   rather than going back to it. An agent handed one finds the comment with
   findComment.ts */

import { threadWithId } from "./commentCounts.ts";
import { githubStore } from "./github.ts";
import { notesStore } from "./notes.ts";
import { pageActions } from "./pageActions.ts";
import { activeReview } from "./payload.ts";
import { toast } from "./stores.ts";

/** how long a linked comment is waited for before the page says it isn't there */
const waitMs = 15_000;

export const commentLink = (id: string): string => {
  const url = new URL(window.location.pathname, window.location.origin);
  if (activeReview.key !== undefined) {
    url.searchParams.set("review", activeReview.key);
  }
  url.searchParams.set("comment", id);
  return url.toString();
};

const dropFromUrl = (): void => {
  const url = new URL(window.location.href);
  url.searchParams.delete("comment");
  window.history.replaceState(window.history.state, "", url);
};

/** goes to the comment the url names, if it names one */
export const followCommentLink = (): void => {
  const id = new URLSearchParams(window.location.search).get("comment");
  if (id === null || id === "") {
    return;
  }
  let stops: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (): void => {
    for (const stop of stops) {
      stop();
    }
    stops = [];
    clearTimeout(timer);
    dropFromUrl();
  };
  const go = (): void => {
    const thread = threadWithId(notesStore.get(), githubStore.get(), id);
    if (thread !== undefined) {
      finish();
      pageActions.goToThread(thread);
    }
  };
  stops = [notesStore.subscribe(go), githubStore.subscribe(go)];
  timer = setTimeout(() => {
    finish();
    toast("That comment isn't in this review any more.", "warn");
  }, waitMs);
  go();
};
