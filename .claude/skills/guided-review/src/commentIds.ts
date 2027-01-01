/* a comment's id. Every thread of notes has one, and so does every message
   in it. Each is made where it is first said: on the page, by the server, or
   by an agent's reply.ts. A link names a comment by it (the page's
   ?comment=, which findComment.ts reads for an agent handed such a link).
   Random, so any of them can make one without asking the others */

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

const randomPart = (length: number): string =>
  [...crypto.getRandomValues(new Uint8Array(length))].map((byte) => alphabet[byte % alphabet.length]).join("");

/** a new thread's id (`n-…`), or a message's (`m-…`) */
export const newCommentId = (kind: "note" | "message"): string => `${kind === "note" ? "n" : "m"}-${randomPart(10)}`;

/** an id as newCommentId makes them: one sent in any other shape isn't used */
export const isCommentId = (id: unknown): id is string => typeof id === "string" && /^[nm]-[0-9a-z]{10}$/.test(id);
