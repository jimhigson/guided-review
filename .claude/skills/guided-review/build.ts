#!/usr/bin/env node
/* Build the guided-review page from an authored groups json.
 *
 * The only part of a guided review that needs judgement is the grouping and the
 * per-file notes; everything else - collecting diffs, capturing image versions,
 * stripping headers, counting lines, computing github anchors, inlining the
 * ui - is mechanical and happens here (via reviewAssembly.ts, which
 * buildStack.ts shares to put a whole PR stack in one page).
 *
 *   node build.ts --groups review.json --out review.html --mode worktree
 *   node build.ts --groups review.json --out review.html --mode commit --ref <sha> \
 *                 --github https://github.com/owner/repo/commit/<sha>
 *   node build.ts --groups review.json --out review.html --mode pr \
 *                 --base origin/main --head origin/my-branch \
 *                 --github https://github.com/owner/repo/pull/12/files
 *   node build.ts --groups review.json --out review.html --mode conflict
 *                 (a paused merge/rebase/cherry-pick/revert; --ref <merge> for a finished merge)
 *
 * The groups json is `{"meta": {...}, "groups": [{title, blurb, items: [{path,
 * status, note}]}]}`. meta takes title, headerTitle, eyebrow, lede, facts (a
 * list of html strings, appended after the file and line counts) and footer;
 * lede and footer may contain html.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildPage } from "./buildPage.ts";
import { resolveConflict } from "./conflict.ts";
import { staleAbove } from "./stackEdit.ts";
import {
  type AuthoredGroups,
  baseRefOf,
  branchKey,
  collectReview,
  finishCss,
  git,
  jsonBlock,
  page,
  readResolvedStack,
  reviewBlockId,
  type ReviewOptions,
  type StackEntry,
  editIndexOf,
  fetchStackRefs,
  isUnpushed,
  pathOrderOf,
  pushFieldsOf,
  headBranchOf,
  sizeOf,
  stackHeadRef,
  stackTrunkRef,
  shortRef,
  githubRepoUrl,
} from "./reviewAssembly.ts";
import { type ChangeSize, type RebuildRecipe, type ReviewShell, type ShellReview } from "./src/ReviewPayload.ts";

type Options = ReviewOptions & {
  groups: string;
  /** where the groups json is kept, when --groups is a copy of it */
  groupsFile?: string;
  out: string;
  repo?: string;
  stack?: string;
};

const usage = (): never => {
  console.log(
    [
      "build.ts --groups <authored.json> --out <review.html> --mode worktree|commit|pr|conflict",
      "  --ref <sha>                commit mode: what to show; conflict mode: a finished merge commit",
      "  --base <ref> --head <ref>  pr mode: what to diff",
      "  --pr <number>              per-file links point at its Files changed tab",
      "  --stack <json>             resolveStack.ts output; the bar shows the stack when 2+ PRs",
      "  --github <url>|none        base url for those links (derived from origin otherwise)",
      "  --repo <dir>               repo root (default: git toplevel)",
      "  --id <name>                names the directory a served review keeps ticks and notes in",
      "  --max-side-lines <n>       longer files aren't embedded, their row says so (default 2000)",
      "  --max-images <n>           image files embedded with their versions (default 100)",
      "  --left-out <json>          a rebuild's: the first build's left-out files (serve.ts passes it)",
      "  --groups-file <json>       a rebuild's: where the groups json --groups copies is kept",
    ].join("\n"),
  );
  process.exit(1);
};

const parseOptions = (): Options => {
  const { values } = parseArgs({
    options: {
      groups: { type: "string" },
      out: { type: "string" },
      mode: { type: "string" },
      ref: { type: "string" },
      base: { type: "string" },
      head: { type: "string" },
      pr: { type: "string" },
      github: { type: "string" },
      repo: { type: "string" },
      id: { type: "string" },
      stack: { type: "string" },
      "max-side-lines": { type: "string", default: "2000" },
      "max-images": { type: "string", default: "100" },
      "left-out": { type: "string" },
      "groups-file": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help === true) {
    usage();
  }
  const { groups, out, mode } = values;
  if (groups === undefined || out === undefined || mode === undefined) {
    throw new Error("--groups, --out and --mode are all required");
  }
  if (mode !== "worktree" && mode !== "commit" && mode !== "pr" && mode !== "conflict") {
    throw new Error(`--mode must be worktree, commit, pr or conflict, not ${mode}`);
  }
  if (mode === "commit" && values.ref === undefined) {
    throw new Error("commit mode needs --ref");
  }
  if (mode === "pr" && (values.base === undefined || values.head === undefined)) {
    throw new Error("pr mode needs --base and --head");
  }

  return {
    groups,
    ...(values["groups-file"] === undefined ? {} : { groupsFile: values["groups-file"] }),
    out,
    mode,
    ref: values.ref,
    base: values.base,
    head: values.head,
    pr: values.pr,
    github: values.github,
    repo: values.repo,
    id: values.id,
    stack: values.stack,
    maxSideLines: Number(values["max-side-lines"]),
    maxImages: Number(values["max-images"]),
    ...(values["left-out"] === undefined ?
      {}
    : { leftOut: JSON.parse(readFileSync(values["left-out"], "utf8")) as string[] }),
  };
};

/**
 * build.ts's own arguments to run it again for this review - a PR or a
 * working tree. One review that isn't read commit by commit follows its
 * branch, rebuilt whenever it moves; a stack layer or a commit-by-commit
 * reading is rebuilt only when the page itself moves its branches
 */
const recipeFor = (
  repo: string,
  options: Options,
  id: string,
  authored: AuthoredGroups,
  leftOut: string[],
): RebuildRecipe | undefined => {
  if (options.mode !== "pr" && options.mode !== "worktree") {
    return undefined;
  }
  const flag = (name: string, value: string | undefined): string[] =>
    value === undefined ? [] : [`--${name}`, value];
  return {
    args: [
      ...flag("mode", options.mode),
      ...flag("base", options.base),
      ...flag("head", options.head === undefined ? undefined : headBranchOf(repo, options.head)),
      ...flag("pr", options.pr),
      ...flag("github", options.github),
      ...flag("id", id),
      ...flag("repo", resolve(repo)),
      ...flag("max-side-lines", String(options.maxSideLines)),
      ...flag("max-images", String(options.maxImages)),
      ...flag("stack", options.stack === undefined ? undefined : resolve(options.stack)),
    ],
    authored,
    groupsFile: resolve(options.groupsFile ?? options.groups),
    leftOut,
    follow: options.stack === undefined && (authored.commits ?? []).length === 0,
  };
};

/** a shell entry's size, where git could say it */
const sized = (size: ChangeSize | undefined): { size?: ChangeSize } => (size === undefined ? {} : { size });

/**
 * every review the page should know about: this one, and - when a stack file
 * names 2+ PRs - its siblings. A sibling is carried too, in path order with
 * no notes, so it reads in the page rather than on the forge; its blocks come
 * back beside the shell. It is as the build found it: this page follows its
 * own PR, and the stack page (buildStack.ts) is what follows them all
 */
const shellFor = (
  repo: string,
  options: Options,
  collectedId: string,
  title: string,
  baseSha: string,
): ReviewShell & { siblingBlocks?: string[] } => {
  const head =
    options.mode === "pr" && options.head !== undefined ?
      shortRef(headBranchOf(repo, options.head))
    : undefined;
  const baseRef = baseRefOf(options);
  const headSha =
    options.mode === "pr" ? git(repo, "rev-parse", options.head ?? "HEAD").trim()
    : options.mode === "worktree" ? git(repo, "rev-parse", "HEAD").trim()
    : undefined;
  const key = options.pr ?? (head === undefined ? "0" : branchKey(head));
  const own: ShellReview = {
    key,
    label: options.pr === undefined ? (head ?? "review") : `#${options.pr}`,
    title,
    url: "",
    block: reviewBlockId(key),
    reviewId: collectedId,
    baseSha,
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(headSha === undefined ? {} : { headSha }),
    ...(head === undefined ? {} : { head }),
    ...(options.mode === "pr" && headSha !== undefined ? sized(sizeOf(repo, baseSha, headSha)) : {}),
    ...(options.mode === "pr" && head !== undefined && isUnpushed(repo, head) !== undefined ? { local: true } : {}),
    ...(options.mode === "pr" ? pushFieldsOf(repo, head) : {}),
  };

  // a PR's own commits, for its rows to say which of them edit each file
  const ownEdits = (): ReviewShell =>
    headSha === undefined ?
      { reviews: [own], current: key }
    : { reviews: [own], current: key, edits: editIndexOf(repo, [{ key, base: baseSha, head: headSha }]) };

  if (options.stack === undefined) {
    return ownEdits();
  }
  const stack = readResolvedStack(options.stack);
  if (stack.entries.length < 2) {
    return ownEdits();
  }
  // which layer this build *is*: its number where it has one, else its branch
  const mine = stack.entries.find((entry) =>
    options.pr === undefined ? entry.head === head : entry.number === Number(options.pr),
  );
  // every layer's commits, so a row says where else in the stack its file is
  // edited - this layer's as the review reads it, the others' as fetched. A
  // sibling that can't be had is only a warning: it costs the index that
  // layer, not the build
  // this layer too: the one above is measured from its head. Every layer is
  // read from its branch here where it has one - the stack as the reader has
  // it - and only from the forge where it doesn't
  fetchStackRefs(repo, stack.entries, false);
  const [bottom] = stack.entries;
  const trunk = bottom === undefined ? "" : stackTrunkRef(repo, bottom.base, stackHeadRef(repo, bottom));
  const layers = stack.entries.map((entry, index) => {
    const below = stack.entries[index - 1];
    return entry.key === mine?.key && headSha !== undefined ?
        { key: entry.key, base: baseSha, head: headSha }
      : {
          key: entry.key,
          base: below === undefined ? trunk : stackHeadRef(repo, below),
          head: stackHeadRef(repo, entry),
        };
  });
  const edits = editIndexOf(repo, layers);
  // the PRs not on top of the PR below as it is now (see stackEdit.ts)
  const notRebased = new Set(staleAbove(repo, stack.entries.map((entry) => (entry.fork === true ? "" : entry.head))));
  const siblingBlocks: string[] = [];
  /** a sibling's review, in path order - or nothing, where its head can't be
      had here at all (a fetch that failed), and only the forge has it */
  const carrySibling = (entry: StackEntry, layer: { base: string; head: string }): Partial<ShellReview> => {
    try {
      const collected = collectReview(
        repo,
        {
          mode: "pr",
          base: layer.base,
          head: layer.head,
          ...(entry.number === undefined ? {} : { pr: String(entry.number) }),
          leftOut: [],
          maxSideLines: options.maxSideLines,
          maxImages: options.maxImages,
        },
        pathOrderOf(repo, entry.head, layer.base, layer.head),
        `img-${entry.key}`,
      );
      siblingBlocks.push(jsonBlock(reviewBlockId(entry.key), collected.payload), ...collected.imageBlocks);
      return { block: reviewBlockId(entry.key), reviewId: collected.payload.id, baseSha: collected.baseSha, unordered: true };
    } catch (error) {
      console.error(`warning: ${entry.label} can't be read here (${(error as Error).message.split("\n")[0]}) - it links to the forge`);
      return {};
    }
  };
  return {
    current: mine?.key ?? key,
    edits,
    reviews: stack.entries.map((entry, index) => {
      const layer = layers[index];
      const local = layer !== undefined && (entry.key === mine?.key ? own.local === true : layer.head === entry.head);
      const unpushed = {
        ...(local ? { local: true, ...pushFieldsOf(repo, entry.head) } : {}),
        ...(notRebased.has(entry.head) ? { notRebased: true } : {}),
      };
      return entry.key === mine?.key ?
          { ...own, key: entry.key, label: entry.label, title: entry.title, url: entry.url, head: entry.head, block: reviewBlockId(entry.key), ...unpushed }
        : {
            key: entry.key,
            label: entry.label,
            title: entry.title,
            url: entry.url,
            head: entry.head,
            ...sized(layer === undefined ? undefined : sizeOf(repo, layer.base, layer.head)),
            ...unpushed,
            ...(layer === undefined ? {} : carrySibling(entry, layer)),
          };
    }),
    siblingBlocks,
  };
};

const main = async (): Promise<void> => {
  const options = parseOptions();
  const repo = options.repo ?? git(process.cwd(), "rev-parse", "--show-toplevel").trim();
  if (options.mode === "conflict") {
    options.conflict = resolveConflict(repo, options.ref);
  }

  // a commit no ref contains is a copy made to be reviewed - a "working tree
  // snapshot" - and a review of it can never be the reader's code: frozen,
  // read-only, never rebuilt. Refuse it rather than serve something that
  // looks broken the moment the reader edits
  if (options.mode === "pr" && options.head !== undefined && /^[0-9a-f]{7,40}$/.test(options.head)) {
    const holders = git(repo, "for-each-ref", "--contains", options.head, "--format=%(refname)").trim();
    if (holders === "") {
      throw new Error(
        `--head ${options.head} is on no branch or ref - a commit made just to review (a working tree ` +
          "snapshot) can't follow the checkout, be edited, or rebuild. Never commit to review: pass the " +
          "branch name as --head (or HEAD) and serve from the checkout - uncommitted work shows live",
      );
    }
  }

  const authored = JSON.parse(readFileSync(options.groups, "utf8")) as AuthoredGroups;
  const collected = collectReview(
    repo,
    options,
    authored,
    `img-${options.pr ?? "0"}`,
  );
  const { imageBlocks, forge, empty, imageBytes, imagesOmitted, baseSha } = collected;
  // what a served page follows its reading order from
  const payload = { ...collected.payload, groupsFile: resolve(options.groupsFile ?? options.groups) };

  const { siblingBlocks = [], ...built } = shellFor(repo, options, payload.id, payload.meta.title, baseSha);
  // where "View on GitHub" goes, for a PR and for each of its commits
  const onGithub = options.github === "none" ? undefined : githubRepoUrl(repo);
  const shell: ReviewShell = onGithub === undefined ? built : { ...built, forge: onGithub };
  const currentReview = shell.reviews.find((review) => review.key === shell.current);
  const { script, css } = await buildPage();
  const recipe = recipeFor(repo, options, payload.id, authored, payload.leftOut ?? []);
  const html = page(
    shell,
    [
      jsonBlock(currentReview?.block ?? reviewBlockId(shell.current), payload),
      ...imageBlocks,
      ...siblingBlocks,
      ...(recipe === undefined ? [] : [jsonBlock("recipe", recipe)]),
    ],
    script,
    finishCss(css),
  );

  // whole or not at all: a served page is read while it is being rebuilt
  const partial = `${options.out}.${process.pid}.partial`;
  writeFileSync(partial, html, "utf8");
  renameSync(partial, options.out);

  const totals = Object.values(payload.stats).reduce(
    ([added, removed], [fileAdded, fileRemoved]) => [added + fileAdded, removed + fileRemoved],
    [0, 0],
  );
  console.log(`${Object.keys(payload.stats).length} files  +${totals[0]} −${totals[1]}`);
  if (imageBlocks.length > 0 || imagesOmitted > 0) {
    console.log(
      `images  ${imageBlocks.length} embedded (${Math.round(imageBytes / 1_024)} KiB)` +
        (imagesOmitted > 0 ? `, ${imagesOmitted} left out by --max-images` : ""),
    );
  }
  console.log(`wrote ${options.out}  (${Math.round(Buffer.byteLength(html) / 1_024)} KiB)`);
  console.log(`links   ${forge ?? "none (nothing to link to)"}`);
  if (payload.conflict !== undefined) {
    const kinds = Object.values(payload.conflict.files);
    console.log(
      `conflict ${payload.conflict.operation}: ${payload.conflict.current.label} ← ${payload.conflict.incoming.label}` +
        `  (${kinds.filter((kind) => kind === "conflicted").length} conflicted, ${kinds.filter((kind) => kind === "edited").length} edited beyond git's merge)`,
    );
  }
  if (shell.reviews.length > 1) {
    console.log(
      `stack   ${shell.reviews.map((review) => (review.key === shell.current ? `[${review.label}]` : review.label)).join(" → ")}`,
    );
  }
  console.log(`id      ${payload.id}  (ticks and notes live in a directory of this name)`);
  if (empty.length > 0) {
    console.error(`warning: no diff found for ${empty.length} file(s):`);
    for (const path of empty) {
      console.error(`  ${path}`);
    }
  }
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
