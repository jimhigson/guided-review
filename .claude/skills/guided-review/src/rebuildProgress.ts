/* a rebuild the server has under way - which reviews it is reading again,
   which it kept - for the page to show for as long as it lasts, rather than
   a toast that has gone by the time a big stack is done */

import { type RebuildProgress } from "./ReviewPayload.ts";
import { makeStore } from "./stores.ts";

export const rebuildProgressStore = makeStore<RebuildProgress | null>(null);

export const followRebuildProgress = (progress: RebuildProgress | null | undefined): void => {
  const now = progress ?? null;
  if (JSON.stringify(now) !== JSON.stringify(rebuildProgressStore.get())) {
    rebuildProgressStore.set(now);
  }
};
