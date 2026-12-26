#!/usr/bin/env node
/* Build ONE page holding the guided reviews of a whole PR stack.
 *
 *   node buildStack.ts --dir <stackDir> --out <review.html> [--current <pr>]
 *                      [--repo <dir>]
 *                      [--max-diff-lines <n>] [--max-side-lines <n>] [--max-images <n>]
 *
 * The stack directory is the coordination point between however many agents
 * contribute:
 *
 *   <stackDir>/stack.json              resolveStack.ts output - the chain
 *   <stackDir>/<key>.groups.json       that layer's authored groups (one author each)
 *   <stackDir>/<key>.instructions.md   optional: a request for another agent to
 *                                      write the groups json above
 *
 * <key> is the layer's PR number, or - for a layer that is only local, with no
 * PR pushed for it - its branch name as a slug. resolveStack.ts prints the key
 * of every layer, so read it from stack.json rather than guessing.
 *
 * Every layer is collected into the page. A layer with no groups json yet -
 * a PR nobody has written a reading order for, such as one just added under
 * the stack - is still there to read, with its files in path order, one
 * chapter per directory, and the stack bar says it has no reading order
 * (or that it is awaiting review, when an instructions file exists).
 * Contributing is: write your layer's groups json into the directory and
 * re-run this build - the serving process picks up the overwritten html
 * without restarting.
 *
 * Every layer is read from its branch in this checkout - the stack as it is
 * here, pushed or not - and only a PR with no branch here (checked out
 * nowhere, or from a fork) is fetched from refs/pull/<n>/head, matching
 * resolvePr.sh. Each layer is diffed against the layer below it - the range
 * GitHub shows for a stacked PR, and the same range for a stack that hasn't
 * been pushed anywhere. A layer whose branch has commits its remote doesn't
 * is recorded as unpushed, for the stack bar to say so.
 *
 * A build replacing a page keeps that page's review of every PR whose diff,
 * reading order and options are what they were (previousBuild.ts): a branch
 * moving - an amend, a commit, a rebase - reads only the PRs it changed, not
 * the whole stack. --fresh reads every PR again regardless.
 *
 * With GR_BUILD_PROGRESS=1, each PR is announced as it is begun and as it is
 * done, one `GR_PROGRESS <json>` line each, for serve.ts to tell an open page.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildPage } from "./buildPage.ts";
import { assemblyVersion, keptReview, readPreviousBuild } from "./previousBuild.ts";
import { staleAbove } from "./stackEdit.ts";
import {
  type AuthoredCommit,
  type AuthoredGroups,
  baseShaOf,
  collectReview,
  fingerprintOf,
  finishCss,
  editIndexOf,
  fetchStackRefs,
  git,
  jsonBlock,
  page,
  readResolvedStack,
  reviewBlockId,
  type StackEntry,
  sizeOf,
  pathOrderByCommitOf,
  pathOrderOf,
  pushFieldsOf,
  refreshedPayload,
  type ReviewOptions,
  stackHeadRef,
  stackTrunkRef,
  githubRepoUrl,
} from "./reviewAssembly.ts";
import {
  type ChangeSize,
  type RebuildRecipe,
  type ReviewGroup,
  type ReviewItem,
  type ReviewShell,
  type ShellReview,
} from "./src/ReviewPayload.ts";

/** a shell entry's size, where git can say it */
const withSize = (repo: string, base: string, head: string): { size?: ChangeSize } => {
  const size = sizeOf(repo, base, head);
  return size === undefined ? {} : { size };
};

/** one layer's authored review, kept for the every-layer-at-once one */
type AuthoredLayer = {
  entry: StackEntry;
  authored: AuthoredGroups;
  /** a layer nobody wrote a reading order for, read in path order: commit
      by commit, for an every-PR review read that way */
  byCommit?: () => AuthoredCommit[];
  /** where it sits in the whole stack, "PR 2/3" - counting every PR, reviewed
      or not, so a PR is called the same everywhere on the page */
  place: string;
};

const escapeText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * what the whole-stack review leads with: each PR of the stack saying what it
 * does, in its own author's words (its title and lede). A reader arriving at
 * the stack wants to know what is in it - not how this page was assembled,
 * which is a footnote at most.
 */
const stackSummary = (layers: AuthoredLayer[]): string =>
  layers
    .map(({ entry, authored, place }) => {
      const title = escapeText(authored.meta?.title ?? entry.label);
      const lede = authored.meta?.lede ?? "";
      return (
        `<span class="pr-summary">` +
        `<span class="layer-chip" title="${escapeText(entry.label)}">${place}</span> ` +
        `<strong>${title}</strong>` +
        (lede === "" ? "" : ` <span class="pr-summary-text">${lede}</span>`) +
        `</span>`
      );
    })
    .join("");

/** the key and block the whole-stack review lives at - "all" is not a branch
    name (git forbids a bare path component to collide with nothing, but a
    layer keyed "all" would be a branch literally called all, so guard it) */
const aggregateKey = (entries: StackEntry[]): string =>
  entries.some((entry) => entry.key === "all") ? "all-layers" : "all";

/**
 * every authored layer in one reading order, for reviewing the stack as the
 * single change it will land as.
 *
 * Each file appears once, in the lowest layer that touches it - the layer that
 * introduces something is where reading it makes sense, and a file changed
 * again higher up is still the same file. Its note carries what every layer
 * said about it, each labelled with its layer, and it remembers which layers
 * those were so the page can say so on the row.
 */
/** every layer's commits, in stack order, each knowing which PR it is from -
    what the every-PR review is read through when the layers were authored
    commit by commit */
const mergeCommits = (layers: AuthoredLayer[]): AuthoredCommit[] =>
  layers.flatMap(({ entry, authored, byCommit, place }) =>
    (authored.commits ?? byCommit?.() ?? []).map((commit) => ({
      ...commit,
      pr: `${place} (${entry.label})`,
    })),
  );

const mergeLayers = (layers: AuthoredLayer[]): ReviewGroup[] => {
  const notesByPath = new Map<string, { label: string; name: string; note: string }[]>();
  const layersByPath = new Map<string, { label: string; name: string }[]>();
  // "PR 2/3" rather than the branch or the number: where a change sits in the
  // stack is what a reader needs, and it reads the same whether the stack has
  // been pushed or not
  for (const { entry, authored, place: label } of layers) {
    for (const group of authored.groups ?? []) {
      for (const item of group.items) {
        layersByPath.set(item.path, [
          ...(layersByPath.get(item.path) ?? []),
          { label, name: entry.label },
        ]);
        if (item.note !== undefined && item.note.trim() !== "") {
          notesByPath.set(item.path, [
            ...(notesByPath.get(item.path) ?? []),
            { label, name: entry.label, note: item.note },
          ]);
        }
      }
    }
  }

  /** one layer's note reads as itself; several are labelled, so it's clear
      which layer is talking about what it did */
  const noteFor = (path: string): string | undefined => {
    const notes = notesByPath.get(path) ?? [];
    const [only] = notes;
    if (only === undefined) {
      return undefined;
    }
    return notes.length === 1 ? only.note : (
        notes
          .map(
            ({ label, name, note }) =>
              `<span class="note-from"><span class="note-layer" title="${name}">${label}</span> ${note}</span>`,
          )
          .join("")
      );
  };

  const seen = new Set<string>();
  const groups: ReviewGroup[] = [];
  for (const { entry, authored, place } of layers) {
    for (const group of authored.groups ?? []) {
      const items: ReviewItem[] = group.items
        .filter((item) => !seen.has(item.path))
        .map((item) => {
          seen.add(item.path);
          return {
            ...item,
            ...(noteFor(item.path) === undefined ? {} : { note: noteFor(item.path) }),
            layers: layersByPath.get(item.path) ?? [{ label: place, name: entry.label }],
          };
        });
      if (items.length > 0) {
        groups.push({
          title: `${place} (${entry.label}): ${group.title}`,
          ...(group.blurb === undefined ? {} : { blurb: group.blurb }),
          items,
        });
      }
    }
  }
  return groups;
};

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    out: { type: "string" },
    current: { type: "string" },
    repo: { type: "string" },
    "max-side-lines": { type: "string", default: "2000" },
    "max-images": { type: "string", default: "100" },
    fresh: { type: "boolean", default: false },
  },
});

if (values.dir === undefined || values.out === undefined) {
  console.log(
    "buildStack.ts --dir <stackDir> --out <review.html> [--current <pr>] [--repo <dir>]",
  );
  process.exit(1);
}
const stackDir = values.dir;
const outPath = values.out;

const repo = values.repo ?? git(process.cwd(), "rev-parse", "--show-toplevel").trim();
const stack = readResolvedStack(join(stackDir, "stack.json"));

/** the page this build replaces, for the reviews it can keep */
const previous = values.fresh === true ? undefined : readPreviousBuild(outPath);

/** where a PR's build has got to: begun (reading its files from git), or
    done - read, or kept as the page it replaces had it */
type Progress = { key: string; label: string; state: "reading" | "read" | "kept" } | { state: "page" };

const progress = (said: Progress): void => {
  if (process.env.GR_BUILD_PROGRESS === "1") {
    console.log(`GR_PROGRESS ${JSON.stringify(said)}`);
  }
};

/**
 * one PR's review: the replaced page's, where it was built from the same
 * fingerprint and its renames still hold, else read from git afresh
 */
const reviewOf = (
  key: string,
  label: string,
  options: ReviewOptions,
  authored: AuthoredGroups,
  /** what its reading order leaves out is recorded on its first build, and
      the builds after it are told it - as a PR's is, and "all"'s isn't */
  recordsLeftOut: boolean,
  /** where its reading order is written - or will be, by whoever writes
      it - for a served page to follow */
  groupsFile?: string,
): {
  payload: ReturnType<typeof collectReview>["payload"];
  blocks: string[];
  baseSha: string;
  fingerprint: string | undefined;
  kept: boolean;
  empty: string[];
} => {
  const imagePrefix = `img-${key}`;
  const fingerprint = fingerprintOf(repo, options, authored, imagePrefix, assemblyVersion);
  const kept = keptReview(previous, key, fingerprint, (payload) => refreshedPayload(repo, options, payload));
  if (kept !== undefined) {
    progress({ key, label, state: "kept" });
    return { payload: kept.payload, blocks: kept.blocks, baseSha: baseShaOf(repo, options), fingerprint, kept: true, empty: [] };
  }
  progress({ key, label, state: "reading" });
  const collected = collectReview(repo, options, authored, imagePrefix);
  if (groupsFile !== undefined) {
    collected.payload.groupsFile = groupsFile;
  }
  progress({ key, label, state: "read" });
  return {
    payload: collected.payload,
    blocks: [jsonBlock(reviewBlockId(key), collected.payload), ...collected.imageBlocks],
    baseSha: collected.baseSha,
    // a first build works out what its reading order leaves out, and the
    // builds after it are told: the same review, which the fingerprint says
    fingerprint:
      recordsLeftOut && options.leftOut === undefined ?
        fingerprintOf(repo, { ...options, leftOut: collected.payload.leftOut ?? [] }, authored, imagePrefix, assemblyVersion)
      : fingerprint,
    kept: false,
    empty: collected.empty,
  };
};

const main = async (): Promise<void> => {
  fetchStackRefs(repo, stack.entries, true);

  const reviews: ShellReview[] = [];
  const reviewBlocks: string[] = [];
  const carried: string[] = [];
  const authoredLayers: AuthoredLayer[] = [];

  const [bottom] = stack.entries;
  if (bottom === undefined) {
    throw new Error("stack.json has no entries");
  }
  // each layer as this checkout has it - its local branch, pushed or not -
  // and only a PR with no branch here as the forge has it
  const headRefs = new Map<StackEntry, string>();
  const headRefOf = (entry: StackEntry): string => {
    const known = headRefs.get(entry) ?? stackHeadRef(repo, entry);
    headRefs.set(entry, known);
    return known;
  };
  const trunk = stackTrunkRef(repo, bottom.base, headRefOf(bottom));
  // a stacked PR's base branch is the head of the PR below it, so the
  // sibling's head is the exact base ref
  const baseOf = (index: number): string => {
    const below = stack.entries[index - 1];
    return below === undefined ? trunk : headRefOf(below);
  };

  // the PRs not on top of the PR below as it is now - it was amended, or
  // committed to, and they haven't been rebased onto it. A fork's branch
  // isn't anything here, whatever it is called
  const notRebased = new Set(staleAbove(repo, stack.entries.map((entry) => (entry.fork === true ? "" : entry.head))));

  for (const [index, entry] of stack.entries.entries()) {
    const groupsPath = join(stackDir, `${entry.key}.groups.json`);
    const base = baseOf(index);
    const bare: ShellReview = {
      key: entry.key,
      label: entry.label,
      title: entry.title,
      url: entry.url,
      head: entry.head,
      ...withSize(repo, base, headRefOf(entry)),
      ...(headRefOf(entry) === entry.head ? { local: true } : {}),
      ...(headRefOf(entry) === entry.head ? pushFieldsOf(repo, entry.head) : {}),
      ...(notRebased.has(entry.head) ? { notRebased: true } : {}),
    };

    // a layer nobody has written a reading order for is read in path order,
    // and gets its own as soon as someone writes one
    const ordered = existsSync(groupsPath);
    const awaiting = !ordered && existsSync(join(stackDir, `${entry.key}.instructions.md`));
    const authored =
      ordered ?
        (JSON.parse(readFileSync(groupsPath, "utf8")) as AuthoredGroups)
      : pathOrderOf(repo, entry.head, base, headRefOf(entry));
    authoredLayers.push({
      entry,
      authored,
      place: `PR ${index + 1}/${stack.entries.length}`,
      ...(ordered ? {} : { byCommit: () => pathOrderByCommitOf(repo, base, headRefOf(entry)) }),
    });
    // the files the layer's first build left out of its reading order, on
    // purpose - kept, so a file that comes into the PR later (a commit made
    // since) is shown as new rather than taken as left out too. A layer in
    // path order leaves nothing out, and keeps no record of it: what the
    // first authored build leaves out is what counts
    const leftOutPath = join(stackDir, `${entry.key}.left-out.json`);
    const leftOut =
      !ordered ? []
      : existsSync(leftOutPath) ? (JSON.parse(readFileSync(leftOutPath, "utf8")) as string[])
      : undefined;
    const collected = reviewOf(
      entry.key,
      entry.label,
      {
        mode: "pr",
        base,
        head: headRefOf(entry),
        ...(entry.number === undefined ? {} : { pr: String(entry.number) }),
        ...(leftOut === undefined ? {} : { leftOut }),
        maxSideLines: Number(values["max-side-lines"]),
        maxImages: Number(values["max-images"]),
      },
      authored,
      true,
      resolve(groupsPath),
    );
    if (leftOut === undefined) {
      writeFileSync(leftOutPath, `${JSON.stringify(collected.payload.leftOut ?? [])}\n`, "utf8");
    }

    reviews.push({
      ...bare,
      ...(ordered ? {} : { unordered: true }),
      ...(awaiting ? { awaitingContribution: true } : {}),
      block: reviewBlockId(entry.key),
      reviewId: collected.payload.id,
      baseSha: collected.baseSha,
      // what the server follows: a layer read from its branch here is built
      // again when the branch moves, and shows files that come into it live
      ...(bare.local === true ? { baseRef: base, headSha: git(repo, "rev-parse", headRefOf(entry)).trim() } : {}),
      ...(collected.fingerprint === undefined ? {} : { fingerprint: collected.fingerprint }),
    });
    reviewBlocks.push(...collected.blocks);
    carried.push(entry.key);

    console.log(
      `${entry.label}  ${Object.keys(collected.payload.stats).length} files, ${collected.blocks.length - 1} images  (${collected.payload.id})${collected.kept ? "  - kept, unchanged" : ""}`,
    );
    for (const path of collected.empty) {
      console.error(`  warning: no diff found for ${path}`);
    }
  }

  const [firstCarried] = carried;
  if (firstCarried === undefined) {
    throw new Error(`stack.json in ${stackDir} has no layers - nothing to build`);
  }

  // every layer at once: the stack read as the one change it lands as,
  // measured from the trunk to the top of the stack
  // layers authored commit by commit stay that way when read together: every
  // commit of every PR in order, rather than each file listed once
  const perCommit = authoredLayers.some(({ authored }) => authored.commits !== undefined);

  if (authoredLayers.length > 1) {
    const top = authoredLayers.at(-1)?.entry;
    const labels = authoredLayers.map(({ entry }) => entry.label);
    const key = aggregateKey(stack.entries);
    if (top !== undefined) {
      const collected = reviewOf(
        key,
        "all",
        {
          mode: "pr",
          base: trunk,
          head: headRefOf(top),
          maxSideLines: Number(values["max-side-lines"]),
          maxImages: Number(values["max-images"]),
        },
        perCommit ?
          {
            meta: {
              title: `All ${labels.length} PRs, commit by commit`,
              headerTitle: "all PRs",
              eyebrow: "every PR at once",
              lede: stackSummary(authoredLayers),
              facts: [`${labels.length} PRs, every commit of each`],
            },
            commits: mergeCommits(authoredLayers),
          }
        : {
            meta: {
              title: `All ${labels.length} PRs together`,
              headerTitle: "all PRs",
              eyebrow: "every PR at once",
              lede: stackSummary(authoredLayers),
              facts: [
                `measured from <code>${bottom.base}</code> to <code>${top.label}</code> - the change as it will land`,
                "each file once, under the first PR that touches it",
              ],
            },
            groups: mergeLayers(authoredLayers),
          },
        false,
      );
      reviews.push({
        key,
        label: "all",
        title: `every PR at once (${labels.join(" → ")})`,
        url: "",
        aggregate: true,
        block: reviewBlockId(key),
        reviewId: collected.payload.id,
        baseSha: collected.baseSha,
        // what an open page compares against, to take a rebuild in
        headSha: git(repo, "rev-parse", headRefOf(top)).trim(),
        ...withSize(repo, trunk, headRefOf(top)),
        ...(collected.fingerprint === undefined ? {} : { fingerprint: collected.fingerprint }),
      });
      reviewBlocks.push(...collected.blocks);
      carried.push(key);
      console.log(
        `all  ${Object.keys(collected.payload.stats).length} files, ${collected.blocks.length - 1} images  (${collected.payload.id})${collected.kept ? "  - kept, unchanged" : ""}`,
      );
      for (const path of collected.empty) {
        console.error(`  warning: ${path} has no diff across the whole stack (changed then undone?)`);
      }
    }
  }

  // --current takes a key, a pr number or a branch, whichever the caller has
  const requested = stack.entries.find(
    (entry) =>
      values.current !== undefined &&
      [entry.key, entry.head, entry.number === undefined ? undefined : String(entry.number)].includes(
        values.current,
      ),
  )?.key;
  const current =
    requested !== undefined && carried.includes(requested) ? requested
    : carried.includes(stack.current) ? stack.current
    : firstCarried;

  // every layer's, reviewed or not, so a row can say a file is edited in a
  // PR nobody has written a review of yet
  const edits = editIndexOf(
    repo,
    stack.entries.map((entry, index) => ({ key: entry.key, base: baseOf(index), head: headRefOf(entry) })),
  );
  // where "View on GitHub" goes, for each PR and each of their commits
  const onGithub = githubRepoUrl(repo);
  const shell: ReviewShell = { reviews, current, edits, ...(onGithub === undefined ? {} : { forge: onGithub }) };
  progress({ state: "page" });
  const { script, css } = await buildPage();
  // how to build this page again - for the server, once the page itself has
  // moved the stack's branches (committing held edits, restacking). Never on
  // its own: the authored groups name commits, and only the page knows what
  // each became
  const recipe: RebuildRecipe = {
    kind: "stack",
    args: [
      "--dir",
      resolve(stackDir),
      "--repo",
      resolve(repo),
      "--max-side-lines",
      String(values["max-side-lines"]),
      "--max-images",
      String(values["max-images"]),
    ],
    authored: null,
    leftOut: [],
    follow: false,
  };
  const html = page(shell, [...reviewBlocks, jsonBlock("recipe", recipe)], script, finishCss(css));
  // whole or not at all: a served page is read while it is being rebuilt
  const partial = `${outPath}.${process.pid}.partial`;
  writeFileSync(partial, html, "utf8");
  renameSync(partial, outPath);

  console.log(
    `stack   ${reviews.map((review) => (review.key === current ? `[${review.label}]` : review.unordered === true ? `(${review.label})` : review.label)).join(" → ")}   (parens = no reading order written yet, read in path order)`,
  );
  console.log(`wrote ${outPath}  (${Math.round(Buffer.byteLength(html) / 1_024)} KiB)`);
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
