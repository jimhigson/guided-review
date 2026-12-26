/* What the PR's CI said, as the page has it: the server's - read off GitHub
   Actions as the repo's .guidedReview/config.json asks (actionOutputs.ts),
   sent over the socket as the review's `actions` whenever it changes (null
   where there are none). Unserved there is none. */

import { type ActionOutputs } from "./actionTypes.ts";
import { act, followLive, liveStore, reviewPart } from "./live.ts";
import { server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";

export const actionsStore = makeStore<ActionOutputs | undefined>(undefined);

if (server !== undefined) {
  // the review in view's, the very object the server's state has
  followLive(() => {
    const actions = reviewPart<ActionOutputs | null>(liveStore.get(), "actions") ?? undefined;
    if (actions !== actionsStore.get()) {
      actionsStore.set(actions);
    }
  });
}

/** reads them again now, rather than at the server's next round - what it
    reads comes in its state */
export const refreshActions = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const { status } = await act("actions-refresh", {});
  if (status !== 200) {
    toast("couldn't read the CI outputs again - the review server isn't answering", "warn");
  }
};
