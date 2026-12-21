/* which PRs have commits not pushed yet: the page reads each PR from its
   branch in this checkout, pushed or not, so a PR whose branch is ahead of
   its remote - or was never pushed at all - is labelled "unpushed", since
   what is read here isn't what the forge shows. As built, then as the server
   says on every poll, so a push clears the label without a rebuild */

import { shell } from "./payload.ts";
import { type PushState } from "./ReviewPayload.ts";
import { makeStore } from "./stores.ts";

/** the branches with unpushed commits */
export const unpushedStore = makeStore<Set<string>>(
  new Set(shell.reviews.flatMap((review) => (review.unpushed === true && review.head !== undefined ? [review.head] : []))),
);

/** each branch against its remote's copy, for the label to explain itself */
export const pushesStore = makeStore<Record<string, PushState>>(
  Object.fromEntries(
    shell.reviews.flatMap((review) =>
      review.push !== undefined && review.head !== undefined ? [[review.head, review.push] as const] : [],
    ),
  ),
);

export const followUnpushed = (
  branches: string[] | null | undefined,
  pushes?: Record<string, PushState> | null,
): void => {
  if (branches === null || branches === undefined) {
    return;
  }
  const was = unpushedStore.get();
  if (branches.length !== was.size || branches.some((branch) => !was.has(branch))) {
    unpushedStore.set(new Set(branches));
  }
  // a server from before push states were sent leaves the built ones be
  if (pushes !== null && pushes !== undefined && JSON.stringify(pushes) !== JSON.stringify(pushesStore.get())) {
    pushesStore.set(pushes);
  }
};

const commits = (count: number): string => `${count} commit${count === 1 ? "" : "s"}`;

const ago = (at: number, now: number): string => {
  const minutes = Math.round((now - at) / 60_000);
  const say = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  return (
    minutes < 1 ? "just now"
    : minutes < 60 ? say.format(-minutes, "minute")
    : minutes < 60 * 24 ? say.format(-Math.round(minutes / 60), "hour")
    : say.format(-Math.round(minutes / (60 * 24)), "day")
  );
};

const when = (at: number, now: number): string =>
  `${new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} (${ago(at, now)})`;

/** the label's own word: whether there is anything on the forge at all */
export const pushLabel = (state: PushState | undefined): string =>
  state !== undefined && state.remote === undefined ? "never pushed" : "unpushed";

/**
 * what hovering the label says: how the branch here differs from what was
 * pushed, and when it was pushed - for a reader deciding whether the forge's
 * PR is what they are reading, and whether a push is owed
 */
export const pushTip = (branch: string, state: PushState | undefined, hasPr: boolean, now = Date.now()): string => {
  const readHere = `This page reads ${branch} as it is in this checkout, not as ${hasPr ? "its PR on the forge" : "the forge"} has it.`;
  if (state === undefined) {
    return `${branch} has commits not pushed yet. ${readHere}`;
  }
  if (state.remote === undefined) {
    return [
      `${branch} has never been pushed - no remote this clone knows has a branch of that name.`,
      hasPr ? "" : "There is no PR for it on the forge yet.",
      "This page reads it as it is in this checkout.",
    ]
      .filter((line) => line !== "")
      .join("\n");
  }
  const lines = [
    state.ahead > 0 ? `${commits(state.ahead)} here ${state.ahead === 1 ? "isn't" : "aren't"} on ${state.remote} yet.` : "",
    state.behind > 0 ?
      `${state.remote} has ${commits(state.behind)} this branch no longer has - it was amended or rebased since it was pushed, so the next push replaces ${state.behind === 1 ? "it" : "them"} (--force-with-lease).`
    : "",
    state.pushedAt !== undefined ? `Last pushed from here ${when(state.pushedAt, now)}.`
    : state.seenAt !== undefined ?
      `Pushed from somewhere else - this clone last fetched ${state.remote} ${when(state.seenAt, now)}.`
    : `Pushed once, but this clone doesn't remember when.`,
    readHere,
  ];
  return lines.filter((line) => line !== "").join("\n");
};
