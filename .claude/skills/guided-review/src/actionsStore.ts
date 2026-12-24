/* What the PR's CI said, as the page has it: read from the server, which
   reads it off GitHub Actions as the repo's .guidedReview/config.json asks
   (actionOutputs.ts). Unserved there is none. */

import { type ActionOutputs } from "./actionTypes.ts";
import { reviewId, server } from "./payload.ts";
import { makeStore, toast } from "./stores.ts";

export const actionsStore = makeStore<ActionOutputs | undefined>(undefined);

export const loadActions = async (): Promise<void> => {
  if (server === undefined) {
    actionsStore.set(undefined);
    return;
  }
  const response = await fetch(`/actions?review=${encodeURIComponent(reviewId)}`).catch(() => undefined);
  actionsStore.set(response?.ok === true ? (((await response.json()) as ActionOutputs | null) ?? undefined) : undefined);
};

/** reads them again now, rather than at the server's next round */
export const refreshActions = async (): Promise<void> => {
  if (server === undefined) {
    return;
  }
  const response = await fetch(`/actions-refresh?review=${encodeURIComponent(reviewId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server.token },
    body: "{}",
  }).catch(() => undefined);
  if (response?.ok !== true) {
    toast("couldn't read the CI outputs again - the review server isn't answering", "warn");
    return;
  }
  actionsStore.set(((await response.json()) as ActionOutputs | null) ?? undefined);
};

/** the state a poll brought, taken in only where it differs */
export const takeActions = (incoming: ActionOutputs | null | undefined): void => {
  if (JSON.stringify(incoming ?? null) !== JSON.stringify(actionsStore.get() ?? null)) {
    actionsStore.set(incoming ?? undefined);
  }
};
