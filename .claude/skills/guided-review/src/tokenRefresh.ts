/* a page left open across a restart of its server holds a token the new
   server never made, and every write it sends is refused. Rather than the
   reader being told to reload, the page asks the server for the token it
   has now (GET /token - no more than GET / already hands out) and sends the
   write again: once, and only for a refusal that says the token was stale.
   Every request the page makes with a token goes through here, so none of
   them needs to know. */

import { server } from "./payload.ts";

const send = window.fetch.bind(window);

let asking: Promise<string | undefined> | undefined;

/** the server's token now - one request, however many writes wait on it */
const tokenNow = (): Promise<string | undefined> => {
  asking ??= send("/token")
    .then(async (response) => (response.ok ? ((await response.json()) as { token?: string }).token : undefined))
    .catch(() => undefined)
    .finally(() => {
      asking = undefined;
    });
  return asking;
};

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
  // a server from before GET /token said only this
  if (said.staleToken !== true && said.error?.startsWith("stale token") !== true) {
    return response;
  }
  const token = await tokenNow();
  if (token === undefined || token === sent) {
    return response;
  }
  server.token = token;
  const headers = new Headers(init?.headers);
  headers.set("X-Review-Token", token);
  return send(input, { ...init, headers });
};
