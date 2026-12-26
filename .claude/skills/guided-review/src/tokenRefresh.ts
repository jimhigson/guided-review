/* a page left open across a restart of its server holds a token the new
   server never made, and every write it sends is refused. Rather than the
   reader being told to reload, the page takes the token the server has now
   from its socket (`token`, in the server's state - no more than GET /
   already hands out) and sends the write again: once, and only for a
   refusal that says the token was stale. Every request the page makes with
   a token goes through here, so none of them needs to know. */

import { liveStore } from "./live.ts";
import { server } from "./payload.ts";

const send = window.fetch.bind(window);

/** the server's token, once its state has one other than `stale` - or
    undefined, where it hasn't said one within a few seconds */
const tokenOtherThan = (stale: string): Promise<string | undefined> =>
  new Promise((resolve) => {
    const now = (): string | undefined => {
      const token = liveStore.get()?.page.token;
      return typeof token === "string" && token !== "" && token !== stale ? token : undefined;
    };
    if (now() !== undefined) {
      resolve(now());
      return;
    }
    const timer = setTimeout(() => {
      stop();
      resolve(undefined);
    }, 5_000);
    const stop = liveStore.subscribe(() => {
      const token = now();
      if (token !== undefined) {
        clearTimeout(timer);
        stop();
        resolve(token);
      }
    });
  });

const tokenSent = (init: RequestInit | undefined): string | undefined => {
  const headers = init?.headers;
  if (headers === undefined) {
    return undefined;
  }
  return headers instanceof Headers ? (headers.get("X-Review-Token") ?? undefined)
    : Array.isArray(headers) ? headers.find(([name]) => name.toLowerCase() === "x-review-token")?.[1]
    : (headers as Record<string, string>)["X-Review-Token"];
};

window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const response = await send(input, init);
  const sent = tokenSent(init);
  if (response.status !== 403 || sent === undefined || server === undefined) {
    return response;
  }
  const said = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { error?: string; staleToken?: boolean };
  // a server from before it said why said only this
  if (said.staleToken !== true && said.error?.startsWith("stale token") !== true) {
    return response;
  }
  const token = await tokenOtherThan(sent);
  if (token === undefined) {
    return response;
  }
  server.token = token;
  const headers = new Headers(init?.headers);
  headers.set("X-Review-Token", token);
  return send(input, { ...init, headers });
};
