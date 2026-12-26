/* a review's reading order as the server holds it, and sends it to the page
   (liveHub.ts, live.ts): its chapters, each kept by what it is - the commit
   it reads and its title - so one chapter rewritten, gained or lost is a
   change to that chapter alone, and its neighbours stay the very objects
   they were. Their order is a list of those keys. Shared by both ends, and
   by a page opened as a file, which makes the same shape of its own
   payload. No runtime dependency on the DOM: serve.ts imports it. */

import { type ReviewGroup } from "./ReviewPayload.ts";

/** the reading order: each chapter by its key, and the keys in order */
export type LiveChapters = { order: string[]; chapters: Record<string, ReviewGroup> };

/** each chapter's key: what it is, not where it sits - the commit it reads,
    and its title (or that it is the live one), a repeat told apart by count.
    The page keys what is folded and open by these */
export const chapterKeysOf = (groups: readonly ReviewGroup[]): string[] => {
  const seen = new Map<string, number>();
  return groups.map((group) => {
    const name = `${group.commit ?? ""}|${group.live === true ? "\u0000live" : group.title}`;
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return count === 0 ? name : `${name}#${count}`;
  });
};

/** a list of chapters, keyed */
export const liveChaptersOf = (groups: readonly ReviewGroup[]): LiveChapters => {
  const keys = chapterKeysOf(groups);
  return {
    order: keys,
    chapters: Object.fromEntries(groups.map((group, index) => [keys[index] ?? String(index), group])),
  };
};

/** the chapters back in reading order */
export const groupsOfLive = (live: LiveChapters): ReviewGroup[] =>
  live.order.flatMap((key) => {
    const chapter = live.chapters[key];
    return chapter === undefined ? [] : [chapter];
  });
