/* The page a stack build replaces, for what it can keep of it.
 *
 * A branch moving rebuilds the stack page, and most of the page is what it
 * was: a commit, an amend or a rename in one PR gives every PR above it new
 * commits, but not a new diff. A review is made from its diff (the files, and
 * what is in them, which `git diff --raw` names by blob), its reading order
 * and the build's options - its fingerprint (fingerprintOf). A PR whose
 * fingerprint is the one the page it replaces recorded keeps that page's
 * review of it, its blocks copied rather than every file read from git again.
 * Only what names commits is worked out afresh (refreshedPayload).
 *
 * One thing a review holds that its diff alone doesn't decide: whether a
 * renamed name is gone from the whole branch, which mechanicalChanges.ts asks
 * of the tree. A kept review keeps the answer it had.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { type ReviewPayload, type ShellReview } from "./src/ReviewPayload.ts";

export type PreviousBuild = {
  reviews: ShellReview[];
  /** an inert block's text, by element id - json, escaped as jsonBlock writes it */
  raw: (id: string) => string | undefined;
};

/** the code a review's payload is made by: a page built by other code has
    nothing to keep, whatever its fingerprints say */
export const assemblyVersion = ((): string => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const hash = createHash("sha256");
  // every build-side file, and what they take from the page's own source
  for (const file of [
    ...readdirSync(dir).filter((name) => name.endsWith(".ts")).sort(),
    "src/ReviewPayload.ts",
    "src/imagePaths.ts",
    "src/githubTypes.ts",
  ]) {
    const path = join(dir, file);
    if (existsSync(path)) {
      hash.update(file).update(readFileSync(path));
    }
  }
  return hash.digest("hex");
})();

export const readPreviousBuild = (path: string): PreviousBuild | undefined => {
  if (!existsSync(path)) {
    return undefined;
  }
  const html = readFileSync(path, "utf8");
  const raw = (id: string): string | undefined => {
    const open = `<script type="application/json" id="${id}">`;
    const start = html.indexOf(open);
    if (start === -1) {
      return undefined;
    }
    const to = html.indexOf("</script>", start + open.length);
    return to === -1 ? undefined : html.slice(start + open.length, to);
  };
  const shell = raw("shell");
  if (shell === undefined) {
    return undefined;
  }
  try {
    return { reviews: (JSON.parse(shell) as { reviews: ShellReview[] }).reviews, raw };
  } catch {
    return undefined;
  }
};

const block = (id: string, text: string): string => `<script type="application/json" id="${id}">${text}</script>`;

/**
 * a review the page it replaces built from the same fingerprint, with its
 * payload refreshed and its image blocks as they were - or undefined, to be
 * built afresh
 */
export const keptReview = (
  previous: PreviousBuild | undefined,
  key: string,
  fingerprint: string | undefined,
  /** the payload with what names commits worked out afresh - or undefined,
      where it turns out not to be the same review after all */
  refresh: (payload: ReviewPayload) => ReviewPayload | undefined,
): { review: ShellReview; payload: ReviewPayload; blocks: string[] } | undefined => {
  const review = previous?.reviews.find((candidate) => candidate.key === key);
  if (previous === undefined || review?.block === undefined || fingerprint === undefined || review.fingerprint !== fingerprint) {
    return undefined;
  }
  const text = previous.raw(review.block);
  if (text === undefined) {
    return undefined;
  }
  let payload: ReviewPayload | undefined;
  try {
    payload = refresh(JSON.parse(text) as ReviewPayload);
  } catch {
    return undefined;
  }
  if (payload === undefined) {
    return undefined;
  }
  const images: string[] = [];
  for (const { block: id } of Object.values(payload.images ?? {})) {
    if (id === "") {
      continue;
    }
    const image = previous.raw(id);
    if (image === undefined) {
      return undefined;
    }
    images.push(block(id, image));
  }
  return {
    review,
    payload,
    blocks: [block(review.block, JSON.stringify(payload).replaceAll("<", "\\u003c")), ...images],
  };
};

/** a review carried over exactly as the page it replaces had it - shell entry,
    payload and images - for one whose rebuild is put off till later */
export const carriedAsIs = (
  previous: PreviousBuild | undefined,
  key: string,
): { review: ShellReview; blocks: string[] } | undefined => {
  const review = previous?.reviews.find((candidate) => candidate.key === key);
  const text = review?.block === undefined ? undefined : previous?.raw(review.block);
  if (previous === undefined || review?.block === undefined || text === undefined) {
    return undefined;
  }
  let images: string[];
  try {
    images = Object.values((JSON.parse(text) as ReviewPayload).images ?? {}).flatMap(({ block: id }) => {
      const image = id === "" ? undefined : previous.raw(id);
      return image === undefined ? [] : [block(id, image)];
    });
  } catch {
    return undefined;
  }
  return { review, blocks: [block(review.block, text), ...images] };
};
