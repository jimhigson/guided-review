/* what the page is still waiting for, for the parts of it that show a
   spinner meanwhile. Switching PR shows the PR as soon as its own rows can be
   drawn (its payload, its ticks and notes - all on this machine, and quick);
   what is slower to come, or not there at all for every PR - its forge
   comments, its CI outputs - fills in as the server's state has it */

import { followLive, liveStore, reviewPart } from "./live.ts";
import { server } from "./payload.ts";
import { makeStore } from "./stores.ts";

/** the PR being switched to, while its rows can't be drawn yet */
export const switchingStore = makeStore<string | undefined>(undefined);

/** parts of the review in view the server hasn't sent yet */
export const loadingStore = makeStore<{ github: boolean; actions: boolean }>({ github: false, actions: false });

if (server !== undefined) {
  followLive(() => {
    const view = liveStore.get();
    const github = reviewPart(view, "github") === undefined;
    const actions = reviewPart(view, "actions") === undefined;
    if (loadingStore.get().github !== github || loadingStore.get().actions !== actions) {
      loadingStore.set({ github, actions });
    }
  });
}
