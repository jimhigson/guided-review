/* what the page is still fetching, for the parts of it that show a spinner
   meanwhile. Switching PR shows the PR as soon as its own rows can be drawn
   (its payload, its ticks and notes - all on this machine, and quick); what
   is slower to come, or not there at all for every PR - its forge comments,
   its CI outputs - fills in as it arrives */

import { makeStore } from "./stores.ts";

/** the PR being switched to, while its rows can't be drawn yet */
export const switchingStore = makeStore<string | undefined>(undefined);

/** parts of the review in view still on their way */
export const loadingStore = makeStore<{ github: boolean; actions: boolean }>({ github: false, actions: false });

export const setLoading = (part: "github" | "actions", loading: boolean): void => {
  if (loadingStore.get()[part] !== loading) {
    loadingStore.set({ ...loadingStore.get(), [part]: loading });
  }
};
