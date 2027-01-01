// End-to-end checks of a served guided review, in headless Chromium, against
// throwaway repos: each scenario makes its own repo, builds a review of it,
// serves it on a spare port, drives the page the way a reader would - and
// edits, stages, commits and rebases under it - then stops its server.
//
//   pnpm test:e2e            # every scenario
//   pnpm test:e2e G H        # just these
//
// Needs Chromium for Playwright, once: pnpm exec playwright install chromium
//
// Scenario E reviews a real, large branch (a clone of it, never the original):
//   GR_E2E_BIG_REPO=<a checkout>  [GR_E2E_BIG_BRANCH=<branch>]  [GR_E2E_BIG_BASE=origin/main]
// and is skipped without one.
import { execFileSync, execSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

const SKILL = process.env.GR_SKILL ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIG = process.env.GR_E2E_BIG_REPO;
// everything a run makes - repos, pages, review stores - lives here, outside the skill
const ROOT = mkdtempSync(join(tmpdir(), "guided-review-e2e-"));
const only = process.argv.slice(2);

const results = [];
const check = (scenario, name, ok, detail = "") => {
  results.push({ scenario, name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${scenario}] ${name}${detail === "" ? "" : `  — ${detail}`}`);
};

const sh = (cmd, cwd, env = {}) =>
  execSync(cmd, { cwd, stdio: "pipe", env: { ...process.env, GIT_EDITOR: "true", ...env } }).toString();

const fresh = (name) => {
  const dir = join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
};

const gitInit = (dir) => sh("git init -q -b main && git config user.email t@t && git config user.name t", dir);

const write = (dir, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

/** an edit to a file, made the way a one-line sed substitution would make it -
    literally, the first match on each line - or every match, for a rename */
const swap = (repo, file, from, to, every = false) => {
  const path = join(repo, file);
  const text = readFileSync(path, "utf8");
  writeFileSync(
    path,
    every ? text.split(from).join(to) : text.split("\n").map((line) => line.replace(from, to)).join("\n"),
  );
};

const build = (repo, name, groups, args) => {
  const groupsFile = join(ROOT, `${name}.json`);
  writeFileSync(groupsFile, JSON.stringify(groups));
  const html = join(ROOT, `${name}.html`);
  const started = Date.now();
  const out = sh(`node ${SKILL}/build.ts --groups ${groupsFile} --out ${html} --repo . --github none ${args}`, repo);
  return { html, out, ms: Date.now() - started };
};

const servers = [];
const serve = async (repo, html, { env = {}, args = [] } = {}) => {
  const proc = spawn(process.execPath, [`${SKILL}/serve.ts`, "--html", html, "--repo", ".", "--port", "0", ...args], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let log = "";
  proc.stdout.on("data", (chunk) => (log += chunk));
  proc.stderr.on("data", (chunk) => (log += chunk));
  for (let i = 0; i < 100 && !/127\.0\.0\.1:\d+/.test(log); i++) {
    await new Promise((done) => setTimeout(done, 100));
  }
  const port = /127\.0\.0\.1:(\d+)/.exec(log)?.[1];
  servers.push(proc);
  return { port, log: () => log, stop: () => proc.kill() };
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** waits for fn() (in node) to be truthy */
const until = async (fn, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(250);
  }
  return undefined;
};

let browser;
/** a page as a reader has it - one chapter at a time, reading by chapter.
    Every other page the scenarios open shows all the chapters at once, as
    they read across them (see where the browser starts) */
let readerPage;
const open = async (port, scheme = "dark") => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: scheme });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !/favicon|404/.test(message.text())) errors.push(message.text());
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  // attached, not visible: a review read to the end loads with its chapters folded
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(800);
  return { page, errors };
};

/** the server's state for these reviews, as a page's socket is sent it -
    once `ready` says it is what is waited for, or as it is after `ms` */
const liveState = async (port, reviews, ready = () => true, ms = 10_000) => {
  const { applyDiff } = await import(`${SKILL}/src/stateDiff.ts`);
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live?reviews=${encodeURIComponent(reviews.join(","))}`);
    let state;
    const done = () => {
      clearTimeout(timer);
      socket.close();
      resolve(state);
    };
    const timer = setTimeout(done, ms);
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "state") state = message.state;
      else if (message.type === "diff") state = applyDiff(state ?? { page: {}, reviews: {} }, message.ops);
      if (state !== undefined && ready(state)) done();
    };
  });
};

// a page can be reloading when asked - reloading is how it takes some changes in
const toasts = (page) => page.locator(".toast").allInnerTexts().catch(() => []);
/** the page has taken in the build of the commit the repo is at now - which
    it does without a word, so this is what there is to wait on */
const takenIn = (page, repo, ms = 30_000) => {
  const head = sh("git rev-parse HEAD", repo).trim();
  return until(async () => ((await page.evaluate(() => document.documentElement.dataset.head).catch(() => "")) === head ? true : undefined), ms);
};
/** no toast says the page was rebuilt, or that a branch moved */
const saidNothingOfRebuilds = async (page) => !(await toasts(page)).some((text) => /rebuil|moved/i.test(text));

/** the commits holding a PR's review edits - at one of its commits, or at
    any (space-separated) - or "" where there are none */
const keptEdits = (repo, branch, anchor) =>
  sh(`git for-each-ref --format='%(refname) %(objectname)' refs/guided-review/edits/${branch}/ refs/guided-review/hold/${branch}`, repo)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.trim().split(" "))
    .filter(([ref]) => anchor === undefined || ref.endsWith(`/${anchor}`))
    .map(([, sha]) => sha)
    .join(" ");

const rowInfo = (page, path) =>
  page.evaluate((path) => {
    const row = document.querySelector(`.row[data-path="${path}"]`);
    if (row === null) return null;
    return {
      ticked: row.querySelector("input.tick").checked,
      chips: [...row.querySelectorAll(".row-head .chip")].map((chip) => chip.textContent.trim()),
      stat: row.querySelector(".row-stat")?.textContent.replace(/\s+/g, " ").trim(),
      movedLabels: [...row.querySelectorAll(".moved-label")].map((label) => label.textContent.replace(/\s+/g, " ").trim()),
      hint: row.querySelector(".editor-bar .hint")?.textContent,
      status: row.querySelector(".editor-bar span:nth-child(2)")?.textContent,
      renamedFrom: row.querySelector(".renamed-from")?.textContent.replace(/\s+/g, " ").trim(),
      editorHref: row.querySelector("a.open-in-editor")?.getAttribute("href"),
    };
  }, path);

/** the comment threads a place's bubbles say it holds, as hovering them lists
    them: one "state|file:line - first line" each. A set - a file in two
    chapters is one thread - and `cut` where a list stopped at "…and N more" */
const threadsShown = (locator) =>
  locator.evaluateAll((places) => {
    const keys = new Set();
    let cut = false;
    for (const place of places) {
      for (const bubble of place.querySelectorAll(".note-bubble")) {
        const state = [...bubble.classList].find((name) => name.startsWith("is-"));
        for (const line of bubble.title.split("\n").slice(1)) {
          if (line.startsWith("…and ")) cut = true;
          else keys.add(`${state}|${line}`);
        }
      }
    }
    return { keys: [...keys].sort(), cut };
  });

/** where a parent's bubbles aren't its children's together - a thread on the
    parent no child shows, or one a child shows the parent doesn't count. The
    PR's pill is its chapters' and the comments no chapter can hold; a chapter,
    in the contents and in the reading order, is its files'; a folder of the
    fs tree is the files under it. Empty where it all adds up. Leaves the
    contents in chapters, every chapter open */
const compositeBreaks = async (page) => {
  const breaks = [];
  const union = (...sets) => ({ keys: [...new Set(sets.flatMap((set) => set.keys))].sort(), cut: sets.some((set) => set.cut) });
  const same = (what, parent, children) => {
    if (parent.cut || children.cut) {
      breaks.push(`${what}: a tooltip cut its list short`);
      return;
    }
    const mine = new Set(parent.keys);
    const theirs = new Set(children.keys);
    const onlyParent = parent.keys.filter((key) => !theirs.has(key));
    const onlyChildren = children.keys.filter((key) => !mine.has(key));
    if (onlyParent.length + onlyChildren.length > 0) {
      breaks.push(`${what}: only on the parent ${JSON.stringify(onlyParent)}, only on its children ${JSON.stringify(onlyChildren)}`);
    }
  };
  const pathOf = (key) => key.slice(key.indexOf("|") + 1).split(" - ")[0].replace(/:\d+$/, "");
  /** clicks what matches until none does - each click can redraw the rest */
  const clickAll = async (locator) => {
    for (let left = 100; left > 0 && (await locator.count()) > 0; left--) {
      await locator.first().click();
      await sleep(80);
    }
  };

  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await sleep(300);
  const tree = page.locator('.sidebar .tree[role="tree"]');
  // every chapter folded: each heading carries its files'
  await clickAll(tree.locator('.tree-group-head .caret[aria-expanded="true"]'));
  const chapters = [];
  for (const head of await tree.locator(".tree-group-head").all()) {
    chapters.push({ name: (await head.locator(".tree-group-title").innerText()).trim(), ...(await threadsShown(head)) });
  }
  const strayLink = await threadsShown(page.locator(".stray-comments-link"));
  const pill = page.locator(".stack-pr.is-current");
  if ((await pill.count()) > 0) {
    same("the PR's pill and its chapters", await threadsShown(pill), union(...chapters, strayLink));
  }
  same("the stray comments' heading and the contents' link to them", await threadsShown(page.locator(".stray-comments > .group-head")), strayLink);
  same("the contents' root and its chapters, with the stray comments", await threadsShown(page.locator(".sidebar-head .sidebar-comments")), union(...chapters, strayLink));
  const strayFiles = await page.locator(".stray-comments .stray-file").evaluateAll((nodes) => nodes.map((node) => node.dataset.path));
  const homeless = strayLink.keys.filter((key) => !strayFiles.includes(pathOf(key)));
  if (homeless.length > 0) breaks.push(`the stray comments count threads whose file isn't among them: ${JSON.stringify(homeless)}`);

  // every chapter open: its files are what its heading carried
  await clickAll(tree.locator('.tree-group-head .caret[aria-expanded="false"]'));
  const groups = await tree.locator(".tree-group").all();
  if (groups.length !== chapters.length) breaks.push(`${chapters.length} chapter headings, but ${groups.length} chapters`);
  for (const [index, group] of groups.entries()) {
    if (chapters[index] !== undefined) same(`chapter "${chapters[index].name}" and its files in the contents`, chapters[index], await threadsShown(group.locator(".tree-file")));
  }
  // the reading order's chapters are the same chapters, and their rows the same files
  const sections = await page.locator("main > section.group:not(.stray-comments)").all();
  for (const [index, section] of sections.entries()) {
    if (chapters[index] !== undefined) same(`chapter "${chapters[index].name}" and its rows in the reading order`, chapters[index], await threadsShown(section.locator(".row-head")));
  }

  // the fs tree: each folder, folded deepest first, carries the files under it
  await page.selectOption('select[aria-label="Contents view"]', "tree");
  await page.waitForSelector(".fs-tree [role=treeitem]").catch(() => undefined);
  const fsTree = page.locator(".sidebar .fs-tree");
  await clickAll(fsTree.locator('.fs-dir-head[aria-expanded="false"]'));
  const byFile = {};
  for (const file of await fsTree.locator(".tree-file").all()) {
    byFile[await file.getAttribute("aria-label")] = await threadsShown(file);
  }
  const folders = (await fsTree.locator(".fs-dir-head[role=treeitem]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label"))))
    .sort((left, right) => right.split("/").length - left.split("/").length);
  for (const folder of folders) {
    const head = fsTree.locator(`.fs-dir-head[role=treeitem][aria-label="${folder}"]`);
    await head.click();
    await sleep(80);
    const under = Object.entries(byFile).filter(([path]) => path.startsWith(`${folder}/`)).map(([, set]) => set);
    same(`folder ${folder} and the files under it`, await threadsShown(head), union(...under));
  }
  await clickAll(fsTree.locator('.fs-dir-head[aria-expanded="false"]'));
  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await sleep(300);
  return breaks;
};

/** what a row's tick box shows: ticked, half (ticked, and changed since) or
    unticked - a half box is unchecked underneath, so a click reads it again */
const tickBoxOf = (page, path) =>
  page
    .locator(`.row[data-path="${path}"] .row-head input.tick`)
    .first()
    .evaluate((node) => (node.checked ? "ticked" : node.indeterminate ? "half" : "unticked"));

/** a monaco model's content - its uri carries the row's key, encoded */
const model = (page, which, key) =>
  page.evaluate(
    ([which, key]) =>
      window.monaco?.editor
        .getModels()
        .find((m) => decodeURIComponent(m.uri.toString()) === `inmemory://review/${which}/${key}`)
        ?.getValue(),
    [which, key],
  );

const editorFor = (key) => (wanted) =>
  window.monaco.editor
    .getEditors()
    .find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${wanted}`);

const openDiff = async (page, path) => {
  const toggle = page.locator(`.row[data-path="${path}"] .diff-toggle`);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await until(() => model(page, "modified", path));
};

const untickAll = async (page) => {
  for (const box of await page.locator(".row input.tick:checked").all()) await box.uncheck();
  await sleep(300);
};

const rowsOf = (page) => page.locator(".row").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-path")));

/** a review's notes, written on disk as an agent writes them (reply.ts) -
    the page is sent them over its socket */
const putNotes = (id, notes) => writeFileSync(join(ROOT, id, "notes.json"), JSON.stringify(notes, null, 2));

/** a review's ticks file, as it is on disk: keys, either shape */
const ticksOnDisk = (id) => {
  try {
    return JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")).map((entry) => (typeof entry === "string" ? entry : entry.key));
  } catch {
    return [];
  }
};

/** whether a file's tick is in a review's ticks file: kept for the file
    whole, or - a PR's - as its commits' or the disk's changes to it */
const tickedOnDisk = (id, path) => ticksOnDisk(id).some((key) => key === path || key.endsWith(`:${path}`));

const shellOf = (html) =>
  JSON.parse(readFileSync(html, "utf8").match(/id="shell">([\s\S]*?)<\/script>/)[1]).reviews;

/* ---- A: an editable PR review through commits and a rebase --------------- */
const scenarioA = async () => {
  const S = "A";
  const repo = fresh("repo-a");
  gitInit(repo);
  const longFile = Array.from({ length: 60 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
  write(repo, {
    "a.ts": "const one = 1;\nconst two = 2;\nconst three = 3;\n",
    "b.ts": longFile,
    "x.ts":
      "export const keep = 1;\n\nexport const distance = (ax: number, ay: number, bx: number, by: number): number => {\n  const dx = ax - bx;\n  const dy = ay - by;\n  return Math.sqrt(dx * dx + dy * dy);\n};\n",
    "old/name.ts": "export const renamed = 'same';\nexport const other = 'thing';\nexport const third = 'more';\n",
  });
  sh("git add . && git commit -qm base", repo);
  sh("git checkout -qb feature", repo);
  write(repo, {
    "y.ts":
      "export const distance = (ax: number, ay: number, bx: number, by: number): number => {\n  const dx = ax - bx;\n  const dy = ay - by;\n  return Math.sqrt(dx * dx + dy * dy);\n};\n",
    "x.ts": "export const keep = 1;\n",
  });
  swap(repo, "a.ts", "three = 3", "three = 33");
  swap(repo, "b.ts", "line30 = 30", "line30 = 3030");
  sh("mkdir -p new && git mv old/name.ts new/name.ts", repo);
  swap(repo, "new/name.ts", "'more'", "'more!'");
  sh("git add . && git commit -qm 'feature work'", repo);

  const { html } = build(
    repo,
    "a",
    {
      meta: { title: "scenario A" },
      groups: [
        { title: "Moved", items: [{ path: "x.ts", status: "M" }, { path: "y.ts", status: "A" }] },
        { title: "Edited", items: [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "M" }, { path: "new/name.ts", status: "R" }] },
      ],
    },
    "--mode pr --base main --head HEAD",
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await untickAll(page);

  // earlier features, on a fresh page
  const renamed = await rowInfo(page, "new/name.ts");
  check(S, "renamed row says where from", renamed?.renamedFrom?.includes("old/name.ts"), renamed?.renamedFrom);
  check(S, "renamed row counts only the edit", renamed?.stat?.startsWith("+1 −1"), renamed?.stat);
  for (const path of ["y.ts", "x.ts", "a.ts", "b.ts"]) await openDiff(page, path);
  const refsLine = await page.locator('.row[data-path="y.ts"] .diff-refs').innerText().catch(() => "");
  const headShort = sh("git rev-parse --short=7 HEAD", repo).trim();
  check(S, "the diff says what it is between", /^diff main \(\w{7}\) → feature \(\w{7}\) \+ working tree$/.test(refsLine.trim()) && refsLine.includes(headShort), refsLine);
  const y = await rowInfo(page, "y.ts");
  check(S, "moved box on the extracted function", y?.movedLabels?.[0]?.includes("moved here from x.ts:3"), y?.movedLabels?.[0]);
  check(S, "editable PR review says so", y?.hint?.startsWith("editable"), y?.hint);

  await page.locator('.row[data-path="y.ts"] button.moved-link').click();
  await sleep(800);
  const activeTree = await page.locator(".tree-file.is-active .tree-base").innerText().catch(() => "");
  check(S, "moved-from link goes to the other file", activeTree === "x.ts", activeTree);

  const before = (await rowInfo(page, "a.ts"))?.editorHref ?? "";
  await page.locator(".editor-picker select").selectOption("cursor");
  await sleep(300);
  const after = (await rowInfo(page, "a.ts"))?.editorHref ?? "";
  check(S, "IDE picker changes the file links", before.startsWith("vscode://") && after.startsWith("cursor://"), `${before.slice(0, 20)} → ${after.slice(0, 20)}`);
  await page.locator(".editor-picker select").selectOption("vscode");

  sh("printf 'export const added = true;\\n' >> b.ts", repo);
  const synced = await until(async () => (await model(page, "modified", "b.ts"))?.includes("added = true"));
  check(S, "an uncommitted edit on disk shows in the diff", synced === true);
  await page.locator('.row[data-path="b.ts"] input.tick').check();
  await sleep(500);

  // an unsaved edit: saves are held back so it stays unsaved
  await page.route("**/save?**", () => {});
  await page.evaluate(() => {
    const editor = window.monaco.editor
      .getEditors()
      .find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts");
    editor.executeEdits("test", [{ range: new window.monaco.Range(1, 1, 1, 1), text: "// unsaved thought\n" }]);
  });
  await sleep(1200);
  const unsavedBefore = await rowInfo(page, "a.ts");
  check(S, "an edit held back from saving shows as unsaved", /unsaved|saving/.test(unsavedBefore?.status ?? ""), unsavedBefore?.status);

  await page.locator('.row[data-path="b.ts"]').scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 120));
  await sleep(500);
  const scrollBefore = await page.evaluate(() => window.scrollY);

  // 1. a commit of an unrelated file - the head moves, the page follows it
  write(repo, { "c.ts": "export const c = 'committed after the build';\n" });
  sh("git add c.ts && git commit -qm 'add c'", repo);
  const rebuilt1 = await takenIn(page, repo);
  check(S, "a commit is taken into the open page, without a word", rebuilt1 === true && (await saidNothingOfRebuilds(page)), JSON.stringify(await toasts(page)));
  check(S, "the server reads again only the file the commit added", /moved \(commit: add c\) - reading again c\.ts/.test(server.log()), server.log().split("\n").filter((line) => line.includes("moved")).join(" / "));
  const catchAll = await until(async () => {
    const titles = await page.locator(".group-title").allInnerTexts();
    return titles.includes("CATCH ALL") ? titles : undefined;
  }, 10_000);
  check(S, "a file new to the PR waits in a chapter called CATCH ALL, with no number", catchAll !== undefined, JSON.stringify(await page.locator(".group-title").allInnerTexts()));
  const headNow = sh("git rev-parse HEAD", repo).trim();
  check(S, "nothing is built again: the html on disk is as it was built", shellOf(html)[0].headSha !== headNow && !/rebuil/i.test(server.log()));

  const b = await rowInfo(page, "b.ts");
  const bModel = await model(page, "modified", "b.ts");
  check(S, "uncommitted edit kept through the commit", bModel?.includes("added = true") === true);
  check(S, "a read file the commit didn't change stays read", b?.ticked === true && !b.chips.some((chip) => chip.startsWith("Changed since")), JSON.stringify(b?.chips));
  check(S, "counts include the uncommitted edit", b?.stat?.startsWith("+2 −1"), b?.stat);
  const aModel = await model(page, "modified", "a.ts");
  const a = await rowInfo(page, "a.ts");
  check(S, "unsaved edit kept through the commit", aModel?.startsWith("// unsaved thought") === true);
  check(S, "...and still marked unsaved", /unsaved|saving/.test(a?.status ?? ""), a?.status);
  const scrollAfter = await page.evaluate(() => window.scrollY);
  check(S, "scroll position kept through the commit", Math.abs(scrollAfter - scrollBefore) < 60, `${scrollBefore} → ${scrollAfter}`);
  const c = await until(async () => (await rowInfo(page, "c.ts")) ?? undefined, 6000);
  check(S, "the committed new file is in the live chapter", c !== undefined, JSON.stringify(await rowsOf(page)));
  await page.unroute("**/save?**");
  // the edit held back saves now: it has landed before the file is put back,
  // or it lands after, merged onto the file put back, as an edit always does
  await until(async () => (/unsaved|saving/.test((await rowInfo(page, "a.ts"))?.status ?? "") ? undefined : true), 15_000);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    sh("git checkout -q -- a.ts", repo);
    await sleep(2500);
    if (sh("git status --porcelain a.ts", repo).trim() === "" && !/unsaved|saving/.test((await rowInfo(page, "a.ts"))?.status ?? "")) {
      break;
    }
  }

  // 2. a rebase onto a moved main, with uncommitted work - a.ts read first
  await page.locator('.row[data-path="a.ts"] input.tick').check();
  await sleep(1500);
  sh("git stash -q -u -m harness && git checkout -q main", repo);
  swap(repo, "a.ts", "one = 1", "one = 111");
  sh("git commit -qam 'main moves' && git checkout -q feature && git rebase -q main && git stash pop -q", repo);
  const rebuilt2 = await until(async () => (await model(page, "original", "a.ts"))?.includes("one = 111"), 30_000);
  check(S, "a rebase is followed: the before side is the new main", rebuilt2 === true);
  const y2 = await rowInfo(page, "y.ts");
  check(S, "moved box survives the rebase", y2?.movedLabels?.[0]?.includes("moved here from x.ts:3"), y2?.movedLabels?.[0]);
  // main moved a.ts two lines from the PR's own edit to it: both sides of the
  // diff changed, but not what the PR does - so it is still read
  const a2 = await until(async () => {
    const row = await rowInfo(page, "a.ts");
    return row?.ticked === true ? row : undefined;
  });
  check(S, "a file whose before side moved, but not its change, stays read", a2?.ticked === true && !a2.chips.some((chip) => chip.startsWith("Changed since")), JSON.stringify(a2?.chips));
  await page.locator('.row[data-path="a.ts"] input.tick').uncheck();
  await sleep(1000);
  // the edit popped back onto the disk after the rebase: in the page as soon
  // as the server has read it, however busy the machine
  const b2 = await until(async () => ((await model(page, "modified", "b.ts"))?.includes("added = true") ? true : undefined), 15_000);
  check(S, "uncommitted edit kept through the rebase", b2 === true, await model(page, "modified", "b.ts"));
  // the checkout off the branch and straight back, quicker than the server
  // follows the review: the editors read the disk again, as they did
  let lostOnTrip;
  for (const [trip, gap] of [0.3, 0.6, 0.15, 0.9, 0.4, 0.2, 0.7, 1.1].entries()) {
    sh(`git stash -q -u -m trip && git checkout -q main && sleep ${gap} && git checkout -q feature && git stash pop -q`, repo);
    await sleep(2_500);
    const back = await until(async () => ((await model(page, "modified", "b.ts"))?.includes("added = true") ? true : undefined), 10_000);
    if (back !== true) {
      lostOnTrip = trip + 1;
      break;
    }
  }
  check(S, "a checkout off the branch and straight back leaves the editors showing the disk", lostOnTrip === undefined, `lost on trip ${lostOnTrip}: ${(await model(page, "modified", "b.ts"))?.slice(-60)}`);

  // notes: waiting, then answered - the speech bubble
  const id = shellOf(html)[0].reviewId;
  putNotes(id, { "y.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why move it?" }] }] });
  const waiting = await until(() => page.locator(".tree-file .note-bubble.is-from-you").count());
  check(S, "a note the reviewer spoke last on: yellow bubble", waiting === 1);
  putNotes(id, {
    "y.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why move it?" }, { from: "agent", text: "to share it" }] }],
  });
  const answered = await until(() => page.locator(".tree-file .note-bubble.is-resolved").count());
  check(S, "the agent answered: grey, resolved bubble", answered === 1);
  check(S, "the note shows in the diff", (await page.locator('.row[data-path="y.ts"] .note-zone').count()) >= 1);

  sh("git stash -q -u -m harness2 && git checkout -q main", repo);
  const other = (await open(server.port)).page;
  await other.locator('.row[data-path="a.ts"] .diff-toggle').click().catch(() => {});
  await sleep(1500);
  const hint = await other.locator(".editor-bar .hint").first().innerText().catch(() => "");
  check(S, "on another branch the editors hold their edits, rather than save to disk", hint.includes("review edits commit, after its last commit"), hint);
  await other.close();
  sh("git checkout -q feature && git stash pop -q", repo);

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- B: a rebase that stops on a conflict --------------------------------- */
const scenarioB = async () => {
  const S = "B";
  const repo = fresh("repo-b");
  gitInit(repo);
  write(repo, { "a.ts": "const one = 1;\nconst two = 2;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "one = 1", "one = 10");
  sh("git commit -qam feature", repo);
  const { html } = build(repo, "b", { meta: { title: "B" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "M" }] }] }, "--mode pr --base main --head HEAD");
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  sh("git checkout -q main", repo);
  swap(repo, "a.ts", "one = 1", "one = 99");
  sh("git commit -qam 'main conflicts' && git checkout -q feature", repo);
  try {
    sh("git rebase -q main", repo);
  } catch {
    /* stops on the conflict, as intended */
  }
  check(S, "the rebase is stopped on a conflict", existsSync(join(repo, ".git", "rebase-merge")));
  await sleep(6000);
  check(S, "no rebuild while the rebase is stopped", !/rebuilding the review/.test(server.log()));
  write(repo, { "a.ts": "const one = 1099;\nconst two = 2;\n" });
  sh("git add a.ts && git rebase --continue", repo);
  const rebuilt = await takenIn(page, repo);
  check(S, "once the rebase finishes, the page takes it in, without a word", rebuilt === true && (await saidNothingOfRebuilds(page)), JSON.stringify(await toasts(page)));
  check(S, "no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
  server.stop();
};

/* ---- C: a commit after the base branch is gone -------------------------
   nothing is built again when a branch moves, so nothing can fail to be:
   with its base branch gone the review is read from where the base was,
   and a commit on the branch still comes in */
const scenarioC = async () => {
  const S = "C";
  const repo = fresh("repo-c");
  gitInit(repo);
  write(repo, { "a.ts": "const one = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "one = 1", "one = 10");
  sh("git commit -qam feature", repo);
  const { html } = build(repo, "c", { meta: { title: "C" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id c-${Date.now()}`);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  sh("git branch -m main gone && printf 'more\\n' > b.txt && git add b.txt && git commit -qm more", repo);
  const followed = await takenIn(page, repo);
  check(S, "a commit after the base branch is gone is still taken in, without a word", followed === true && (await toasts(page)).length === 0, JSON.stringify(await toasts(page)));
  const b = await until(async () => (await rowInfo(page, "b.txt")) ?? undefined, 10_000);
  check(S, "...its new file read from where the base was", b !== undefined, JSON.stringify(await rowsOf(page)));
  check(S, "...and the file that was there still is", (await rowInfo(page, "a.ts")) !== null);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- D: a working-tree review, then a commit ----------------------------- */
const scenarioD = async () => {
  const S = "D";
  const repo = fresh("repo-d");
  gitInit(repo);
  write(repo, { "a.ts": "const one = 1;\nconst two = 2;\n" });
  sh("git add . && git commit -qm base", repo);
  swap(repo, "a.ts", "two = 2", "two = 22");
  const { html } = build(repo, "d", { meta: { title: "D" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "M" }] }] }, "--mode worktree");
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await openDiff(page, "a.ts");
  const first = await rowInfo(page, "a.ts");
  check(S, "working-tree review counts the uncommitted edit", first?.stat?.startsWith("+1 −1"), first?.stat);
  sh("git commit -qam 'commit the work'", repo);
  const rebuilt = await takenIn(page, repo);
  check(S, "a commit is taken into an open working-tree review", rebuilt === true);
  // nothing uncommitted is left, so the file drops out of the review
  const gone = await until(async () => !(await rowsOf(page)).includes("a.ts"));
  check(S, "after the commit, the file with nothing uncommitted drops out", gone === true, JSON.stringify(await rowsOf(page)));
  check(S, "no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
  server.stop();
};

/* ---- E: a real-sized review (a throwaway clone of a big branch) -------- */
const scenarioE = async () => {
  const S = "E";
  if (BIG === undefined) {
    console.log("skip  [E] set GR_E2E_BIG_REPO to a checkout with a big branch to review");
    return;
  }
  const branch = process.env.GR_E2E_BIG_BRANCH ?? sh("git rev-parse --abbrev-ref HEAD", BIG).trim();
  const base = process.env.GR_E2E_BIG_BASE ?? "origin/main";
  const repo = join(ROOT, "repo-e");
  sh(`git clone -q --branch ${branch} ${BIG} ${repo}`, ROOT);
  sh("git config user.email t@t && git config user.name t", repo);
  const listing = sh(`${SKILL}/changedFiles.sh pr ${base} HEAD`, repo)
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  const items = listing.map(([status, ...paths]) => ({ path: paths[paths.length - 1], status: status.charAt(0) }));
  const { html, ms } = build(repo, "e", { meta: { title: "E" }, groups: [{ title: "Everything", items }] }, `--mode pr --base ${base} --head HEAD`);
  check(S, "builds", true, `${items.length} files, ${Math.round(ms / 1000)}s`);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const rows = await page.locator(".row").count();
  check(S, "page loads every row", rows === items.length, `${rows} rows`);
  // a commit on the clone: time how long the page takes to follow it
  const touched = items.find((item) => item.status !== "D" && existsSync(join(repo, item.path)));
  writeFileSync(join(repo, touched.path), `${readFileSync(join(repo, touched.path), "utf8")}\n// touched by the e2e run\n`);
  sh("git commit -qam 'touch'", repo);
  const started = Date.now();
  const asked = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/vs/") && !path.startsWith("/mermaid/") && path !== "/favicon.ico") {
      asked.push(path);
    }
  });
  const rebuilt = await takenIn(page, repo, 120_000);
  const took = Date.now() - started;
  check(S, "follows a commit", rebuilt === true, `${Math.round(took / 1000)}s`);
  check(S, "...asking the server for nothing while it does: the socket brings it", asked.length === 0, JSON.stringify(asked));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- F: reviews that don't rebuild still work ---------------------------- */
const scenarioF = async () => {
  const S = "F";
  {
    const repo = fresh("repo-f1");
    gitInit(repo);
    write(repo, { "a.ts": "const one = 1;\n" });
    sh("git add . && git commit -qm base && git checkout -qb feature", repo);
    swap(repo, "a.ts", "one = 1", "one = 2");
    sh("git commit -qam first", repo);
    const first = sh("git rev-parse HEAD", repo).trim();
    swap(repo, "a.ts", "one = 2", "one = 3");
    sh("git commit -qam second", repo);
    const second = sh("git rev-parse HEAD", repo).trim();
    const { html } = build(
      repo,
      "f1",
      {
        meta: { title: "per commit" },
        commits: [
          { ref: first, groups: [{ title: "first", items: [{ path: "a.ts", status: "M" }] }] },
          { ref: second, groups: [{ title: "second", items: [{ path: "a.ts", status: "M" }] }] },
        ],
      },
      "--mode pr --base main --head HEAD",
    );
    check(S, "a per-commit review is rebuilt only when the page moves its branch", /"follow":false/.test(readFileSync(html, "utf8").match(/id="recipe">([^<]*)/)?.[1] ?? ""));
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    await page.locator(".row .diff-toggle").first().click();
    await sleep(2500);
    const hint = await page.locator(".editor-bar .hint").first().innerText().catch(() => "");
    check(S, "a commit's diff says its edits are held against it", hint.includes("review edits commit, after this commit"), hint);
    const commitRefs = await page.locator(".diff-refs").first().innerText().catch(() => "");
    check(S, "a commit's diff names its parent and itself", /^diff main \(\w{7}\) → feature~1 \(\w{7}\)$/.test(commitRefs.trim()), commitRefs);
    sh("printf 'x\\n' > z.txt && git add z.txt && git commit -qm later", repo);
    await sleep(5000);
    check(S, "a per-commit review reads nothing again when its branch moves on", /moved .* - its commits followed \(0 remade\)/.test(server.log()) && !/reading again|rebuil/i.test(server.log()), server.log().split("\n").filter((line) => line.includes("moved")).join(" / "));
    check(S, "per-commit page: no errors", errors.length === 0, errors.join(" | "));
    await page.close();
    server.stop();
  }
  {
    const repo = join(ROOT, "repo-f2");
    rmSync(repo, { recursive: true, force: true });
    sh(`${SKILL}/fixtures/conflictRepo.sh ${repo} merge`, ROOT);
    const listing = sh(`${SKILL}/changedFiles.sh conflict`, repo)
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    const { html } = build(
      repo,
      "f2",
      { meta: { title: "conflict" }, groups: [{ title: "x", items: listing.map(([status, path]) => ({ path, status: status.charAt(0) })) }] },
      "--mode conflict",
    );
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    await page.locator(".row .diff-toggle").first().click();
    await sleep(3000);
    const panes = await page.locator(".three-way-head").count();
    check(S, "conflict review opens its 3-way view", panes >= 1, `${panes} heads`);
    check(S, "conflict page: no errors", errors.length === 0, errors.join(" | "));
    await page.close();
    server.stop();
  }
  {
    const repo = join(ROOT, "repo-f3");
    rmSync(repo, { recursive: true, force: true });
    sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
    sh("git checkout -q api", repo);
    const stackJson = join(ROOT, "f3-stack.json");
    writeFileSync(stackJson, sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
    const files = sh(`${SKILL}/changedFiles.sh pr auth api`, repo)
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    const { html } = build(
      repo,
      "f3",
      { meta: { title: "stack layer" }, groups: [{ title: "x", items: files.map(([status, path]) => ({ path, status: status.charAt(0) })) }] },
      `--mode pr --base auth --head api --stack ${stackJson}`,
    );
    check(S, "a stack layer doesn't rebuild when its branch moves", /"follow":false/.test(readFileSync(html, "utf8").match(/id="recipe">([^<]*)/)?.[1] ?? ""));
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    const layers = await page.locator(".stack-bar .stack-step").count();
    check(S, "stack bar shows the layers", layers >= 3, `${layers} entries`);
    const siblings = shellOf(html).filter((review) => review.head !== "api");
    check(S, "a PR's siblings are carried too, in path order, so none is only on the forge", siblings.length === 2 && siblings.every((review) => review.block !== undefined && review.unordered === true), JSON.stringify(siblings.map(({ key, block, unordered }) => ({ key, block, unordered }))));
    check(S, "...and the stack bar links none of them away", (await page.locator(".stack-bar a.stack-pr").count()) === 0);
    await page.locator(".row .diff-toggle").first().click();
    await sleep(2500);
    const hint = await page.locator(".editor-bar .hint").first().innerText().catch(() => "");
    check(S, "the checked-out layer is editable", hint.startsWith("editable"), hint);
    check(S, "stack page: no errors", errors.length === 0, errors.join(" | "));
    await page.close();
    server.stop();
  }
};

/* ---- G: the commit bar of a served review - commits, staged, working ----- */
const scenarioG = async () => {
  const S = "G";
  const repo = fresh("repo-g");
  gitInit(repo);
  write(repo, { "a.ts": "const a = 1;\nconst aa = 2;\n", "b.ts": "const b = 1;\nconst bb = 2;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "a = 1", "a = 10");
  swap(repo, "b.ts", "b = 1", "b = 10");
  sh("git commit -qam 'the one commit'", repo);
  const commitShort = sh("git rev-parse --short=7 HEAD", repo).trim();
  const { html } = build(
    repo,
    "g",
    { meta: { title: "G" }, groups: [{ title: "Both", items: [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "M" }] }] },
    "--mode pr --base main --head HEAD",
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const steps = async () =>
    (await page.locator(".commit-bar .commit-step").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  const barShown = await until(async () => (await steps()).length >= 2);
  const first = await steps();
  check(S, "one commit, nothing local: the bar shows all and the commit", barShown !== undefined && first.length === 2 && first[1].startsWith(commitShort), JSON.stringify(first));

  swap(repo, "a.ts", "aa = 2", "aa = 20");
  sh("git add a.ts", repo);
  swap(repo, "a.ts", "a = 10", "a = 100");
  swap(repo, "b.ts", "bb = 2", "bb = 20");
  const local = await until(async () => {
    const now = await steps();
    return now.length === 4 ? now : undefined;
  });
  check(S, "staged and working appear", local !== undefined && local[2] === "staged" && local[3] === "working", JSON.stringify(local ?? (await steps())));

  const openStop = async (label) => {
    await page.locator(".commit-bar .commit-step", { hasText: label }).first().click();
    await sleep(1500);
  };
  const diffOf = async (path, commit) => {
    const toggle = page.locator(`.row[data-path="${path}"] .diff-toggle`);
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const key = commit === undefined ? path : `${commit}:${path}`;
    await until(() => model(page, "modified", key));
    return {
      before: await model(page, "original", key),
      after: await model(page, "modified", key),
      refs: (await page.locator(`.row[data-path="${path}"] .diff-refs`).innerText().catch(() => "")).trim(),
      hint: (await page.locator(`.row[data-path="${path}"] .editor-bar .hint`).innerText().catch(() => "")).trim(),
    };
  };

  await openStop("staged");
  check(S, "staged reads only the staged file", JSON.stringify(await rowsOf(page)) === '["a.ts"]', JSON.stringify(await rowsOf(page)));
  const staged = await diffOf("a.ts", "staged");
  check(S, "staged is HEAD → index", staged.before?.includes("aa = 2") && staged.after?.includes("aa = 20") && staged.after?.includes("a = 10;"), `${staged.before?.split("\n")[1]} → ${staged.after?.split("\n")[1]}`);
  check(S, "staged names its sides", /^diff feature \(\w{7}\) → index$/.test(staged.refs), staged.refs);
  check(S, "staged is read-only, and says where to edit", staged.hint.includes("this is what's staged"), staged.hint);

  await openStop("working");
  check(S, "working reads both edited files", JSON.stringify((await rowsOf(page)).sort()) === '["a.ts","b.ts"]', JSON.stringify(await rowsOf(page)));
  const working = await diffOf("a.ts", "working");
  check(S, "working is index → disk", working.before?.includes("a = 10;") && working.after?.includes("a = 100;"), `${working.before?.split("\n")[0]} → ${working.after?.split("\n")[0]}`);
  check(S, "working names its sides", /^diff index → working tree$/.test(working.refs), working.refs);
  check(S, "working is editable", working.hint.startsWith("editable"), working.hint);
  await page.evaluate(() => {
    const editor = window.monaco.editor
      .getEditors()
      .find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/working:a.ts");
    editor.executeEdits("test", [{ range: new window.monaco.Range(3, 1, 3, 1), text: "// edited under working\n" }]);
  });
  const saved = await until(() => readFileSync(join(repo, "a.ts"), "utf8").includes("edited under working"));
  check(S, "an edit under working saves to disk", saved === true);

  await openStop(commitShort);
  const commit = await diffOf("a.ts", sh("git rev-parse HEAD", repo).trim());
  check(S, "the commit is its parent → itself", commit.before?.includes("a = 1;") && commit.after?.includes("a = 10;"), `${commit.before?.split("\n")[0]} → ${commit.after?.split("\n")[0]}`);
  check(S, "the commit names its sides", /^diff main \(\w{7}\) → feature \(\w{7}\)$/.test(commit.refs), commit.refs);
  check(S, "an edit to the commit is held against it, not saved to disk", commit.hint.includes("review edits commit, after this commit"), commit.hint);

  await openStop("staged");
  sh("git add b.ts", repo);
  const arrived = await until(async () => (await rowsOf(page)).includes("b.ts"));
  check(S, "git add shows in staged as it happens", arrived === true, JSON.stringify(await rowsOf(page)));

  const url = new URL(page.url());
  check(S, "the stop being read is in the url", url.searchParams.get("commit") === "staged", url.search);
  const again = (await open(server.port)).page;
  await again.goto(url.toString());
  const back = await until(async () => (await again.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).includes("staged"));
  check(S, "a reload comes back to the stop", back === true);
  await again.close();

  sh("git add -A && git commit -qm 'second commit'", repo);
  const after = await until(async () => {
    const now = await steps();
    return now.length === 3 && !now.includes("staged") && !now.includes("working") ? now : undefined;
  }, 30_000);
  check(S, "after committing: all and two commits", after !== undefined, JSON.stringify(await steps()));
  const current = (await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).trim();
  check(S, "staged gone: the page reads all again", current === "all", current);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- H: rows follow the change - dropped files go, statuses are current -- */
const scenarioH = async () => {
  const S = "H";
  const repo = fresh("repo-h");
  gitInit(repo);
  write(repo, { "m.ts": "const m = 1;\n", "r.ts": "const r = 1;\n", "z.ts": "const z = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "m.ts", "m = 1", "m = 2");
  swap(repo, "r.ts", "r = 1", "r = 2");
  swap(repo, "z.ts", "z = 1", "z = 2");
  write(repo, { "n.ts": "export const n = 'added by the branch';\n" });
  sh("git add . && git commit -qm feature", repo);
  const { html } = build(
    repo,
    "h",
    {
      meta: { title: "H" },
      groups: [
        { title: "First", items: [{ path: "r.ts", status: "M" }, { path: "n.ts", status: "A" }] },
        { title: "Second", items: [{ path: "m.ts", status: "M" }, { path: "z.ts", status: "M" }] },
      ],
    },
    "--mode pr --base main --head HEAD",
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await untickAll(page);
  check(S, "all four rows to start", JSON.stringify(await rowsOf(page)) === '["r.ts","n.ts","m.ts","z.ts"]', JSON.stringify(await rowsOf(page)));
  await openDiff(page, "z.ts");

  sh("rm m.ts", repo);
  const deleted = await until(async () => (await rowInfo(page, "m.ts"))?.chips.includes("Deleted"));
  check(S, "a modified file since deleted shows D", deleted === true, JSON.stringify((await rowInfo(page, "m.ts"))?.chips));
  const treeLetter = await page.locator('.tree-file-link[title="m.ts"]').locator("xpath=..").locator(".chip-letter").innerText().catch(() => "");
  check(S, "...in the contents too", treeLetter === "D", treeLetter);

  sh("git show main:r.ts > r.ts", repo);
  const reverted = await until(async () => !(await rowsOf(page)).includes("r.ts"));
  check(S, "a reverted file drops out of view", reverted === true, JSON.stringify(await rowsOf(page)));
  check(S, "no marker left behind", (await page.locator(".chip-gone").count()) === 0);
  const zOpen = await page.locator('.row[data-path="z.ts"] .diff-toggle').getAttribute("aria-expanded");
  check(S, "an open diff stays open when a row above it goes", zOpen === "true", zOpen);

  sh("rm n.ts", repo);
  const addedGone = await until(async () => !(await rowsOf(page)).includes("n.ts"));
  check(S, "an added file since deleted drops out", addedGone === true, JSON.stringify(await rowsOf(page)));
  const titles = await page.locator(".group").allInnerTexts();
  check(S, "a chapter left empty goes too", !titles.some((title) => title.includes("First")), JSON.stringify(titles.map((t) => t.split("\n")[0])));

  swap(repo, "r.ts", "r = 1", "r = 3");
  const back = await until(async () => {
    const now = await rowsOf(page);
    return now.indexOf("r.ts") === 0 ? now : undefined;
  });
  check(S, "a file whose change returns comes back in its place", back !== undefined, JSON.stringify(await rowsOf(page)));
  const zStill = await page.locator('.row[data-path="z.ts"] .diff-toggle').getAttribute("aria-expanded");
  check(S, "...and the open diff below it is still open", zStill === "true", zStill);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};


/* ---- I: mechanical changes - found, marked, and pre-ticked when agreed --- */
const scenarioI = async () => {
  const S = "I";
  const repo = fresh("repo-i");
  gitInit(repo);
  write(repo, {
    "util.ts": "export const oldName = (value: number): number => value * 2;\nexport const foo = (): number => 1;\nexport const bar = (): number => 2;\n",
    "a.ts": "import { oldName } from \"./util\";\nexport const a = oldName(1) + oldName(2);\n",
    "b.ts": "import { oldName } from \"./util\";\nexport const b = (x: number): number => oldName(x);\n",
    "c.ts": "export const c = (x: number): number => x + 1;\n",
    "lib/helper.ts": "export const help = 1;\n",
    "d.ts": "import { help } from \"./lib/helper\";\nexport const d = help;\n",
    "e.ts": "import { foo } from \"./util\";\nexport const e = foo();\n",
    "f.ts": "export const f = call(alpha, beta, gamma);\nconst call = (...args: unknown[]) => args;\nconst alpha = 1, beta = 2, gamma = 3;\n",
    "g.ts": "import { foo } from \"./util\";\nexport const g = foo() + 1;\n",
  });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  for (const file of ["util.ts", "a.ts", "b.ts"]) swap(repo, file, "oldName", "newName", true);
  swap(repo, "c.ts", "x + 1", "x + 2");
  sh("mkdir -p lib2 && git mv lib/helper.ts lib2/helper.ts", repo);
  swap(repo, "d.ts", "./lib/helper", "./lib2/helper");
  swap(repo, "e.ts", "import { foo }", "import { bar }");
  swap(repo, "e.ts", "foo()", "bar()");
  write(repo, { "f.ts": "export const f = call(\n  alpha,\n  beta,\n  gamma,\n);\nconst call = (...args: unknown[]) => args;\nconst alpha = 1, beta = 2, gamma = 3;\n" });
  sh("git add -A && git commit -qm feature", repo);

  const found = JSON.parse(sh(`node ${SKILL}/mechanical.ts pr main HEAD --json`, repo));
  check(S, "a rename everywhere is mechanical", found["a.ts"]?.includes("rename oldName → newName") && found["b.ts"] !== undefined && found["util.ts"] !== undefined, JSON.stringify(found));
  check(S, "an import path change is mechanical", found["d.ts"] === "imports", found["d.ts"]);
  check(S, "reformatting is mechanical", found["f.ts"] === "reformatted", found["f.ts"]);
  check(S, "a real change isn't", found["c.ts"] === undefined, found["c.ts"]);
  check(S, "switching to another existing function isn't a rename", found["e.ts"] === undefined, found["e.ts"]);
  check(S, "an untouched-by-rename file isn't listed", found["g.ts"] === undefined);

  const items = ["util.ts", "a.ts", "b.ts", "c.ts", "lib2/helper.ts", "d.ts", "e.ts", "f.ts"].map((path) => ({
    path,
    status: path === "lib2/helper.ts" ? "R" : "M",
  }));
  const ticked = async (page) =>
    page.locator(".row").evaluateAll((nodes) =>
      nodes.filter((node) => node.querySelector("input.tick").checked).map((node) => node.getAttribute("data-path")).sort(),
    );

  // agreed: pre-ticked
  {
    // reviews new to this run: an earlier run's ticks would be kept, correctly
    const { html } = build(repo, "i-yes", { meta: { title: "I", preTickMechanical: true }, groups: [{ title: "All", items }] }, `--mode pr --base main --head HEAD --id i-agreed-${Date.now()}`);
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    const expected = Object.keys(found).sort();
    const now = await ticked(page);
    check(S, "agreed: the mechanical files start ticked", JSON.stringify(now) === JSON.stringify(expected), `${JSON.stringify(now)} vs ${JSON.stringify(expected)}`);
    const chip = await page.locator('.row[data-path="a.ts"] .chip-mechanical').getAttribute("title").catch(() => null);
    check(S, "a mechanical row says why", chip?.includes("rename oldName → newName"), chip);
    await page.locator('.row[data-path="a.ts"] input.tick').uncheck();
    await sleep(1500);
    await page.reload();
    await page.waitForSelector(".row");
    await sleep(1500);
    const afterReload = await ticked(page);
    check(S, "the reader's own untick sticks across a reload", !afterReload.includes("a.ts") && afterReload.includes("b.ts"), JSON.stringify(afterReload));
    check(S, "no page errors", errors.length === 0, errors.join(" | "));
    await page.close();
    server.stop();
  }
  // not agreed: marked, not ticked
  {
    // a review of its own: the same branch would otherwise share the first's ticks
    const { html } = build(repo, "i-no", { meta: { title: "I" }, groups: [{ title: "All", items }] }, `--mode pr --base main --head HEAD --id i-not-agreed-${Date.now()}`);
    const server = await serve(repo, html);
    const { page } = await open(server.port);
    check(S, "not agreed: nothing starts ticked", (await ticked(page)).length === 0, JSON.stringify(await ticked(page)));
    check(S, "...but the mechanical rows are still marked", (await page.locator(".chip-mechanical").count()) === Object.keys(found).length);
    await page.close();
    server.stop();
  }
};


/* ---- J: ticks on files with uncommitted edits ---------------------------- */
const scenarioJ = async () => {
  const S = "J";
  const repo = fresh("repo-j");
  gitInit(repo);
  write(repo, { "a.ts": "const a = 1;\n", "b.ts": "const b = 1;\n", "c.ts": "const c = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "a = 1", "a = 2");
  swap(repo, "b.ts", "b = 1", "b = 2");
  swap(repo, "c.ts", "c = 1", "c = 2");
  sh("git commit -qam feature", repo);
  const id = `j-${Date.now()}`;
  const { html } = build(
    repo,
    "j",
    { meta: { title: "J" }, groups: [{ title: "All", items: ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, status: "M" })) }] },
    `--mode pr --base main --head HEAD --id ${id}`,
  );
  // uncommitted work on top of the branch, before the page is ever opened
  sh("printf 'const aa = 3;\\n' >> a.ts && printf 'const bb = 3;\\n' >> b.ts", repo);
  const ticksFile = join(ROOT, id, "ticks.json");
  const server = await serve(repo, html);
  let { page, errors } = await open(server.port);
  const isTicked = (path) => page.locator(`.row[data-path="${path}"] input.tick`).isChecked();

  // 1. tick a file with uncommitted edits, reload: still ticked
  await page.locator('.row[data-path="a.ts"] input.tick').check();
  // b.ts too: before the fix a reload marked it changed, and the mark stuck
  await page.locator('.row[data-path="b.ts"] input.tick').check();
  await sleep(1500);
  const stored = JSON.parse(readFileSync(ticksFile, "utf8"));
  // a PR's reading is kept by its commits' files, and what is on the disk only
  const headSha = sh("git rev-parse HEAD", repo).trim();
  const shaOf = (key) => stored.find((entry) => entry.key === key)?.sha;
  check(S, "a tick is stored with what it was of: the commit's change, and the edit on the disk", typeof shaOf(`${headSha}:a.ts`) === "string" && typeof shaOf("working:a.ts") === "string", JSON.stringify(stored));
  await page.reload();
  await page.waitForSelector(".row");
  await sleep(5000);
  check(S, "reloading keeps the tick on a file with uncommitted edits", (await isTicked("a.ts")) && (await isTicked("b.ts")));
  check(S, "...and doesn't mark it changed", (await rowInfo(page, "a.ts"))?.chips.some((chip) => chip.startsWith("Changed since")) === false, JSON.stringify((await rowInfo(page, "a.ts"))?.chips));

  // an old ticks.json - plain keys - still works, and keeps its ticks too
  writeFileSync(ticksFile, JSON.stringify(["a.ts", "b.ts"]));
  await page.reload();
  await page.waitForSelector(".row");
  await sleep(5000);
  check(S, "an old plain ticks.json is read, and its ticks kept", (await isTicked("a.ts")) && (await isTicked("b.ts")));

  // 2. a tick written from outside, on a file with uncommitted edits, then an
  // unrelated disk change
  writeFileSync(ticksFile, JSON.stringify(["a.ts", "b.ts", "c.ts"]));
  const taken = await until(async () => (await isTicked("b.ts")) && (await isTicked("c.ts")));
  check(S, "a tick written to ticks.json from outside is taken up", taken === true);
  // another read file really changes: it stays read, marked as changed since
  // - and nothing else may be
  const changedChip = async (path) => (await rowInfo(page, path))?.chips.some((chip) => chip.startsWith("Changed since ticked"));
  sh("printf 'const cc = 3;\\n' >> c.ts", repo);
  const cMarked = await until(() => changedChip("c.ts"));
  await sleep(3000);
  check(S, "a read file that really changed is marked changed since ticked", cMarked === true);
  check(S, "...and stays ticked, its box half", (await tickBoxOf(page, "c.ts")) === "half", await tickBoxOf(page, "c.ts"));
  check(S, "...while an outside tick survives that unrelated change, unmarked", (await isTicked("b.ts")) && !(await changedChip("b.ts")));
  check(S, "...as does the page's own tick", (await isTicked("a.ts")) && !(await changedChip("a.ts")));

  // 3. editing a ticked file after the tick: it stays ticked, and its diff
  // says which hunks were read and which came since
  sh("printf 'const aaa = 4;\\n' >> a.ts", repo);
  const aMarked = await until(() => changedChip("a.ts"));
  check(S, "editing a ticked file afterwards marks it changed since ticked", aMarked === true, JSON.stringify((await rowInfo(page, "a.ts"))?.chips));
  check(S, "...and leaves it ticked, its box half", (await tickBoxOf(page, "a.ts")) === "half", await tickBoxOf(page, "a.ts"));
  check(S, "...and unfolded, the change there to see", await page.locator('.row[data-path="a.ts"] .row-body').isVisible());
  check(S, "...while the other tick stays, unmarked", (await isTicked("b.ts")) && !(await changedChip("b.ts")));
  await openDiff(page, "a.ts");
  const labelsOf = (path) =>
    page.locator(`.row[data-path="${path}"] .tick-label`).evaluateAll((labels) => labels.map((label) => label.textContent.trim()));
  // a one-line file's edits are all one hunk: it changed since
  const aLabels = await until(async () => {
    const labels = await labelsOf("a.ts");
    return labels.length >= 1 ? labels : undefined;
  });
  check(S, "the diff marks the hunk that changed since ticked", JSON.stringify(aLabels) === '["changes since ticked"]', JSON.stringify(aLabels));
  check(S, "...the line itself new since shaded", (await page.locator('.row[data-path="a.ts"] .tick-since-new').count()) >= 1);
  // the tick's sides are kept by the server, by tick
  check(S, "what a tick was of is kept beside the ticks", existsSync(join(ROOT, id, "ticked")));
  // undoing the change puts the file back to what was read: not changed since
  sh("sed -i.bak '$d' a.ts && rm a.ts.bak", repo);
  const unmarked = await until(async () => !(await changedChip("a.ts")));
  check(S, "undoing the change since unmarks it", unmarked === true, JSON.stringify((await rowInfo(page, "a.ts"))?.chips));
  check(S, "...and its marks go from the diff", (await until(async () => (await labelsOf("a.ts")).length === 0)) === true, JSON.stringify(await labelsOf("a.ts")));
  // Mark read: the changes since are read too
  await page.locator('.row[data-path="c.ts"] .chip-changed .chip-action').click();
  const cRead = await until(async () => !(await changedChip("c.ts")));
  check(S, "Mark read clears the mark, the file still ticked", cRead === true && (await isTicked("c.ts")));
  await sleep(1500);
  const cEntry = JSON.parse(readFileSync(ticksFile, "utf8")).find((entry) => entry.key === "working:c.ts");
  check(S, "...and the tick is of the file as it is now - its edit on the disk read too", typeof cEntry?.sha === "string", JSON.stringify(JSON.parse(readFileSync(ticksFile, "utf8"))));
  await page.reload();
  await page.waitForSelector(".row");
  await sleep(5000);
  check(S, "...which a reload doesn't mark changed again", (await isTicked("c.ts")) && !(await changedChip("c.ts")));
  // a change made while no page is open is found when one opens
  await page.close();
  sh("printf 'const ccc = 5;\\n' >> c.ts", repo);
  ({ page } = await open(server.port));
  const foundLater = await until(() => page.locator('.row[data-path="c.ts"] .chip-changed').count());
  check(S, "a ticked file changed while no page was open is marked as one opens", foundLater >= 1 && (await tickBoxOf(page, "c.ts")) === "half", await tickBoxOf(page, "c.ts"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};


/* ---- K: Space ticks the file being read --------------------------------- */
const scenarioK = async () => {
  const S = "K";
  const repo = fresh("repo-k");
  gitInit(repo);
  write(repo, { "a.ts": "const a = 1;\n", "b.ts": "const b = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "a = 1", "a = 2");
  swap(repo, "b.ts", "b = 1", "b = 2");
  sh("git commit -qam feature", repo);
  const { html } = build(
    repo,
    "k",
    { meta: { title: "K" }, groups: [{ title: "All", items: ["a.ts", "b.ts"].map((path) => ({ path, status: "M" })) }] },
    `--mode pr --base main --head HEAD --id k-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const isTicked = (path) => page.locator(`.row[data-path="${path}"] input.tick`).isChecked();

  // go to b.ts from the contents: it becomes the file being read
  await page.locator('.tree-file-link[title="b.ts"]').click();
  await sleep(1200);
  await page.locator("h1, .intro, body").first().click({ position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press("Space");
  await sleep(500);
  check(S, "Space ticks the file being read", (await isTicked("b.ts")) && !(await isTicked("a.ts")));
  await page.locator('.tree-file-link[title="b.ts"]').click();
  await sleep(800);
  await page.keyboard.press("Space");
  await sleep(500);
  check(S, "Space again unticks it", !(await isTicked("b.ts")));

  // with a button focused, Space ticks rather than pressing it
  await page.locator('.tree-file-link[title="a.ts"]').click();
  await sleep(800);
  await openDiff(page, "a.ts");
  const toggle = page.locator('.row[data-path="a.ts"] .diff-toggle');
  await toggle.focus();
  await page.keyboard.press("Space");
  await sleep(500);
  check(S, "over a focused button, Space ticks", await isTicked("a.ts"));
  check(S, "...and doesn't press the button", (await toggle.getAttribute("aria-expanded")) === "true");
  await page.locator('.row[data-path="a.ts"] input.tick').uncheck();
  await sleep(500);
  await openDiff(page, "a.ts");

  // typing in monaco: Space is a space
  await page.locator('.row[data-path="a.ts"] .diff-monaco .modified .view-lines, .row[data-path="a.ts"] .diff-monaco .view-lines').last().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Space");
  await sleep(500);
  const typed = await model(page, "modified", "a.ts");
  check(S, "in an editor, Space types a space", typed !== "const a = 2;\n" && typed?.replace(/\s/g, "") === "consta=2;", JSON.stringify(typed));
  check(S, "...and doesn't tick", !(await isTicked("a.ts")));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- L: a file edited elsewhere says where, and links there ------------- */
const scenarioL = async () => {
  const S = "L";
  const alsoOf = (page, path) =>
    page.locator(`.row[data-path="${path}"]`).evaluateAll((rows) =>
      rows.map((row) => row.querySelector(".also-edited")?.textContent.replace(/\s+/g, " ").trim() ?? ""),
    );
  const where = (page) => {
    const url = new URL(page.url());
    return { review: url.searchParams.get("review"), commit: url.searchParams.get("commit") ?? undefined };
  };
  /** whether the page has landed on the file: its row open and on screen */
  const landedOn = (page, path) =>
    page.evaluate((path) => {
      const row = document.querySelector(`.row[data-path="${path}"]`);
      const box = row?.getBoundingClientRect();
      return row !== null && box !== undefined && box.top < window.innerHeight && box.bottom > 0 && !row.querySelector(".row-body").hidden;
    }, path);
  const follow = async (page, path, text) => {
    await page.locator(`.row[data-path="${path}"] a.also-place`, { hasText: text }).first().click();
    await sleep(1200);
  };

  // a stack of two PRs, read commit by commit: a.ts twice in one, b.ts in each
  {
    const repo = fresh("repo-l");
    gitInit(repo);
    write(repo, { "README.md": "l\n" });
    sh("git add . && git commit -qm trunk && git checkout -qb one", repo);
    const commit = (files, message) => {
      write(repo, files);
      sh(`git add . && git commit -qm '${message}'`, repo);
      return sh("git rev-parse HEAD", repo).trim();
    };
    const one1 = commit({ "a.ts": "const a = 1;\n" }, "one: add a");
    const one2 = commit({ "b.ts": "const b = 1;\n" }, "one: add b");
    const one3 = commit({ "a.ts": "const a = 2;\n" }, "one: change a");
    sh("git checkout -qb two", repo);
    const two1 = commit({ "b.ts": "const b = 2;\n", "c.ts": "const c = 1;\n" }, "two: change b, add c");
    const two2 = commit({ "c.ts": "const c = 2;\n" }, "two: change c");
    // a PR nobody has written a reading order for is in the page all the same
    sh("git checkout -qb three", repo);
    commit({ "b.ts": "const b = 3;\n" }, "three: change b");
    const dir = fresh("stack-l");
    const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
    writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one"), entry("three", "two")] }));
    const item = (path, status) => ({ path, status, note: `${path} here` });
    const perCommit = (commits) => ({
      meta: { title: "L" },
      commits: commits.map(([ref, items]) => ({ ref, groups: [{ title: ref.slice(0, 7), items }] })),
    });
    writeFileSync(
      join(dir, "one.groups.json"),
      JSON.stringify(perCommit([[one1, [item("a.ts", "A")]], [one2, [item("b.ts", "A")]], [one3, [item("a.ts", "M")]]])),
    );
    writeFileSync(
      join(dir, "two.groups.json"),
      JSON.stringify(perCommit([[two1, [item("b.ts", "M"), item("c.ts", "A")]], [two2, [item("c.ts", "M")]]])),
    );
    const html = join(ROOT, "l.html");
    sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    await page.goto(`http://127.0.0.1:${server.port}/?review=one`);
    await page.waitForSelector(".row");
    await sleep(800);

    // hovering a PR or a commit says how big it is, as git counts it
    const shortstat = (range) => {
      const stat = sh(`git diff --shortstat ${range}`, repo);
      return `${/(\d+) files? changed/.exec(stat)?.[1]} file${/^ 1 file /.test(stat) ? "" : "s"} · +${/(\d+) insertion/.exec(stat)?.[1] ?? 0} −${/(\d+) deletion/.exec(stat)?.[1] ?? 0}`;
    };
    const twoTip = await page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: /^two$/ }) }).locator(".stack-pr").getAttribute("title");
    check(S, "a PR's tooltip gives its place, commits, files and lines", twoTip?.includes("PR 2/3") && twoTip.includes(`2 commits · ${shortstat("one...two")}`), twoTip);
    const commitTipText = await page.locator(".commit-bar .commit-step", { hasText: one2.slice(0, 7) }).getAttribute("title");
    check(S, "a commit's tooltip gives its place, files and lines", commitTipText?.includes("commit 2 of 3") && commitTipText.includes(shortstat(`${one2}^ ${one2}`)), commitTipText);
    check(S, "a file edited in another PR says which PR and commit", JSON.stringify(await alsoOf(page, "b.ts")) === '["also edited in PR 2/3 commit 1/2; PR 3/3"]', JSON.stringify(await alsoOf(page, "b.ts")));
    check(S, "a file whose every edit is on the page says nothing", JSON.stringify(await alsoOf(page, "a.ts")) === '["",""]', JSON.stringify(await alsoOf(page, "a.ts")));

    check(S, "a PR with no reading order written is linked like any other", (await page.locator('.row[data-path="b.ts"] a.also-place', { hasText: "PR 3/3" }).count()) === 1);
    await follow(page, "b.ts", "PR 2/3");
    check(S, "the PR link reads that whole PR", JSON.stringify(where(page)) === '{"review":"two"}', JSON.stringify(where(page)));
    check(S, "...landed on the same file", await landedOn(page, "b.ts"));
    check(S, "...which says where else it is edited, from there", JSON.stringify(await alsoOf(page, "b.ts")) === '["also edited in PR 1/3 commit 2/3; PR 3/3"]', JSON.stringify(await alsoOf(page, "b.ts")));

    await follow(page, "b.ts", "2/3");
    check(S, "a commit link reads that commit of that PR", where(page).review === "one" && where(page).commit === one2, JSON.stringify(where(page)));
    check(S, "...landed on the same file", await landedOn(page, "b.ts"));

    await page.locator(".commit-bar .commit-step").nth(1).click();
    await sleep(1000);
    check(S, "reading one commit, the file's other commits in the same PR are named", JSON.stringify(await alsoOf(page, "a.ts")) === '["also edited in PR 1/3 commit 3/3"]', JSON.stringify(await alsoOf(page, "a.ts")));
    await follow(page, "a.ts", "3/3");
    check(S, "a link to another commit of the same PR reads it", where(page).review === "one" && where(page).commit === one3, JSON.stringify(where(page)));

    await page.locator(".stack-bar .stack-all").click();
    await sleep(1200);
    // the commit being read comes along when the review it's in is there too
    if (where(page).commit !== undefined) {
      await page.locator(".commit-bar .commit-step").first().click();
      await sleep(1000);
    }
    const everywhere = await page.locator(".also-edited").count();
    check(S, "reading every PR and every commit, a PR with no reading order among them, nothing is named", where(page).review === "all" && everywhere === 0 && JSON.stringify(await alsoOf(page, "b.ts")) === '["","",""]', `${where(page).review}, ${everywhere} lines, ${JSON.stringify(await alsoOf(page, "b.ts"))}`);
    const bands = await page.locator(".band-pr").allInnerTexts();
    check(S, "the every-PR review numbers PRs out of the whole stack, and reads the one in path order commit by commit too", JSON.stringify(bands) === '["PR 1/3 (one)","PR 2/3 (two)","PR 3/3 (three)"]', JSON.stringify(bands));
    await page.locator(".commit-bar .commit-step", { hasText: two1.slice(0, 7) }).first().click();
    await sleep(1000);
    check(S, "reading one commit of every PR, the others are named", JSON.stringify(await alsoOf(page, "b.ts")) === '["also edited in PR 1/3 commit 2/3; PR 3/3"]', JSON.stringify(await alsoOf(page, "b.ts")));
    await follow(page, "b.ts", "2/3");
    check(S, "...and linked within the every-PR review", where(page).review === "all" && where(page).commit === one2, JSON.stringify(where(page)));
    check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
    await page.close();
    server.stop();

    // one layer built on its own still knows where the rest of the stack edits
    sh("git checkout -q two", repo);
    const layer = build(
      repo,
      "l-layer",
      { meta: { title: "two" }, groups: [{ title: "x", items: [item("b.ts", "M"), item("c.ts", "A")] }] },
      `--mode pr --base one --head two --stack ${join(dir, "stack.json")} --id l-layer-${Date.now()}`,
    );
    const layerServer = await serve(repo, layer.html);
    const opened = await open(layerServer.port);
    check(S, "a PR's own page opens on that PR, not on a sibling below it in path order", (await opened.page.locator(".stack-pr.is-current .stack-number").textContent())?.trim() === "two");
    check(S, "a layer built alone names the stack's other PRs and commits", JSON.stringify(await alsoOf(opened.page, "b.ts")) === '["also edited in PR 1/3 commit 2/3; PR 3/3"]', JSON.stringify(await alsoOf(opened.page, "b.ts")));
    const places = await opened.page.locator('.row[data-path="b.ts"] .also-place').evaluateAll((all) => all.map((place) => `${place.tagName}:${place.textContent.trim()}`));
    check(S, "...each linked, since the page carries them too", places.length > 0 && places.every((place) => place.startsWith("A:")) && places.some((place) => place.endsWith("PR 3/3")), JSON.stringify(places));
    check(S, "no page errors (a layer alone)", opened.errors.length === 0, opened.errors.slice(0, 3).join(" | "));
    await opened.page.close();
    layerServer.stop();
  }

  // one PR, not authored per commit: its commits are the served commit bar's
  {
    const repo = fresh("repo-l2");
    gitInit(repo);
    write(repo, { "x.ts": "const x = 0;\n" });
    sh("git add . && git commit -qm base && git checkout -qb solo", repo);
    write(repo, { "x.ts": "const x = 1;\n", "y.ts": "const y = 1;\n" });
    sh("git add . && git commit -qm 'x and y'", repo);
    write(repo, { "x.ts": "const x = 2;\n" });
    sh("git commit -qam 'x again'", repo);
    const head = sh("git rev-parse HEAD", repo).trim();
    const { html } = build(
      repo,
      "l2",
      { meta: { title: "L2" }, groups: [{ title: "Both", items: [{ path: "x.ts", status: "M" }, { path: "y.ts", status: "A" }] }] },
      `--mode pr --base main --head HEAD --id l2-${Date.now()}`,
    );
    const server = await serve(repo, html);
    const { page, errors } = await open(server.port);
    await until(async () => (await page.locator(".commit-bar .commit-step").count()) >= 3);
    check(S, "reading the whole of a lone PR, nothing is elsewhere", (await page.locator(".also-edited").count()) === 0);
    await page.locator(".commit-bar .commit-step").nth(1).click();
    await sleep(1500);
    check(S, "a lone PR's commit names the file's other commits, without a PR", JSON.stringify(await alsoOf(page, "x.ts")) === '["also edited in commit 2/2"]', JSON.stringify(await alsoOf(page, "x.ts")));
    check(S, "...and a file only that commit edits says nothing", JSON.stringify(await alsoOf(page, "y.ts")) === '[""]', JSON.stringify(await alsoOf(page, "y.ts")));
    await follow(page, "x.ts", "2/2");
    check(S, "a link to a commit of the served bar reads it", where(page).commit === head, JSON.stringify(where(page)));
    check(S, "...landed on the same file", await landedOn(page, "x.ts"));
    check(S, "no page errors (lone PR)", errors.length === 0, errors.slice(0, 3).join(" | "));
    await page.close();
    server.stop();
  }
};

/* ---- M: the fs tree is a tree widget - keyboard, ranges, ticking a selection */
const scenarioM = async () => {
  const S = "M";
  const repo = fresh("repo-m");
  gitInit(repo);
  write(repo, { "README.md": "m\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  const paths = ["lib/a.ts", "lib/b.ts", "lib/c.ts", "web/d.ts", "web/e.ts"];
  write(repo, Object.fromEntries(paths.map((path) => [path, `export const x = "${path}";\n`])));
  sh("git add . && git commit -qm files", repo);
  const { html } = build(
    repo,
    "m",
    { meta: { title: "M" }, groups: [{ title: "All", items: paths.map((path) => ({ path, status: "A" })) }] },
    `--mode pr --base main --head HEAD --id m-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.selectOption('select[aria-label="Contents view"]', "tree");
  await page.waitForSelector(".fs-tree [role=treeitem]");
  const item = (name) => page.locator(`.tree[role="tree"] [role=treeitem][aria-label="${name}"]`);
  const ticked = async () =>
    (await page.locator(".row").evaluateAll((rows) => rows.filter((row) => row.querySelector("input.tick").checked).map((row) => row.dataset.path))).sort();
  const selected = () => page.locator('.tree[role="tree"] [role=treeitem][aria-selected="true"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);
  const press = async (key) => {
    await page.keyboard.press(key);
    await sleep(300);
  };

  check(S, "a directory shows its fold caret", (await page.locator(".fs-dir-caret").first().textContent())?.trim() !== "");
  check(S, "the fs tree is a tree, one tab stop", (await page.locator('.fs-tree[role="tree"]').count()) === 1 && (await page.locator('.fs-tree [role=treeitem][tabindex="0"]').count()) === 1);
  await item("lib/a.ts").click();
  await item("lib/c.ts").click({ modifiers: ["Shift"] });
  check(S, "shift-click selects the range", JSON.stringify(await selected()) === '["lib/a.ts","lib/b.ts","lib/c.ts"]', JSON.stringify(await selected()));
  await press("Space");
  check(S, "Space ticks everything selected", JSON.stringify(await ticked()) === '["lib/a.ts","lib/b.ts","lib/c.ts"]', JSON.stringify(await ticked()));
  // lib read through folds away: the focus goes to its heading
  check(S, "...and the tree keeps the focus", (await focused()) === "lib" || ((await focused()) ?? "").startsWith("lib/"), String(await focused()));
  await press("Space");
  check(S, "Space again, all of it ticked, unticks it", (await ticked()).length === 0, JSON.stringify(await ticked()));

  await item("lib/c.ts").click();
  await item("web/d.ts").click({ modifiers: ["Shift"] });
  await press("Space");
  check(S, "a range through a directory's heading ticks only the range", JSON.stringify(await ticked()) === '["lib/c.ts","web/d.ts"]', JSON.stringify(await ticked()));
  await press("Space");

  await item("lib/a.ts").click();
  await item("web/d.ts").click({ modifiers: ["ControlOrMeta"] });
  check(S, "ctrl/cmd-click adds to the selection", JSON.stringify(await selected()) === '["lib/a.ts","web/d.ts"]', JSON.stringify(await selected()));
  await item("web/d.ts").locator("input.tick").check();
  await sleep(300);
  check(S, "ticking a selected file's box ticks the whole selection", JSON.stringify(await ticked()) === '["lib/a.ts","web/d.ts"]', JSON.stringify(await ticked()));
  await item("lib/b.ts").locator("input.tick").check();
  await sleep(300);
  check(S, "...but an unselected file's box ticks just that file", JSON.stringify(await ticked()) === '["lib/a.ts","lib/b.ts","web/d.ts"]', JSON.stringify(await ticked()));
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);

  await item("lib").click();
  check(S, "clicking a directory folds it", (await item("lib").getAttribute("aria-expanded")) === "false");
  await press("ArrowRight");
  await press("ArrowDown");
  check(S, "arrows move through the tree", (await focused()) === "lib/a.ts", String(await focused()));
  await press("Enter");
  check(S, "Enter goes to the file", new URL(page.url()).searchParams.get("file") === "lib/a.ts", page.url());
  await press("Home");
  await press("ArrowLeft");
  check(S, "left folds a directory", (await item("lib").getAttribute("aria-expanded")) === "false");
  await press("ArrowRight");
  check(S, "right unfolds it", (await item("lib").getAttribute("aria-expanded")) === "true");
  await press("Space");
  check(S, "Space on a directory ticks every file in it", JSON.stringify(await ticked()) === '["lib/a.ts","lib/b.ts","lib/c.ts"]', JSON.stringify(await ticked()));
  check(S, "...without Space on the page ticking the file being read as well", !(await ticked()).includes("web/d.ts"));
  check(S, "...and the selection moves on past it, to the next file to read", JSON.stringify(await selected()) === '["web/d.ts"]' && (await focused()) === "web/d.ts", `${JSON.stringify(await selected())} focus ${await focused()}`);
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);

  // a directory whose files are all read is folded away, until one isn't
  const expanded = (name) => item(name).getAttribute("aria-expanded");
  await page.locator('.row[data-path="web/d.ts"] .row-head input.tick').check();
  await page.locator('.row[data-path="web/e.ts"] .row-head input.tick').check();
  const folded = await until(async () => ((await expanded("web")) === "false" ? true : undefined), 5_000);
  check(S, "a directory whose files are all read is folded away", folded === true, String(await expanded("web")));
  await page.locator('.row[data-path="web/e.ts"] .row-head input.tick').uncheck();
  const unfolded = await until(async () => ((await expanded("web")) === "true" ? true : undefined), 5_000);
  check(S, "...and unfolds once one of them isn't", unfolded === true, String(await expanded("web")));
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);
  // a directory ticked whole moves on to the next file to read after it,
  // into a directory folded away, which unfolds
  await item("web").click();
  check(S, "(web folded)", (await expanded("web")) === "false");
  // a click on lib folds it, and a second unfolds it, lib selected
  await item("lib").click();
  await item("lib").click();
  check(S, "(on lib's heading, lib open)", (await focused()) === "lib" && (await expanded("lib")) === "true", `${await focused()} ${await expanded("lib")}`);
  await press("Space");
  const intoWeb = await until(async () => (JSON.stringify(await selected()) === '["web/d.ts"]' && (await focused()) === "web/d.ts" ? true : undefined), 5_000);
  check(S, "a directory ticked whole moves the selection on to the next file to read after it, unfolding the one it is in", intoWeb === true && (await expanded("web")) === "true", `${JSON.stringify(await selected())} focus ${await focused()} web ${await expanded("web")}`);
  check(S, "...and the reading goes to it", (await until(async () => (new URL(page.url()).searchParams.get("file") === "web/d.ts" ? true : undefined), 5_000)) === true, page.url());
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);
  if ((await expanded("web")) === "false") await item("web").click();

  // ticking a file moves the selection on to the next one below it to read
  await item("lib/a.ts").click();
  await press("Space");
  check(S, "ticking a file moves the selection to the next unticked file below it", JSON.stringify(await selected()) === '["lib/b.ts"]' && (await focused()) === "lib/b.ts", `${JSON.stringify(await selected())} focus ${await focused()}`);
  const reading = async () => ({ file: new URL(page.url()).searchParams.get("file"), diff: await page.locator('.row[data-path="lib/b.ts"] .diff-toggle').getAttribute("aria-expanded").catch(() => null) });
  const onB = await until(async () => ((await reading()).file === "lib/b.ts" && (await reading()).diff === "true" ? true : undefined), 5_000);
  check(S, "...and the reading goes to that file, its diff open", onB === true, JSON.stringify(await reading()));
  await press("Space");
  check(S, "...so Space again ticks that one, and moves on", JSON.stringify(await ticked()) === '["lib/a.ts","lib/b.ts"]' && JSON.stringify(await selected()) === '["lib/c.ts"]', `${JSON.stringify(await ticked())} ${JSON.stringify(await selected())}`);
  await page.locator('.row[data-path="lib/c.ts"] .row-head input.tick').check();
  await sleep(500);
  check(S, "...ticked in the reading too, past a directory's heading", JSON.stringify(await selected()) === '["web/d.ts"]', JSON.stringify(await selected()));
  await page.locator('.row[data-path="web/e.ts"] .row-head input.tick').check();
  await sleep(500);
  check(S, "...and with nothing below to read, it stays where it was", JSON.stringify(await selected()) === '["web/d.ts"]', JSON.stringify(await selected()));
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);
  // the reading order's contents, where what is read gathers at the top
  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await page.waitForSelector('.tree[role="tree"] [role=treeitem][aria-label="lib/b.ts"]');
  await item("lib/b.ts").click();
  await press("Space");
  check(S, "in the reading order's contents too, as the file read moves up", JSON.stringify(await selected()) === '["lib/c.ts"]' && (await focused()) === "lib/c.ts", `${JSON.stringify(await selected())} focus ${await focused()}`);
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await sleep(300);
  await page.selectOption('select[aria-label="Contents view"]', "tree");
  await page.waitForSelector(".fs-tree [role=treeitem]");

  // the chapters view is the same tree widget
  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await page.waitForSelector('.tree[role="tree"] [role=treeitem]');
  check(S, "a chapter shows its fold caret", (await page.locator(".tree-group-head .caret").first().textContent())?.trim() !== "");
  check(S, "the chapters view is a tree too, one tab stop", (await page.locator('.tree[role="tree"]').count()) === 1 && (await page.locator('.tree [role=treeitem][tabindex="0"]').count()) === 1);
  await item("lib/a.ts").click();
  await item("web/d.ts").click({ modifiers: ["Shift"] });
  await press("Space");
  check(S, "in chapters, a shift-range through a directory heading ticks just the range", JSON.stringify(await ticked()) === '["lib/a.ts","lib/b.ts","lib/c.ts","web/d.ts"]', JSON.stringify(await ticked()));
  await press("Space");
  check(S, "...and Space again unticks it", (await ticked()).length === 0, JSON.stringify(await ticked()));
  await item("lib/c.ts").click();
  await item("All").click();
  await sleep(500);
  check(S, "clicking a chapter goes to its first file", new URL(page.url()).searchParams.get("file") === "lib/a.ts", page.url());
  check(S, "...without folding it", (await item("All").getAttribute("aria-expanded")) === "true");
  await press("ArrowLeft");
  check(S, "left folds a chapter", (await item("All").getAttribute("aria-expanded")) === "false");
  await press("ArrowRight");
  await press("Space");
  check(S, "Space on a chapter ticks every file in it", (await ticked()).length === 5, JSON.stringify(await ticked()));
  await press("Space");
  check(S, "...and again unticks them", (await ticked()).length === 0, JSON.stringify(await ticked()));

  // sidebar entries are real links, so they open in a tab of their own
  const link = page.locator('.tree [role=treeitem][aria-label="web/e.ts"] a.tree-file-link');
  const href = await link.getAttribute("href");
  check(S, "a sidebar file is a link to it", href !== null && new URL(href).searchParams.get("file") === "web/e.ts", String(href));
  const [tab] = await Promise.all([page.context().waitForEvent("page", { timeout: 10_000 }), link.click({ button: "middle" })]);
  await tab.waitForSelector(".row", { state: "attached" });
  await sleep(1500);
  check(S, "...which a middle-click opens in a new tab, on that file", new URL(tab.url()).searchParams.get("file") === "web/e.ts", tab.url());
  await tab.close();
  check(S, "...while a plain click stays in the page", (await page.context().pages()).length === 1);
  check(S, "a chapter heading links to its first file", new URL((await page.locator(".tree-group-title").first().getAttribute("href")) ?? "http://x").searchParams.get("file") === "lib/a.ts");

  // and the diff-size view
  await page.selectOption('select[aria-label="Contents view"]', "size");
  await page.waitForSelector('.tree-flat[role="tree"] [role=treeitem]');
  const flat = await page.locator('.tree-flat [role=treeitem]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  await item(flat[0]).click();
  await item(flat[2]).click({ modifiers: ["Shift"] });
  await press("Space");
  check(S, "in diff size, shift-click and Space tick the range", JSON.stringify(await ticked()) === JSON.stringify(flat.slice(0, 3).sort()), `${JSON.stringify(await ticked())} of ${JSON.stringify(flat)}`);
  await page.keyboard.press("ArrowDown");
  check(S, "...and the arrows move down the list", (await focused()) !== null);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- N: switching the checkout to another PR of the stack ------------------ */
const scenarioN = async () => {
  const S = "N";
  const repo = join(ROOT, "repo-n");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const stackJson = join(ROOT, "n-stack.json");
  writeFileSync(stackJson, sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const files = sh(`${SKILL}/changedFiles.sh pr auth api`, repo)
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  const { html } = build(
    repo,
    "n",
    { meta: { title: "api" }, groups: [{ title: "x", items: files.map(([status, path]) => ({ path, status: status.charAt(0) })) }] },
    `--mode pr --base auth --head api --stack ${stackJson} --id n-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const branch = () => sh("git rev-parse --abbrev-ref HEAD", repo).trim();
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });

  // "switch working copy to here" lives in the "…" menu at the right of each PR's pill
  const switchItem = (where) => where.locator(".stack-pr-menu [role=menuitem]", { hasText: "Switch working copy to here" });
  const switchVia = async (where) => {
    await where.locator(".stack-pr-more").click();
    await switchItem(where).click();
  };
  const headInBar = (on) => on.locator(".commit-bar .head-pointer").count();
  const headed = await until(async () => ((await headInBar(page)) === 1 ? true : undefined), 10_000);
  check(S, "the checked-out PR being read has HEAD in its commit bar", headed === true, `${await headInBar(page)} in ${JSON.stringify(await page.locator(".commit-bar").innerText().catch(() => "no commit bar"))}`);
  check(S, "...and the stack bar doesn't say it", (await page.locator(".stack-bar .head-pointer").count()) === 0);
  const menus = [await page.locator(".stack-step .stack-pr-more").count(), await page.locator(".stack-pr-pill > .stack-pr-more + .stack-pr-menu:last-child").count(), await page.locator(".stack-pr-pill").count()];
  check(S, "every PR has a menu, at the right of its pill", (await page.locator(".stack-step .stack-pr-more").count()) === 3 && (await page.locator(".stack-pr-pill > .stack-pr-more + .stack-pr-menu:last-child").count()) === (await page.locator(".stack-pr-pill").count()), JSON.stringify(menus));
  check(S, "the menu is closed until asked for", !(await step("ui").locator(".stack-pr-menu").isVisible()));
  await step("ui").locator(".stack-pr-more").click();
  check(S, "...and opens on a click, offering to switch the working copy there", await switchItem(step("ui")).isVisible() && await switchItem(step("ui")).isEnabled());
  await page.keyboard.press("Escape");
  await sleep(100);
  check(S, "...and closes on Escape", !(await step("ui").locator(".stack-pr-menu").isVisible()));
  await step("api").locator(".stack-pr-more").click();
  check(S, "the checked-out PR's menu can't switch to it again", await switchItem(step("api")).isDisabled());
  await page.keyboard.press("Escape");

  // whether a pill ever showed the working copy on its way to it
  await page.evaluate(() => {
    window.__movingTo = [];
    new MutationObserver(() => {
      for (const spinner of document.querySelectorAll(".working-copy-moving")) {
        const name = spinner.closest(".stack-step")?.querySelector(".stack-number")?.textContent?.trim();
        if (name !== undefined && !window.__movingTo.includes(name)) window.__movingTo.push(name);
      }
    }).observe(document.body, { subtree: true, childList: true });
  });
  await switchVia(step("ui"));
  const switched = await until(() => branch() === "ui");
  check(S, "switch to checks the PR's branch out", switched !== undefined, branch());
  const leftApi = await until(async () => ((await headInBar(page)) === 0 ? true : undefined), 10_000);
  check(S, "...and HEAD leaves the commit bar of the PR it was on", leftApi === true, String(await headInBar(page)));
  check(S, "...a spinner in its pill while the working copy moved, gone once there", JSON.stringify(await page.evaluate(() => window.__movingTo)) === '["ui"]' && (await page.locator(".working-copy-moving").count()) === 0, JSON.stringify(await page.evaluate(() => window.__movingTo)));
  check(S, "...and no toast says so", !(await toasts(page)).some((text) => /checked out/.test(text)), JSON.stringify(await toasts(page)));

  // gh stack refusing - a change in the way - says why, and moves nothing
  writeFileSync(join(repo, "src/api/routes.ts"), "// in the way\n");
  await switchVia(step("auth"));
  const failed = await until(async () => ((await step("auth").locator(".working-copy-failed").count()) === 1 ? true : undefined), 15_000);
  const why = await step("auth").locator(".working-copy-failed").getAttribute("title").catch(() => null);
  check(S, "a switch git refuses leaves a red ! in its pill", failed === true && (await step("auth").locator(".working-copy-failed").innerText()).trim() === "!" && (await page.locator(".working-copy-moving").count()) === 0);
  check(S, "...which says why on hover", /^couldn't move the working copy to auth: .*would be overwritten/.test(why ?? ""), why);
  check(S, "...and no toast", !(await toasts(page)).some((text) => /couldn't switch/.test(text)), JSON.stringify(await toasts(page)));
  check(S, "...and leaves the checkout where it was", branch() === "ui", branch());
  sh("git checkout -q -- .", repo);
  // the refused switch's 409 is the browser logging the answer it was given
  const unexpected = errors.filter((error) => !error.includes("status of 409"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();

  // a page carrying several reviews - a whole stack - switches the same
  const dir = fresh("stack-n");
  writeFileSync(join(dir, "stack.json"), readFileSync(stackJson, "utf8"));
  for (const [key, base] of [["auth", "main"], ["api", "auth"]]) {
    const listed = sh(`${SKILL}/changedFiles.sh pr ${base} ${key}`, repo).trim().split("\n").map((line) => line.split("\t"));
    writeFileSync(join(dir, `${key}.groups.json`), JSON.stringify({ meta: { title: key }, groups: [{ title: key, items: listed.map(([status, path]) => ({ path, status: status.charAt(0) })) }] }));
  }
  const stackHtml = join(ROOT, "n-stack.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${stackHtml} --repo .`, repo);
  // gh as the server runs it, logged: a read of a gh stack asks GitHub once
  // per PR in it, so it is never on a short timer
  const ghShim = fresh("gh-shim-n");
  const ghCalls = join(ghShim, "calls.log");
  writeFileSync(join(ghShim, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(ghCalls)}\nexec ${JSON.stringify(sh("command -v gh", repo).trim())} "$@"\n`, { mode: 0o755 });
  const stackReads = () => (existsSync(ghCalls) ? readFileSync(ghCalls, "utf8").split("\n").filter((line) => line.startsWith("stack view")).length : 0);
  const stackServer = await serve(repo, stackHtml, { env: { PATH: `${ghShim}:${process.env.PATH}` } });
  const servedAt = Date.now();
  const stacked = await open(stackServer.port);
  const stackStep = (name) => stacked.page.locator(".stack-step", { has: stacked.page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  await stackStep("auth").locator(".stack-pr-more").click();
  await stackStep("auth").locator(".stack-pr-menu [role=menuitem]").click();
  const moved = await until(() => branch() === "auth");
  check(S, "on a page of a whole stack, switch to checks the PR out too", moved !== undefined, `${branch()} | ${JSON.stringify(await toasts(stacked.page))}`);

  // a switch made outside the page - in a terminal - is taken in where the
  // reader is: the page isn't loaded again
  const onAuth = await until(async () => ((await headInBar(stacked.page)) === 1 ? true : undefined), 10_000);
  check(S, "(the PR read, checked out, has HEAD in its commit bar)", onAuth === true, String(await headInBar(stacked.page)));
  await stacked.page.evaluate(() => (window.__beforeSwitch = true));
  sh("git checkout -q api", repo);
  const unmarked = await until(async () => ((await headInBar(stacked.page)) === 0 ? true : undefined), 10_000);
  check(S, "a switch made in a terminal takes HEAD out of the commit bar of the PR it left", unmarked === true, String(await headInBar(stacked.page)));
  check(S, "...in place, without loading the page again", await stacked.page.evaluate(() => window.__beforeSwitch === true));
  await stackStep("api").locator("button.stack-pr").click();
  const onApi = await until(async () => ((await stacked.page.locator(".commit-bar .head-pointer").innerText().catch(() => "")) === "HEAD" ? true : undefined), 10_000);
  check(S, "the PR checked out has HEAD in its commit bar", onApi === true, await stacked.page.locator(".commit-bar").innerText().catch(() => "no commit bar"));

  // a PR joining the stack under the open page joins its bar
  sh("git checkout -q ui", repo);
  await sleep(Math.max(2_500, 14_000 - (Date.now() - servedAt)));
  check(S, "an open stack isn't read again on a timer: nothing came or went", stackReads() === 0, `${stackReads()} reads in ${Math.round((Date.now() - servedAt) / 1000)}s`);
  const askedOfStack = [];
  stacked.page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/shell" || pathname === "/stack") askedOfStack.push(pathname);
  });
  writeFileSync(join(repo, "EXTRA.md"), "more\n");
  sh("gh stack add -Am 'extra work' extra", repo);
  const extraPill = async () => (await stacked.page.locator(".stack-step .stack-number", { hasText: /^extra$/ }).count().catch(() => 0)) === 1;
  // timed from the server knowing - its page rebuilt with the new PR: what
  // the page takes is the server's state as it changes, not what a poll
  // finds later
  await until(() => /extra joined it[\s\S]*rebuilt the review/.test(stackServer.log()), 45_000);
  const knownAt = Date.now();
  const joined = await until(async () => ((await extraPill()) ? true : undefined), 45_000);
  const tookMs = Date.now() - knownAt;
  check(S, "a PR added to the stack appears in the open page's bar", joined === true, stackServer.log().split("\n").slice(-4).join(" / "));
  check(S, "a PR joining the stack shows its pill without a poll, as soon as the server knows", joined === true && tookMs < 2_500 && askedOfStack.length === 0, `${tookMs}ms, asked ${JSON.stringify(askedOfStack)}`);
  check(S, "...without a word about it", !(await toasts(stacked.page)).some((text) => /joined|left the stack/i.test(text)), JSON.stringify(await toasts(stacked.page)));
  check(S, "...and the agent is told it has no review yet", stackServer.log().includes("extra joined it (no review yet"), stackServer.log().split("\n").slice(-3).join(" / "));
  check(S, "...read again because a branch came, a moment after", stackReads() >= 1 && stackReads() <= 2, `${stackReads()} reads`);
  await stacked.page.close();
  stackServer.stop();
};

/* ---- O: editing any PR - held edits, commit or amend, rebase upstack ------- */
const scenarioO = async () => {
  const S = "O";
  const repo = fresh("repo-o");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
    return git("rev-parse HEAD");
  };
  const lines = (prefix, count, extra = {}) =>
    Array.from({ length: count }, (_, index) => extra[index + 1] ?? `${prefix}${index + 1}`).join("\n") + "\n";
  commit({ "README.md": "o\n" }, "trunk");
  sh("git checkout -qb one", repo);
  const one1 = commit({ "a.ts": lines("a", 9) }, "one: add a");
  const one2 = commit({ "b.ts": lines("b", 9) }, "one: add b");
  const one3 = commit({ "b.ts": lines("b", 9, { 9: "b9 changed" }) }, "one: change the end of b");
  sh("git checkout -qb two", repo);
  commit({ "c.ts": lines("c", 9) }, "two: add c");
  commit({ "b.ts": lines("b", 9, { 5: "b5 by two", 9: "b9 changed" }) }, "two: change the middle of b");
  sh("git checkout -qb three", repo);
  commit({ "d.ts": lines("d", 9) }, "three: add d");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-o");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "one", entries: [entry("one", "main"), entry("two", "one"), entry("three", "two")] }));
  const item = (path, status) => ({ path, status, note: `${path} here` });
  writeFileSync(
    join(dir, "one.groups.json"),
    JSON.stringify({
      meta: { title: "one" },
      commits: [
        { ref: one1, groups: [{ title: "a", items: [item("a.ts", "A")] }] },
        { ref: one2, groups: [{ title: "b", items: [item("b.ts", "A")] }] },
        { ref: one3, groups: [{ title: "b end", items: [item("b.ts", "M")] }] },
      ],
    }),
  );
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: [item("c.ts", "A"), item("b.ts", "M")] }] }));
  writeFileSync(join(dir, "three.groups.json"), JSON.stringify({ meta: { title: "three" }, groups: [{ title: "three", items: [item("d.ts", "A")] }] }));
  const html = join(ROOT, "o.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  page.on("dialog", (dialog) => void dialog.accept());
  const base = `http://127.0.0.1:${server.port}/`;
  const go = async (review, commitSha) => {
    await page.goto(`${base}?review=${review}${commitSha === undefined ? "" : `&commit=${commitSha}`}`);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
  };
  const held = (branch, anchor) => keptEdits(repo, branch, anchor);
  const bar = async () => (await page.locator(".commit-bar .commit-step").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  /** types into a row's editor - at its start, its end, or the end of a line -
      placing the cursor through monaco, the same on every platform */
  const edit = async (key, text, { at = "end" } = {}) => {
    const path = key.slice(key.lastIndexOf(":") + 1);
    const row = page.locator(`.row[data-path="${path}"]`).first();
    const toggle = row.locator(".diff-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await until(() => model(page, "modified", key));
    await page.evaluate(
      ([key, at]) => {
        const editor = window.monaco.editor
          .getEditors()
          .find((candidate) => decodeURIComponent(candidate.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${key}`);
        const content = editor.getModel();
        const line = at === "start" ? 1 : at === "end" ? content.getLineCount() : at;
        editor.setPosition({ lineNumber: line, column: at === "start" ? 1 : content.getLineMaxColumn(line) });
        editor.focus();
      },
      [key, at],
    );
    await page.keyboard.type(text);
    await sleep(1800);
  };
  /** pressed, any of them that loaded the page again: none should */
  const reloadedBy = [];
  /** a button whose work moves the branches: done once it is no longer
      busy - what it moved is in the page by then, with no reload */
  const press = async (locator) => {
    const what = (await locator.innerText().catch(() => "?")).trim();
    await page.evaluate(() => (window.__samePage = true));
    await locator.click();
    await sleep(300);
    const settled = await until(async () => ((await page.locator(".busy-button.is-busy").count().catch(() => 1)) === 0 ? true : undefined), 60_000);
    if (settled !== true) {
      throw new Error(`still busy: ${JSON.stringify(await toasts(page))} | server: ${server.log().split("\n").slice(-8).join(" / ")}`);
    }
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    if (!(await page.evaluate(() => window.__samePage === true).catch(() => false))) {
      reloadedBy.push(what);
    }
  };
  const lastToast = async () => (await toasts(page)).at(-1) ?? "";

  // ---- held: a commit's edit is held, not committed
  await go("one", one2);
  await edit(`${one2}:b.ts`, "// held in b\n", { at: "start" });
  const heldOne = await until(() => held("one"));
  check(S, "editing a commit holds the edit", heldOne !== undefined && git(`rev-parse ${heldOne}^`) === one2);
  check(S, "...without moving the branch", git("rev-parse one") === one3);
  await until(async () => (await bar()).some((text) => text.startsWith("review edits")));
  const order = await bar();
  check(S, "the held edits sit on the commit bar right after that commit", order.findIndex((text) => text.startsWith("review edits")) === order.findIndex((text) => text.startsWith(one2.slice(0, 7))) + 1, JSON.stringify(order));
  check(S, "the stack bar marks the PR as holding edits", (await page.locator(".stack-step", { hasText: "one" }).locator(".stack-held").count()) === 1);
  const heldBar = (await page.locator(".held-bar").innerText().catch(() => "")).replace(/\s+/g, " ");
  check(S, "the held bar says what is held, and on which commit", heldBar.includes(`Your edits on ${one2.slice(0, 7)}, 1 file`), heldBar);

  await page.locator(".commit-bar .commit-step", { hasText: "review edits" }).click();
  await sleep(1500);
  await openDiff(page, "b.ts");
  const heldRow = await model(page, "modified", `held:${one2}:one:b.ts`);
  check(S, "the held edits have a row of their own", heldRow?.startsWith("// held in b") === true, JSON.stringify(heldRow?.slice(0, 20)));

  await go("one", one2);
  await openDiff(page, "b.ts");
  const afterReload = await until(async () => (await model(page, "modified", `${one2}:b.ts`))?.startsWith("// held in b"));
  check(S, "after a reload, the commit's row shows what is held", afterReload === true);

  await go("one", one3);
  await edit(`${one3}:b.ts`, "// elsewhere\n", { at: "start" });
  const elsewhere = await until(() => held("one", one3) || undefined);
  check(S, "editing another commit of the PR keeps those edits too, as that commit's own", elsewhere !== undefined && git(`rev-parse ${elsewhere}^`) === one3, JSON.stringify(await toasts(page)));
  check(S, "...and the first commit's edits are untouched", held("one", one2) === heldOne);
  const rows = await until(async () => ((await page.locator(".held-row").count()) === 2 ? true : undefined));
  check(S, "...each with a row of its own on the edits bar", rows === true, (await page.locator(".held-bar").innerText().catch(() => "")).replace(/\s+/g, " "));
  check(S, "...and no save was refused", !(await toasts(page)).some((text) => /isn't saved|not saved|refused/.test(text)), JSON.stringify(await toasts(page)));
  await page.locator('.row[data-path="b.ts"] button.save.revert').first().click();
  const reverted = await until(() => (held("one", one3) === "" ? true : undefined));
  check(S, "an edit undone back to the commit leaves nothing kept there", reverted === true);

  // ---- amend: into the commit, the later commit replayed, the branch moved
  await go("one", one3);
  await page.locator('.row[data-path="b.ts"] input.tick').first().check();
  await sleep(500);
  // the reader's place: reading the last commit, its diff open, scrolled to
  // it - all of it marked, to see it is the very same after. Ticked, the row
  // folded: open again
  if (await page.locator('.row[data-path="b.ts"] .row-body').first().isHidden()) {
    await page.locator('.row[data-path="b.ts"] .caret').first().click();
  }
  if ((await page.locator('.row[data-path="b.ts"] .diff-toggle').first().getAttribute("aria-expanded")) !== "true") {
    await page.locator('.row[data-path="b.ts"] .diff-toggle').first().click();
  }
  await until(() => model(page, "modified", `${one3}:b.ts`));
  await page.evaluate(() => {
    const row = document.querySelector('.row[data-path="b.ts"]');
    row.__mark = "before";
    row.querySelector(".monaco-editor").__mark = "before";
    row.scrollIntoView();
  });
  const scrolledBefore = await page.evaluate(() => Math.round(document.querySelector('.row[data-path="b.ts"]').getBoundingClientRect().top));
  await press(page.locator(".held-action", { hasText: "Amend into" }));
  const oneNow = git("rev-parse one");
  // the edits leave the bar first, and the commit read is carried on as the
  // rows of what it became come, a moment later - longer on a busy machine
  await until(async () => ((await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).includes(oneNow.slice(0, 7)) ? true : undefined), 15_000);
  const place = await page.evaluate(() => {
    const row = document.querySelector('.row[data-path="b.ts"]');
    return {
      row: row?.__mark,
      editor: row?.querySelector(".monaco-editor")?.__mark,
      open: row?.querySelector(".diff-toggle")?.getAttribute("aria-expanded"),
      top: Math.round(row?.getBoundingClientRect().top ?? -1),
      reading: document.querySelector(".commit-bar .commit-step.is-current")?.textContent ?? "",
      url: new URL(window.location.href).searchParams.get("commit"),
    };
  });
  check(
    S,
    "committing review edits keeps the page and the reader's place, with no reload",
    reloadedBy.length === 0 && place.row === "before" && place.editor === "before" && place.open === "true" && Math.abs(place.top - scrolledBefore) < 40,
    JSON.stringify({ ...place, scrolledBefore, reloadedBy }),
  );
  check(S, "...the commit being read carried on to what the amend made of it", place.reading.includes(oneNow.slice(0, 7)) && place.url === oneNow, JSON.stringify(place));
  check(S, "amending moves the branch", oneNow !== one3);
  check(S, "...folding the edit into that commit, which keeps its message", git("show one~1:b.ts").startsWith("// held in b") && git("log -1 --format=%s one~1") === "one: add b");
  check(S, "...with the later commit replayed on top", git("log -1 --format=%s one") === "one: change the end of b" && git("show one:b.ts").startsWith("// held in b") && git("show one:b.ts").includes("b9 changed"));
  check(S, "...and nothing held any more", held("one") === "");
  check(S, "the branch's old head is backed up", sh("git for-each-ref --format='%(objectname)' refs/guided-review/backup/one", repo).includes(one3));
  const groupsNow = readFileSync(join(dir, "one.groups.json"), "utf8");
  check(S, "the authored commits are renamed to what they became", !groupsNow.includes(one2) && groupsNow.includes(git("rev-parse one~1")));
  check(S, "commits are never named after the page's own backup refs", !readFileSync(html, "utf8").includes('"name":"guided-review/'));
  await go("one", git("rev-parse one"));
  const linked = await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "");
  check(S, "a page opened on a commit an amend remade, with no build since, reads that commit", linked.includes(git("rev-parse --short=7 one")), linked);
  check(S, "a tick follows its commit through the amend", await page.locator('.row[data-path="b.ts"] input.tick').first().isChecked());
  const restackLabel = await page.locator(".stack-restack").innerText().catch(() => "");
  check(S, "the PRs above are offered a rebase upstack", restackLabel === "Rebase 2 upstack", restackLabel);

  // ---- restack: every PR above, replayed
  await press(page.locator(".stack-restack"));
  const onTop = (lower, upper) => sh(`git merge-base --is-ancestor ${lower} ${upper} && echo yes || echo no`, repo).trim() === "yes";
  check(S, "rebasing upstack puts each PR back on the one below", onTop("one", "two") && onTop("two", "three"));
  check(S, "...carrying the edit and the PR's own change", git("show two:b.ts").startsWith("// held in b") && git("show two:b.ts").includes("b5 by two"));
  check(S, "...and nothing is left to restack", (await page.locator(".stack-restack").count()) === 0);

  // ---- a whole-PR edit, as a new commit
  const twoTip = git("rev-parse two");
  await go("two");
  await edit("c.ts", "// more c\n");
  const heldTwo = await until(() => held("two"));
  check(S, "a whole-PR edit is held after the PR's last commit", heldTwo !== undefined && git(`rev-parse ${heldTwo}^`) === twoTip);
  await page.locator("input.held-message").fill("two: more c");
  await press(page.locator(".held-action", { hasText: "New commit" }));
  check(S, "New commit adds a commit with that message after it", git("log -1 --format=%s two") === "two: more c" && git("rev-parse two^") === twoTip && git("show two:c.ts").endsWith("// more c\n".trimEnd()));
  check(S, "...and the PR above needs restacking", (await page.locator(".stack-restack").innerText().catch(() => "")) === "Rebase 1 upstack");
  await press(page.locator(".stack-restack"));
  check(S, "...then sits on it again", onTop("two", "three"));

  // ---- a one-commit PR, read whole, amended
  await go("three");
  await edit("d.ts", "// more d\n");
  await until(() => held("three"));
  await press(page.locator(".held-action", { hasText: "Amend into" }));
  check(S, "a one-commit PR's edit amends that commit", git("rev-list --count two..three") === "1" && git("show three:d.ts").includes("// more d"));

  // ---- a conflict: nothing moves, the agent is asked, and its fix goes through
  // the line two changed, changed again lower down: line 6, under the comment
  const oneMiddle = git("rev-parse one~1");
  await go("one", oneMiddle);
  await edit(`${oneMiddle}:b.ts`, " by one", { at: 6 });
  await until(() => held("one"));
  await sleep(1000);
  await press(page.locator(".held-action", { hasText: "Amend into" }));
  const twoBefore = git("rev-parse two");
  await page.locator(".stack-restack").click();
  const said = await until(async () => ((await lastToast()).includes("conflict") ? await lastToast() : undefined));
  check(S, "a conflicting restack says so", said !== undefined, JSON.stringify(await toasts(page)));
  check(S, "...and moves nothing", git("rev-parse two") === twoBefore);
  // this scenario's own store: other scenarios have PRs named one and two too
  const notes = JSON.parse(readFileSync(join(ROOT, sh(`ls ${ROOT} | grep -- '^repo-o-pr-one-two-' | head -1`, ROOT).trim(), "notes.json"), "utf8"));
  check(S, "...and asks the agent, in a note on the file", (notes["b.ts"] ?? []).some((note) => (note.messages ?? []).some((message) => message.text.includes("Could you resolve it"))), JSON.stringify(notes).slice(0, 200));
  const resolveDir = join(ROOT, "o-resolve");
  sh(`node ${SKILL}/restack.ts resolve --html ${html} --repo ${repo} --dir ${resolveDir}`, repo);
  const marked = readFileSync(join(resolveDir, "b.ts"), "utf8");
  check(S, "restack.ts sets the conflict up, marked", marked.includes("<<<<<<<") && marked.includes(">>>>>>>"));
  writeFileSync(join(resolveDir, "b.ts"), marked.replace(/<<<<<<<[^\n]*\n([\s\S]*?)=======\n[\s\S]*?>>>>>>>[^\n]*\n/, "b5 by one and two\n"));
  sh(`node ${SKILL}/restack.ts resolved --html ${html} --repo ${repo} --dir ${resolveDir}`, repo);
  await press(page.locator(".stack-restack"));
  check(S, "with the agent's resolution, the restack goes through", onTop("one", "two") && git("show two:b.ts").includes("b5 by one and two"));

  // ---- the every-PR review: a commit edited there is held for its own PR
  const allCommits = await page.evaluate(() => JSON.parse(document.getElementById("shell").textContent).reviews.map((review) => review.key));
  check(S, "there is an every-PR review", allCommits.includes("all"));
  const oneFirst = git("rev-parse one~2");
  await go("all", oneFirst);
  await edit(`${oneFirst}:a.ts`, "// from all\n");
  const heldFromAll = await until(() => held("one"));
  check(S, "a commit edited from the every-PR review is held for its own PR", heldFromAll !== undefined && git(`rev-parse ${heldFromAll}^`) === oneFirst);
  await press(page.locator(".held-action", { hasText: "Discard" }));
  check(S, "Discard lets the held edits go", held("one") === "");
  check(S, "...keeping a backup", sh("git for-each-ref refs/guided-review/backup/hold/one", repo).trim() !== "");

  // ---- the checked-out PR: whole-PR rows save to disk, commits are held, and
  // the checkout follows an amend, keeping uncommitted changes
  sh("git checkout -q one", repo);
  writeFileSync(join(repo, "a.ts"), `${readFileSync(join(repo, "a.ts"), "utf8")}// uncommitted\n`);
  await go("one");
  const lastOfOne = git("rev-parse one");
  const checkedMiddle = git("rev-parse one~1");
  await go("one", checkedMiddle);
  await edit(`${checkedMiddle}:b.ts`, "// checked out\n", { at: "start" });
  await until(() => held("one"));
  await press(page.locator(".held-action", { hasText: "Amend into" }));
  check(S, "amending the checked-out PR moves its checkout too", git("rev-parse HEAD") === git("rev-parse one") && git("rev-parse one") !== lastOfOne && readFileSync(join(repo, "b.ts"), "utf8").startsWith("// checked out"));
  check(S, "...keeping its uncommitted changes", readFileSync(join(repo, "a.ts"), "utf8").endsWith("// uncommitted\n"));
  check(S, "...with nothing else showing as changed", sh("git status --porcelain", repo).trim() === "M a.ts", sh("git status --porcelain", repo));

  check(S, "Commit, Amend, Discard and Rebase upstack never load the page again", reloadedBy.length === 0, JSON.stringify(reloadedBy));
  check(S, "...nor tell the reader to", !(await toasts(page)).some((text) => /reload/i.test(text)), JSON.stringify(await toasts(page)));
  const unexpected = errors.filter((error) => !error.includes("status of 409"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- P: held edits in one served PR - its commit bar, disk and history ------ */
const scenarioP = async () => {
  const S = "P";
  const repo = fresh("repo-p");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const nine = (prefix, change = {}) => Array.from({ length: 9 }, (_, index) => change[index + 1] ?? `${prefix}${index + 1}`).join("\n") + "\n";
  write(repo, { "x.ts": nine("x"), "y.ts": nine("y") });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "x.ts": nine("x", { 2: "x2 first" }) });
  sh("git commit -qam 'first'", repo);
  const first = git("rev-parse HEAD");
  write(repo, { "x.ts": nine("x", { 2: "x2 first", 8: "x8 second" }), "y.ts": nine("y", { 5: "y5 second" }) });
  sh("git commit -qam 'second'", repo);
  const { html } = build(
    repo,
    "p",
    { meta: { title: "P" }, groups: [{ title: "Both", items: [{ path: "x.ts", status: "M" }, { path: "y.ts", status: "M" }] }] },
    `--mode pr --base main --head HEAD --id p-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  page.on("dialog", (dialog) => void dialog.accept());
  const held = (anchor) => keptEdits(repo, "feature", anchor);
  const typeInto = async (key, text, line) => {
    const path = key.slice(key.lastIndexOf(":") + 1);
    const toggle = page.locator(`.row[data-path="${path}"] .diff-toggle`).first();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await until(() => model(page, "modified", key));
    await page.evaluate(
      ([key, line]) => {
        const editor = window.monaco.editor.getEditors().find((candidate) => decodeURIComponent(candidate.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${key}`);
        editor.setPosition({ lineNumber: line, column: editor.getModel().getLineMaxColumn(line) });
        editor.focus();
      },
      [key, line],
    );
    await page.keyboard.type(text);
    await sleep(1800);
  };

  const headStep = async () =>
    (await page.locator(".commit-bar .commit-step", { has: page.locator(".head-pointer") }).allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  const atHead = await until(async () => ((await headStep()).length === 1 ? await headStep() : undefined));
  check(S, "the commit bar points HEAD at the commit checked out", atHead?.[0]?.includes("second") === true, JSON.stringify(atHead ?? (await headStep())));

  // the checkout's own PR, read whole: still the disk
  await typeInto("y.ts", " on disk", 1);
  check(S, "the checked-out PR read whole still saves to disk", readFileSync(join(repo, "y.ts"), "utf8").startsWith("y1 on disk") && held() === "");
  sh("git checkout -q -- y.ts", repo);
  await sleep(2500);

  // one of its commits, on the commit bar: held
  await until(async () => (await page.locator(".commit-bar .commit-step").count()) >= 3);
  await page.locator(".commit-bar .commit-step", { hasText: first.slice(0, 7) }).click();
  await sleep(2000);
  await typeInto(`${first}:x.ts`, " held", 4);
  check(S, "a commit of the bar holds its edit", (await until(() => held() || undefined)) !== undefined && git(`rev-parse ${held()}^`) === first);
  check(S, "...without the checkout moving: still on its branch, its files untouched", git("rev-parse --abbrev-ref HEAD") === "feature" && !readFileSync(join(repo, "x.ts"), "utf8").includes("x4 held") && git(`show ${held()}:x.ts`).includes("x4 held"), `${git("rev-parse --abbrev-ref HEAD")} ${sh("git status --porcelain", repo)}`);

  // an editor with an edit not saved yet isn't thrown away by a switch made
  // outside the page. Where it would be
  // saved hasn't moved (this review saved to disk neither before nor after),
  // so the switch is taken in place, the edit kept as it is
  const second = git("rev-parse feature");
  await page.locator(".commit-bar .commit-step", { hasText: second.slice(0, 7) }).click();
  await sleep(2000);
  await typeInto(`${second}:x.ts`, " unsaved", 6);
  await page.evaluate(() => (window.__beforeSwitch = true));
  sh("git checkout -q main", repo);
  await sleep(4500);
  check(
    S,
    "a switch outside the page that doesn't move where an unsaved edit goes is taken in place, the edit kept",
    (await page.evaluate(() => window.__beforeSwitch === true)) && (await model(page, "modified", `${second}:x.ts`))?.includes(" unsaved") === true,
    JSON.stringify(await toasts(page)),
  );
  sh("git checkout -q feature", repo);
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(2000);

  // the branch moves on under the held edits
  write(repo, { "y.ts": nine("y", { 5: "y5 second", 9: "y9 third" }) });
  sh("git commit -qam 'third'", repo);
  await sleep(3500);
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(2500);
  const heldBar = (await page.locator(".held-bar").innerText().catch(() => "")).replace(/\s+/g, " ");
  check(S, "held edits outlast the branch moving on", heldBar.includes(first.slice(0, 7)), heldBar);
  const movedHead = await until(async () => ((await headStep())[0]?.includes("third") ? await headStep() : undefined));
  check(S, "...and HEAD's pointer moves to the new commit", movedHead !== undefined, JSON.stringify(await headStep()));
  const firstRow = page.locator(`.held-row[data-anchor="${first}"]`);
  await firstRow.locator("input.held-message").fill("between first and second");
  await page.evaluate(() => (window.__samePage = true));
  await firstRow.locator(".held-action", { hasText: "New commit" }).click();
  await sleep(300);
  await until(async () => ((await page.locator(".busy-button.is-busy").count().catch(() => 1)) === 0 ? true : undefined), 60_000);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(2000);
  check(S, "New commit is taken in where the reader is, with no reload", await page.evaluate(() => window.__samePage === true).catch(() => false));
  check(S, "New commit goes in right after the commit the edits were held against", git("log --format=%s main..feature") === "third\nsecond\nbetween first and second\nfirst", git("log --format=%s main..feature"));
  check(S, "...with every later commit replayed, the newest included", git("show feature:x.ts").includes("x4 held") && git("show feature:x.ts").includes("x8 second") && git("show feature:y.ts").includes("y9 third"));
  check(S, "...and the checkout, on the branch, with it", readFileSync(join(repo, "x.ts"), "utf8").includes("x4 held") && sh("git status --porcelain", repo).trim() === "");
  const steps = (await page.locator(".commit-bar .commit-step").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  check(S, "its commit bar has the new commit", steps.some((text) => text.includes("between first and second")), JSON.stringify(steps));
  check(S, "nothing is left to restack in a PR alone", (await page.locator(".stack-restack").count()) === 0);
  const unexpected = errors.filter((error) => !error.includes("status of 409"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- Q: an agent's replies are markdown, as GitHub renders it --------------- */
const scenarioQ = async () => {
  const S = "Q";
  const repo = fresh("repo-q");
  gitInit(repo);
  write(repo, { "q.ts": "const q = 1;\nconst r = 2;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "q.ts", "q = 1", "q = 10");
  sh("git commit -qam change", repo);
  const id = `q-${Date.now()}`;
  const { html } = build(repo, "q", { meta: { title: "Q" }, groups: [{ title: "Q", items: [{ path: "q.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id ${id}`);
  const notesFile = join(ROOT, id, "notes.json");
  mkdirSync(join(ROOT, id), { recursive: true });
  writeFileSync(notesFile, JSON.stringify({ "q.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why *this* and **not** `that`?" }] }] }));
  const reply = [
    "Because **ten** is what `parse` expects:",
    "",
    "- it's the base",
    "- it's [documented](https://example.com/docs)",
    "",
    "```",
    "parse(q, 10)",
    "```",
    "",
    "Not [this](javascript:alert(1)), but <b>raw html</b> is html.",
    "",
    "| value | why |",
    "| --- | --- |",
    "| 10 | the base |",
    "",
    "<details><summary>the long story</summary>",
    "",
    "it was always ten",
    "",
    "</details>",
    "",
    '<script>window.__mdRan = true</script><img src="x" onerror="window.__mdRan = true"> <a href="javascript:alert(1)">raw link</a>',
    "",
    "- [x] parsed",
    "- [ ] documented",
  ].join("\n");
  execFileSync(process.execPath, [`${SKILL}/reply.ts`, "--notes", notesFile, "--path", "q.ts", "--line", "1", "--text", reply]);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await openDiff(page, "q.ts");
  await until(() => page.locator(".note-from-agent .md").count());
  const agent = page.locator(".note-from-agent .md").first();
  check(S, "an agent's bold is bold", (await agent.locator("strong").first().innerText().catch(() => "")) === "ten");
  check(S, "...its code is code", (await agent.locator("code").first().innerText().catch(() => "")) === "parse");
  check(S, "...its list is a list", (await agent.locator("ul").first().locator("li").count()) === 2);
  check(S, "...and a fenced block is a block", (await agent.locator("pre").innerText().catch(() => "")).includes("parse(q, 10)"));
  const link = agent.locator("a", { hasText: "documented" });
  check(S, "an agent's link opens in a new tab", (await link.getAttribute("href")) === "https://example.com/docs" && (await link.getAttribute("target")) === "_blank");
  check(S, "...but a javascript: one is no link at all", (await agent.locator('a[href^="javascript"]').count()) === 0 && (await agent.locator(".md-link-refused", { hasText: "this" }).count()) === 1);
  check(S, "...raw html is html, as on GitHub", (await agent.locator("b", { hasText: "raw html" }).count()) === 1);
  check(S, "...its table is a table", (await agent.locator("table td", { hasText: "the base" }).count()) === 1);
  const story = agent.locator("details", { has: page.locator("summary", { hasText: "the long story" }) });
  const folded = !(await story.evaluate((node) => node.open));
  await story.locator("summary").click();
  check(S, "...a <details> in it is folded, and opens", folded && (await story.evaluate((node) => node.open)) && (await story.innerText()).includes("it was always ten"));
  const unsafe = await agent.evaluate((node) => ({
    ran: window.__mdRan === true,
    scripts: node.querySelectorAll("script").length,
    handlers: [...node.querySelectorAll("*")].filter((child) => [...child.attributes].some((attribute) => attribute.name.startsWith("on"))).length,
    rawLink: node.querySelectorAll('a[href^="javascript"]').length,
  }));
  check(S, "...but sanitised: no script runs or stays, no handler, a raw javascript: link no link", !unsafe.ran && unsafe.scripts === 0 && unsafe.handlers === 0 && unsafe.rawLink === 0 && (await agent.locator(".md-link-refused", { hasText: "raw link" }).count()) === 1, JSON.stringify(unsafe));
  check(S, "...and a task list's boxes show, not the reader's to tick", (await agent.locator('li input[type="checkbox"]:checked:disabled').count()) === 1 && (await agent.locator('li input[type="checkbox"]:disabled').count()) === 2);
  const mine = await page.locator(".note-from-reviewer .note-text").first().innerText().catch(() => "");
  check(S, "the reviewer's own note shows as typed", mine === "why *this* and **not** `that`?", mine);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- R: an edit a note asks for goes where the reviewer's own would ---------- */
const scenarioR = async () => {
  const S = "R";
  const repo = fresh("repo-r");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const nine = (prefix, change = {}) => Array.from({ length: 9 }, (_, index) => change[index + 1] ?? `${prefix}${index + 1}`).join("\n") + "\n";
  write(repo, { "x.ts": nine("x"), "gone.ts": "export const gone = 1;\n", "old.ts": nine("old") });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "x.ts": nine("x", { 2: "x2 first" }) });
  sh("git commit -qam first", repo);
  const first = git("rev-parse HEAD");
  write(repo, { "x.ts": nine("x", { 2: "x2 first", 8: "x8 second" }) });
  sh("git commit -qam second", repo);
  const second = git("rev-parse HEAD");
  sh("git checkout -q main", repo);
  const id = `r-${Date.now()}`;
  const { html } = build(repo, "r", { meta: { title: "R" }, groups: [{ title: "x", items: [{ path: "x.ts", status: "M" }] }] }, `--mode pr --base main --head feature --id ${id}`);
  const notesFile = join(ROOT, id, "notes.json");
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const held = (anchor) => keptEdits(repo, "feature", anchor);
  const shOk = (cmd) => {
    try {
      return { ok: true, out: sh(cmd, repo) };
    } catch (error) {
      return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  };
  /** writes a note the way a reviewer does: Alt+N on a line, type, Send */
  const writeNote = async (key, line, text) => {
    const path = key.slice(key.lastIndexOf(":") + 1);
    const toggle = page.locator(`.row[data-path="${path}"] .diff-toggle`).first();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await until(() => model(page, "modified", key));
    await page.evaluate(
      ([key, line]) => {
        const editor = window.monaco.editor.getEditors().find((candidate) => decodeURIComponent(candidate.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${key}`);
        editor.setPosition({ lineNumber: line, column: 1 });
        editor.focus();
      },
      [key, line],
    );
    await page.keyboard.press("Alt+KeyN");
    // the new note's own box takes the focus - an open thread elsewhere has
    // a reply box too, so it is found by focus, not by position
    // (monaco's own input is a textarea too - this is the one in a note zone)
    await until(() => page.evaluate(() => document.activeElement?.closest(".note-zone") != null && document.activeElement.tagName === "TEXTAREA"));
    await page.keyboard.type(text);
    await page.keyboard.press("ControlOrMeta+Enter");
    await sleep(1200);
  };

  // a watching agent hears of the note, with what was being read and how to act
  const watcher = spawn(process.execPath, [`${SKILL}/awaitNotes.ts`, "--notes", notesFile, "--once", "--timeout", "60"], { stdio: ["ignore", "pipe", "pipe"] });
  let heard = "";
  watcher.stdout.on("data", (chunk) => (heard += chunk));
  await sleep(1500);

  await until(async () => (await page.locator(".commit-bar .commit-step").count()) >= 3);
  await page.locator(".commit-bar .commit-step", { hasText: first.slice(0, 7) }).click();
  await sleep(1500);
  await writeNote(`${first}:x.ts`, 4, "make x4 say hello");
  const written = JSON.parse(readFileSync(notesFile, "utf8"))["x.ts"]?.[0]?.messages?.[0];
  check(S, "a note records the commit it was written reading", written?.commit === first, JSON.stringify(written));
  await until(() => heard.includes("new review note"));
  check(S, "the agent is told what the note was reading", heard.includes(`(reading ${first.slice(0, 9)})`), heard.split("\n").slice(0, 3).join(" / "));
  check(S, "...and how to put the checkout where the edit belongs", heard.includes(`git checkout --detach ${first}`), heard.split("\n").slice(1, 3).join(" / "));
  check(S, "...and that it edits with its usual tools, not a special one", heard.includes("usual tools") && !heard.includes("held.ts"), heard);
  watcher.kill();

  // the agent makes it the ordinary way: checks the commit out, edits, deletes, renames
  const went = shOk(`git checkout -q --detach ${first}`);
  check(S, "the agent can check the note's commit out", went.ok, went.out);
  writeFileSync(join(repo, "x.ts"), nine("x", { 2: "x2 first", 4: "x4 hello" }));
  rmSync(join(repo, "gone.ts"));
  sh("git mv old.ts renamed.ts", repo);
  const folded = await until(() => (held() !== "" && sh("git status --porcelain", repo).trim() === "" ? true : undefined), 15_000);
  check(S, "the server folds the checkout's edits into the PR's review edits commit after that commit", folded === true && git(`rev-parse ${held()}^`) === first, sh("git status --porcelain", repo));
  check(S, "...named review edits", git(`log -1 --format=%s ${held()}`) === "review edits");
  check(S, "...holding the edit", git(`show ${held()}:x.ts`) === nine("x", { 2: "x2 first", 4: "x4 hello" }).trimEnd());
  check(S, "...and the deletion", shOk(`git cat-file -e ${held()}:gone.ts`).ok === false);
  check(S, "...and the rename", git(`show ${held()}:renamed.ts`) === nine("old").trimEnd() && shOk(`git cat-file -e ${held()}:old.ts`).ok === false);
  check(S, "...with the checkout on it, detached", git("rev-parse HEAD") === held() && shOk("git symbolic-ref -q HEAD").ok === false);
  check(S, "...moving no branch", git("rev-parse feature") === second);
  const shown = await until(async () => (await page.locator(".commit-bar .commit-step", { hasText: "review edits" }).count()) === 1, 15_000);
  check(S, "...and the reviewer sees the review edits on the commit bar", shown === true);
  const pointed = await until(async () => ((await page.locator(".commit-bar .commit-step", { hasText: "review edits" }).locator(".head-pointer").count()) === 1 ? true : undefined));
  check(S, "...wearing the HEAD pointer", pointed === true);
  const renamedShown = await until(async () => ((await page.locator(".held-what").innerText().catch(() => "")).includes("3 files") ? true : undefined));
  check(S, "...a rename counted once", renamedShown === true, await page.locator(".held-what").innerText().catch(() => ""));
  // the agent's checkout reloaded the page: back to the note's row
  await page.locator(".commit-bar .commit-step", { hasText: first.slice(0, 7) }).click().catch(() => {});
  await sleep(1000);
  const xToggle = page.locator(`.row[data-path="x.ts"] .diff-toggle`).first();
  if ((await xToggle.getAttribute("aria-expanded").catch(() => null)) !== "true") await xToggle.click();
  const rowNow = await until(async () => ((await model(page, "modified", `${first}:x.ts`))?.includes("x4 hello") ? true : undefined));
  check(S, "...and in the row the note is on", rowNow === true);

  // the agent's reply names the files it edited, each a link to it where the edit landed
  const replyTs = (args) => execFileSync(process.execPath, [`${SKILL}/reply.ts`, "--notes", notesFile, "--html", html, "--repo", repo, ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" });
  replyTs(["--path", "x.ts", "--line", "4", "--text", "x4 says hello now", "--edited", "x.ts"]);
  const answer = JSON.parse(readFileSync(notesFile, "utf8"))["x.ts"].find((note) => note.line === 4).messages.at(-1).text;
  check(S, "a reply naming edited files lists each as a link to it in the held edits", answer.includes("**Edited**") && answer.includes("[`x.ts`](?review=") && answer.includes(`commit=held%3A${first}%3Afeature&file=x.ts`), answer);
  const fileLink = page.locator(".note-zone .md-file-link", { hasText: "x.ts" });
  const linked = await until(async () => ((await fileLink.count()) > 0 ? true : undefined));
  check(S, "...which the page shows as a link to the file in the review", linked === true);
  await page.evaluate(() => (window.__beforeLink = true));
  await fileLink.first().click();
  const landed = await until(async () => ((await page.locator(".commit-bar .commit-step.is-current", { hasText: "review edits" }).count()) === 1 ? true : undefined));
  check(S, "...and following it reads the file on the held edits' stop", landed === true && new URL(page.url()).searchParams.get("commit") === `held:${first}:feature` && new URL(page.url()).searchParams.get("file") === "x.ts", page.url());
  check(S, "...in place, without reloading the page", await page.evaluate(() => window.__beforeLink === true));

  // a note on another commit is acted on there too: each commit's edits are its own
  await page.locator(".commit-bar .commit-step", { hasText: second.slice(0, 7) }).click();
  await sleep(1500);
  await writeNote(`${second}:x.ts`, 8, "and x8 too");
  const beforeOther = held(first);
  sh(`git checkout -q --detach ${second}`, repo);
  writeFileSync(join(repo, "x.ts"), nine("x", { 2: "x2 first", 8: "x8 too" }));
  const otherKept = await until(() => held(second) || undefined, 8_000);
  check(S, "edits made on another commit's checkout are kept as that commit's own, the first commit's untouched", otherKept !== undefined && git(`show ${otherKept}:x.ts`).includes("x8 too") && held(first) === beforeOther, `${held()} | ${sh("git status --porcelain", repo)}`);
  sh(`git checkout -q --force feature`, repo);

  // the checked-out PR read whole: the edit is the disk's
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(1500);
  await writeNote("x.ts", 2, "and x2 on disk");
  replyTs(["--path", "x.ts", "--line", "2", "--text", "done", "--edited", "x.ts", "--edited", "y.ts"]);
  const diskAnswer = JSON.parse(readFileSync(notesFile, "utf8"))["x.ts"].find((note) => note.line === 2).messages.at(-1).text;
  check(S, "an edit made on disk is linked to the PR read whole, one link per file", !diskAnswer.includes("held") && !diskAnswer.includes("commit=") && diskAnswer.includes("[`x.ts`](?review=") && diskAnswer.includes("file=y.ts"), diskAnswer);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};


/* ---- S: a tick is of the change, so it survives a rebase ------------------
   ticks are judged by what a diff changes - each hunk's lines out and in -
   not by hashes of the files: a branch rebased onto an upstream edit in
   lines it never touched (an import rewritten, a line next to its own edit),
   or a commit remade byte for byte, is still what was read. Only a change
   to the change itself marks a ticked file changed */
const scenarioS = async () => {
  const S = "S";
  const repo = fresh("repo-s");
  gitInit(repo);
  const body = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  write(repo, { "a.ts": `import { x } from "./x";\n${body}`, "b.ts": body, "x.ts": "export const x = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "v20 = 20", "v20 = 2000");
  swap(repo, "b.ts", "v3 = 3", "v3 = 300");
  sh("git commit -qam 'feature: a and b'", repo);
  swap(repo, "b.ts", "v25 = 25", "v25 = 2500");
  sh("git commit -qam 'feature: more b'", repo);
  const id = `s-${Date.now()}`;
  const { html } = build(
    repo,
    "s",
    { meta: { title: "S" }, groups: [{ title: "All", items: ["a.ts", "b.ts"].map((path) => ({ path, status: "M" })) }] },
    `--mode pr --base main --head feature --id ${id}`,
  );
  const server = await serve(repo, html);
  let { page, errors } = await open(server.port);
  const isTicked = (path) => page.locator(`.row[data-path="${path}"] input.tick`).isChecked();
  const changed = async (path) => (await rowInfo(page, path))?.chips.some((chip) => chip.startsWith("Changed since")) === true;
  const openCommit = async (label) => {
    const step = page.locator(".commit-bar .commit-step", { hasText: label }).first();
    if (await step.isDisabled()) return; // already the one being read
    await step.click();
    await page.waitForSelector(".row");
    await sleep(1500);
  };

  // read: both rows of the first commit, and the second commit's, then both
  // files over the whole PR - the commits first, as a file ticked whole is
  // ticked in each of its commits already, with no tick of their own
  await until(() => page.locator(".commit-bar .commit-step").count());
  await openCommit("feature: a and b");
  for (const path of ["a.ts", "b.ts"]) await page.locator(`.row[data-path="${path}"] input.tick`).check();
  await openCommit("feature: more b");
  await page.locator('.row[data-path="b.ts"] input.tick').check();
  await openCommit("all");
  for (const path of ["a.ts", "b.ts"]) await page.locator(`.row[data-path="${path}"] input.tick`).check();
  await sleep(1500);

  // upstream rewrites the import - a line the PR never touches - and a line
  // two away from the PR's own edit to b.ts, within its context; the branch
  // is rebased onto it, with no new edit of its own
  const upstream = join(ROOT, "repo-s-upstream");
  sh(`git worktree add -q ${upstream} main`, repo);
  swap(upstream, "a.ts", 'from "./x"', 'from "./x.ts"');
  swap(upstream, "b.ts", "v0 = 0", "v0 = 0 + 0");
  sh("git commit -qam 'upstream: imports with extensions'", upstream);
  const oldCommits = sh("git rev-list main..feature", repo).trim().split("\n");
  sh("git rebase -q main", repo);
  check(S, "(the rebase remade the branch's commits)", !oldCommits.includes(sh("git rev-parse HEAD", repo).trim()));
  const rebuilt = await takenIn(page, repo);
  check(S, "the rebase is taken into the open page", rebuilt === true);
  await sleep(4000);
  const stored = JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")).map((entry) => entry.key ?? entry);
  // what was read is the content read: kept as it was read, where it was
  // read - the rebased commits find it by what they change
  check(S, "what was read is kept as it was read through the rebase - none lost, none rewritten", stored.length === 3 && stored.every((key) => oldCommits.some((sha) => key.startsWith(sha))), JSON.stringify(stored));

  // whole PR: the rebase changed both files' before and after - their hashes
  // - but not what the PR does to them
  await openCommit("all");
  check(S, "a file whose untouched import was rewritten upstream stays ticked", await isTicked("a.ts"));
  check(S, "...and isn't marked changed", !(await changed("a.ts")), JSON.stringify((await rowInfo(page, "a.ts"))?.chips));
  check(S, "a file edited upstream right beside the PR's own edit stays ticked", await isTicked("b.ts"));
  check(S, "...and isn't marked changed", !(await changed("b.ts")), JSON.stringify((await rowInfo(page, "b.ts"))?.chips));

  // commit by commit: each commit is a new sha now, its rows' ticks still hold
  await openCommit("feature: a and b");
  check(S, "a rebased commit's rows stay ticked", (await isTicked("a.ts")) && (await isTicked("b.ts")));
  check(S, "...unmarked", !(await changed("a.ts")) && !(await changed("b.ts")));
  await openCommit("feature: more b");
  check(S, "the next commit's row too", (await isTicked("b.ts")) && !(await changed("b.ts")));

  // a commit remade byte for byte - a new hash, the same content
  const before = sh("git rev-parse HEAD", repo).trim();
  sh("git commit -q --amend --no-edit --date='2001-01-01T00:00:00'", repo);
  check(S, "(the amend made a new commit)", sh("git rev-parse HEAD", repo).trim() !== before);
  const rebuiltAgain = (await takenIn(page, repo)) === true && (await until(async () => ((await page.locator(".commit-bar .commit-step", { hasText: "feature: more b" }).count()) > 0 ? true : undefined), 30_000)) === true;
  await sleep(4000);
  await openCommit("feature: more b");
  const storedAgain = JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")).map((entry) => entry.key ?? entry);
  check(S, "a commit amended with nothing changed keeps its row's tick", rebuiltAgain === true && (await isTicked("b.ts")) && !(await changed("b.ts")) && storedAgain.length === 3 && !storedAgain.some((key) => key.startsWith(before.slice(0, 7))), JSON.stringify(storedAgain));

  // and a real change to what the PR does still says so - ticked, marked
  await openCommit("all");
  swap(repo, "b.ts", "v3 = 300", "v3 = 301");
  const marked = await until(() => changed("b.ts"));
  check(S, "a change to the PR's own edit marks the file changed since ticked", marked === true);
  check(S, "...still ticked, its box half", (await tickBoxOf(page, "b.ts")) === "half", await tickBoxOf(page, "b.ts"));
  check(S, "...while the file whose change is the same stays unmarked", !(await changed("a.ts")));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};


/* ---- T: what a ticked file changed, bubbles out of sight, long files ------
   a ticked file changing again marks each hunk of its diff read or new; a
   comment out of sight - on a ticked file's pill, in a folded chapter, on
   another commit - still shows as a speech bubble; an editor grows as its
   unchanged stretches unfold; and a file too long to embed can be shown
   anyway */
const scenarioT = async () => {
  const S = "T";
  const repo = fresh("repo-t");
  gitInit(repo);
  const lines = (name, n) => Array.from({ length: n }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
  write(repo, { "a.ts": lines("v", 60), "b.ts": "const b = 1;\n", "c.ts": "const c = 1;\n", "big.ts": lines("w", 80) });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "a.ts", "v5 = 5", "v5 = 500");
  swap(repo, "a.ts", "v50 = 50", "v50 = 5000");
  swap(repo, "b.ts", "b = 1", "b = 2");
  sh("git commit -qam 'first: a and b'", repo);
  swap(repo, "c.ts", "c = 1", "c = 2");
  swap(repo, "big.ts", "w3 = 3", "w3 = 300");
  sh("git commit -qam 'second: c and big'", repo);
  const id = `t-${Date.now()}`;
  const { html } = build(
    repo,
    "t",
    {
      meta: { title: "T" },
      groups: [
        { title: "Edits", items: ["a.ts", "b.ts"].map((path) => ({ path, status: "M" })) },
        { title: "More", items: ["c.ts", "big.ts"].map((path) => ({ path, status: "M" })) },
      ],
    },
    `--mode pr --base main --head feature --max-side-lines 70 --id ${id}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const row = (path) => page.locator(`.row[data-path="${path}"]`);

  // a file too long to embed: shown anyway, from the server
  await row("big.ts").locator(".diff-toggle").click();
  const button = row("big.ts").locator(".show-anyway");
  check(S, "a file too long to embed offers to show it anyway", await button.waitFor().then(() => true, () => false));
  await button.click();
  const bigAfter = await until(() => model(page, "modified", "big.ts"));
  check(S, "...and shows it, whole", bigAfter === readFileSync(join(repo, "big.ts"), "utf8"), String(bigAfter?.length));
  check(S, "...with its before side", (await model(page, "original", "big.ts")) === sh("git show main:big.ts", repo));
  check(S, "...editable like any other", (await rowInfo(page, "big.ts"))?.hint?.startsWith("editable") === true, (await rowInfo(page, "big.ts"))?.hint);

  // unfolding an unchanged stretch grows the editor, rather than scrolling
  // the whole file inside a box the height of the folded one
  await openDiff(page, "a.ts");
  await sleep(1000);
  const heightOf = () => row("a.ts").locator(".diff-monaco").evaluate((node) => node.getBoundingClientRect().height);
  const folded = await heightOf();
  await row("a.ts").locator('.diff-hidden-lines a[title="Show Unchanged Region"]').first().click();
  const grown = await until(async () => {
    const now = await heightOf();
    return now > folded + 200 ? now : undefined;
  }, 5000);
  check(S, "unfolding unchanged lines grows the editor to fit them", grown !== undefined, `${folded} → ${await heightOf()}`);
  await row("a.ts").locator('.diff-hidden-lines a[title="Show Unchanged Region"]').first().click().catch(() => {});

  // a ticked file changing again: each hunk says whether it was read
  await row("a.ts").locator("input.tick").check();
  await sleep(1500);
  swap(repo, "a.ts", "v50 = 5000", "v50 = 5001");
  const marked = await until(async () => (await rowInfo(page, "a.ts"))?.chips.some((chip) => chip.startsWith("Changed since ticked")));
  check(S, "a ticked file that changes again stays ticked, marked, its box half", marked === true && (await tickBoxOf(page, "a.ts")) === "half", await tickBoxOf(page, "a.ts"));
  const labels = await until(async () => {
    const now = await row("a.ts").locator(".tick-label").evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    return now.length === 2 ? now : undefined;
  });
  check(S, "the hunk read is marked previously ticked, the one changed since so", JSON.stringify(labels) === '["previously ticked","changes since ticked"]', JSON.stringify(labels));
  check(S, "...its gutter too, hunk by hunk", (await row("a.ts").locator(".tick-edge-prev").count()) >= 1 && (await row("a.ts").locator(".tick-edge-since").count()) >= 1);
  check(S, "in the sidebar it is half read, a whole row again rather than a pill", (await page.locator(".tree-file.is-changed:not(.is-ticked)").count()) === 1);

  // comments out of sight
  const first = sh("git rev-parse feature~1", repo).trim();
  putNotes(id, { "b.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why 2?", commit: first }] }] });
  // reading the last of a chapter folds it in the sidebar: its comment shows
  // on the chapter instead
  await row("b.ts").locator("input.tick").check();
  const sideChapter = page.locator(".tree-group", { hasText: "Edits" }).locator(".tree-group-head");
  const chapterBubble = await until(() => sideChapter.locator(".note-bubble.is-from-you").count());
  check(S, "a chapter read to the end folds in the sidebar, showing its files' comments as a bubble", chapterBubble === 1);
  check(S, "...and the chapter without comments shows none", (await page.locator(".tree-group", { hasText: "More" }).locator(".tree-group-head .note-bubble").count()) === 0);
  await sideChapter.locator(".caret").click();
  await sleep(300);
  check(S, "unfolded, the chapter still carries its files' bubble", (await sideChapter.locator(".note-bubble.is-from-you").count()) === 1);
  // a question still open on it: a whole row, still ticked, not a pill
  const openRow = page.locator(".tree-file", { has: page.locator(".note-bubble.is-from-you") });
  check(
    S,
    "...and the ticked file shows it, a whole row while its question is open",
    (await openRow.count()) === 1 && !(await openRow.evaluate((node) => node.classList.contains("is-ticked"))) && (await openRow.locator("input.tick").isChecked()),
  );
  check(S, "...as does its folded row", (await row("b.ts").locator(".row-head .note-bubble").count()) === 1);
  const commitBubble = await until(() => page.locator(".commit-bar .commit-step", { hasText: "first: a and b" }).locator(".note-bubble.is-from-you").count());
  check(S, "the commit the comment was written on shows a bubble on its pill", commitBubble === 1);
  check(S, "...and the other commit doesn't", (await page.locator(".commit-bar .commit-step", { hasText: "second: c and big" }).locator(".note-bubble").count()) === 0);
  const mainChapter = page.locator(".group", { hasText: "Edits" }).first().locator(".group-head");
  await mainChapter.locator(".caret").click();
  await sleep(300);
  check(S, "a folded chapter in the reading order shows a bubble too", (await mainChapter.locator(".note-bubble").count()) === 1);
  // answered: the commit's pill has nothing waiting any more
  putNotes(id, { "b.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why 2?", commit: first }, { from: "agent", text: "it was asked for" }] }] });
  const commitStep = page.locator(".commit-bar .commit-step", { hasText: "first: a and b" });
  const cleared = await until(async () => (await commitStep.locator(".note-bubble.is-resolved").count()) === 1 && (await commitStep.locator(".note-bubble").count()) === 1);
  check(S, "once answered, the commit's pill's bubble turns grey, resolved", cleared === true);
  check(S, "...and so does the file's pill", (await page.locator(".tree-file.is-ticked .note-bubble.is-resolved").count()) === 1);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};


/* ---- U: the stack as it is here, pushed or not ----------------------------
   a stack is read from its local branches by default - resolved from the
   gh stack this checkout is on, and each PR's head read from its branch
   here even when it has a PR number - and a PR whose branch has commits its
   remote doesn't is labelled "unpushed", live: a push clears it, a commit
   brings it back. A comment waiting on another PR shows on its pill */
const scenarioU = async () => {
  const S = "U";
  const repo = join(ROOT, "repo-u");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);

  // the local stack is the default, and a branch of it resolves as it
  const bare = JSON.parse(sh(`node ${SKILL}/resolveStack.ts`, repo));
  check(S, "resolveStack with nothing named is the local gh stack", bare.entries?.map((entry) => entry.head).join(" ") === "auth api ui" && JSON.stringify(bare.resolvedWith) === '["--stack"]', JSON.stringify(bare.resolvedWith));
  const named = JSON.parse(sh(`node ${SKILL}/resolveStack.ts ui`, repo));
  check(S, "...and a branch of it resolves as that stack, without asking the forge", named.entries?.length === 3 && named.current === "ui" && JSON.stringify(named.resolvedWith) === '["--stack"]', JSON.stringify(named));

  // PR numbers for branches that exist here, and a remote with no PRs on it
  // at all: each layer is still read from its branch here
  const remote = join(ROOT, "repo-u-remote.git");
  rmSync(remote, { recursive: true, force: true });
  sh(`git init -q --bare ${remote} && git remote add origin ${remote} && git push -q origin main`, repo);
  const dir = fresh("stack-u");
  const entry = (head, base, number) => ({ key: String(number), label: `#${number}`, number, title: head, url: `https://example.invalid/pull/${number}`, base, head });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "2", entries: [entry("auth", "main", 1), entry("api", "auth", 2), entry("ui", "api", 3)] }));
  for (const [key, base, head] of [["1", "main", "auth"], ["2", "auth", "api"]]) {
    const listed = sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t"));
    writeFileSync(join(dir, `${key}.groups.json`), JSON.stringify({ meta: { title: head }, groups: [{ title: head, items: listed.map(([status, path]) => ({ path, status: status.charAt(0) })) }] }));
  }
  const html = join(ROOT, "u.html");
  let built = true;
  try {
    sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  } catch {
    built = false;
  }
  check(S, "a stack of PRs whose branches are here builds from them, with nothing fetched", built);
  if (!built) return;
  const reviews = shellOf(html).filter((review) => review.aggregate !== true);
  check(S, "...each read from its local branch", reviews.every((review) => review.local === true), JSON.stringify(reviews.map((review) => review.local)));
  check(S, "...and none of them pushed", reviews.every((review) => review.unpushed === true));
  const unwritten = reviews.find((review) => review.key === "3");
  check(S, "a PR nobody has written a reading order for is in the page anyway, in path order", unwritten?.block !== undefined && unwritten?.unordered === true, JSON.stringify(unwritten));

  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  const unpushed = async () =>
    Promise.all(["#1", "#2", "#3"].map(async (name) => (await step(name).locator(".stack-unpushed").count()) === 1));
  check(S, "every PR not pushed says so in the stack bar", (await unpushed()).every(Boolean), JSON.stringify(await unpushed()));
  check(
    S,
    "the label is inside the pill of the PR it is about",
    (await page.locator(".stack-unpushed").count()) === 3 && (await page.locator(".stack-pr-pill .stack-unpushed").count()) === 3,
  );
  const tipOf = (name) => step(name).locator(".stack-unpushed").getAttribute("title");
  check(S, "a branch never pushed is labelled so", (await step("#2").locator(".stack-unpushed").textContent())?.trim() === "never pushed");
  check(S, "...and hovering says so", /^api has never been pushed/.test((await tipOf("#2")) ?? ""), await tipOf("#2"));

  // the PR without a reading order: read here, not sent to the forge
  check(S, "...its pill opens it in the page, not on the forge", (await step("#3").locator("a.stack-pr").count()) === 0 && (await step("#3").locator("button.stack-pr").count()) === 1);
  check(S, "...and says no notes have been generated for it", (await step("#3").locator(".stack-pr-pill .stack-unordered").innerText().catch(() => "")) === "!generated notes", await step("#3").locator(".stack-pr-pill .stack-unordered").innerText().catch(() => "missing"));
  await step("#3").locator("button.stack-pr").click();
  const switched = await until(async () => (await page.locator(".stack-pr.is-current .stack-number").textContent())?.trim() === "#3");
  // the pill can show the switch a moment before the rows do
  const readable = await until(async () => (await page.locator(".row", { hasText: "src/ui/" }).count()) > 0, 10_000);
  check(S, "...where its files can be read", switched === true && readable === true, `${switched} ${JSON.stringify(await rowsOf(page))}`);

  sh("git push -q origin auth", repo);
  const pushed = await until(async () => JSON.stringify(await unpushed()) === "[false,true,true]");
  check(S, "pushing a PR's branch clears its label, live", pushed === true, JSON.stringify(await unpushed()));
  sh("git checkout -q auth && git commit -q --allow-empty -m 'one more' && git checkout -q api", repo);
  const ahead = await until(async () => JSON.stringify(await unpushed()) === "[true,true,true]", 20_000);
  check(S, "...and a commit on it since brings the label back", ahead === true, JSON.stringify(await unpushed()));
  check(S, "...which says how much isn't pushed, and when it last was", /1 commit here isn't on origin\/auth yet\.\nLast pushed from here .+\(/.test((await tipOf("#1")) ?? ""), await tipOf("#1"));
  sh("git push -q origin auth && git checkout -q auth && git commit -q --amend --allow-empty -m 'one more, amended' && git checkout -q api", repo);
  const amended = await until(async () => /amended or rebased since it was pushed/.test((await tipOf("#1")) ?? ""), 20_000);
  check(S, "...and an amend since the push says the push will replace what is there", amended === true, await tipOf("#1"));

  // a branch started from the trunk tracks it: that is not where it is pushed
  sh("git branch -q --set-upstream-to=origin/main api && git push -q origin api", repo);
  const tracking = await until(async () => (await unpushed())[1] === false, 20_000);
  check(S, "a branch tracking origin/main, pushed to its own name, isn't unpushed", tracking === true, JSON.stringify(await unpushed()));

  // a comment waiting on another PR shows on that PR's pill
  const other = reviews.find((review) => review.key === "1");
  putNotes(other.reviewId, { "src/auth/token.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why?" }] }] });
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  const bubble = await until(() => step("#1").locator(".note-bubble.is-from-you").count(), 20_000);
  check(S, "a PR with a comment on it shows a bubble on its pill", bubble === 1);
  check(S, "...and a PR without one doesn't", (await step("#3").locator(".note-bubble").count()) === 0);

  // a reading order written for #3 while it is open - read on one page, in
  // the bar of another - and the stack built again: neither says any more
  // that it has none
  await page.goto(`http://127.0.0.1:${server.port}/?review=3`);
  await page.waitForSelector(".row", { state: "attached" });
  const elsewhere = await open(server.port);
  await elsewhere.page.goto(`http://127.0.0.1:${server.port}/?review=2`);
  await elsewhere.page.waitForSelector(".row", { state: "attached" });
  const saysNone = async (on) => on.locator(".stack-step", { has: on.locator(".stack-number", { hasText: /^#3$/ }) }).locator(".stack-unordered").count();
  check(S, "(both pages say #3 has no notes yet)", (await saysNone(page)) === 1 && (await saysNone(elsewhere.page)) === 1, `${await saysNone(page)} ${await saysNone(elsewhere.page)}`);
  const uiFiles = sh(`${SKILL}/changedFiles.sh pr api ui`, repo).trim().split("\n").map((line) => line.split("\t"));
  writeFileSync(join(dir, "3.groups.json"), JSON.stringify({ meta: { title: "ui" }, groups: [{ title: "ui, as written", items: uiFiles.map(([status, path]) => ({ path, status: status.charAt(0), note: "written" })) }] }));
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const written = await until(async () => ((await page.locator(".group-title", { hasText: "ui, as written" }).count()) > 0 ? true : undefined), 20_000);
  check(S, "(the reading order written for the PR being read comes into its page)", written === true);
  const goneHere = await until(async () => ((await saysNone(page)) === 0 ? true : undefined), 10_000);
  check(S, "a PR given a reading order while it is being read no longer says it has no notes", goneHere === true, String(await saysNone(page)));
  const goneThere = await until(async () => ((await saysNone(elsewhere.page)) === 0 ? true : undefined), 10_000);
  check(S, "...nor does its pill on a page reading another PR", goneThere === true, String(await saysNone(elsewhere.page)));
  check(S, "no page errors", errors.length === 0 && elsewhere.errors.length === 0, [...errors, ...elsewhere.errors].slice(0, 3).join(" | "));
  await elsewhere.page.close();
  await page.close();
  server.stop();
};


/* ---- W: a PR's ticks are its own, across switches and stray ticks -------- */
const scenarioW = async () => {
  const S = "W";
  const repo = join(ROOT, "repo-w");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const dir = fresh("stack-w");
  writeFileSync(join(dir, "stack.json"), sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const filesOf = (base, head) =>
    sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t"));
  for (const [base, head] of [["main", "auth"], ["auth", "api"], ["api", "ui"]]) {
    writeFileSync(join(dir, `${head}.groups.json`), JSON.stringify({ meta: { title: head }, groups: [{ title: head, items: filesOf(base, head).map(([status, path]) => ({ path, status: status.charAt(0) })) }] }));
  }
  const html = join(ROOT, "w.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  const server = await serve(repo, html);
  const ticksOf = async (key) => ticksOnDisk(idOf[key]);
  const { page, errors } = await open(server.port);
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  const pillTicked = (name) => step(name).locator("input.tick").isChecked();

  // every file of auth read, then a poll for auth still on its way back as
  // the reader switches to api
  await step("auth").locator("input.tick").click();
  const authFiles = filesOf("main", "auth").map(([, path]) => path);
  const saved = await until(async () => (await ticksOf("auth")).length === authFiles.length);
  check(S, "(auth's files ticked from its pill)", saved === true, JSON.stringify(await ticksOf("auth")));
  const pieSaid = (name) => step(name).locator(".read-pie").getAttribute("aria-label", { timeout: 500 }).catch(() => null);
  const authDone = await until(async () => ((await step("auth").locator(".read-pie").count()) === 0 ? true : undefined), 8_000);
  check(S, "a PR read through has no pie in its pill", authDone === true, await pieSaid("auth"));
  const apiPie = await until(async () => {
    const said = await pieSaid("api");
    return /^0 of \d+ read$/.test(said ?? "") ? said : undefined;
  }, 8_000);
  check(S, "...and one not read yet has one, none of it read", apiPie !== undefined, await pieSaid("api"));
  await sleep(2_200);
  await step("api").locator("button.stack-pr").click();
  await sleep(4_000);
  await page.unroute(() => true);
  const apiTicks = await ticksOf("api");
  check(S, "a poll for the PR switched away from leaves the new PR's ticks alone", apiTicks.every((key) => !authFiles.includes(key)), JSON.stringify(apiTicks));
  check(S, "...and its pill unticked", (await pillTicked("api")) === false);

  // a ticks file holding a tick of a file the PR doesn't have (it left the
  // PR, or a bug put it there) still reads as every file ticked
  const uiFiles = filesOf("api", "ui").map(([, path]) => path);
  writeFileSync(join(ROOT, idOf.ui, "ticks.json"), JSON.stringify([...uiFiles, "src/not/in/this/pr.ts"]));
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  const siblingRead = await until(() => pillTicked("ui"), 10_000);
  check(S, "a PR whose every file is ticked shows as read, whatever else its ticks hold", siblingRead === true);
  await step("ui").locator("button.stack-pr").click();
  const activeRead = await until(async () => (await page.locator(".stack-pr.is-current .stack-number").textContent())?.trim() === "ui" && (await pillTicked("ui")), 10_000);
  check(S, "...and so does it when it is the one being read", activeRead === true);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- V: a PR amended outside the page, the PRs above it not rebased ------
   a stack served from its local branches follows them: an amend made in a
   terminal rebuilds the page, with no push - the amended PR shows what came
   into it - and the PRs above, still on its old head, say "not rebased", on
   their pills and on their commits. They keep reading only their own
   commits, measured from that old head. "Rebase upstack" finds the old head
   in git's reflog, and replays them */
const scenarioV = async () => {
  const S = "V";
  const repo = fresh("repo-v");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
    return git("rev-parse HEAD");
  };
  commit({ "README.md": "v\n" }, "trunk");
  sh("git checkout -qb one", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  commit({ "b.ts": "export const b = 1;\nexport const bb = 2;\n" }, "one: add b");
  sh("git checkout -qb two", repo);
  commit({ "b.ts": "export const b = 1;\nexport const bb = 22;\n" }, "two: change b");
  commit({ "c.ts": "export const c = 1;\n" }, "two: add c");
  sh("git checkout -qb three", repo);
  const three1 = commit({ "d.ts": "export const d = 1;\n" }, "three: add d");
  const three2 = commit({ "e.ts": "export const e = 1;\n" }, "three: add e");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-v");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one"), entry("three", "two")] }));
  const item = (path, status) => ({ path, status, note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "one", items: [item("a.ts", "A"), item("b.ts", "A")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: [item("b.ts", "M"), item("c.ts", "A")] }] }));
  writeFileSync(
    join(dir, "three.groups.json"),
    JSON.stringify({
      meta: { title: "three" },
      commits: [
        { ref: three1, groups: [{ title: "d", items: [item("d.ts", "A")] }] },
        { ref: three2, groups: [{ title: "e", items: [item("e.ts", "A")] }] },
      ],
    }),
  );
  const html = join(ROOT, "v.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const base = `http://127.0.0.1:${server.port}/`;
  const go = async (review) => {
    await page.goto(`${base}?review=${review}`);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
  };
  /** a button whose work moves the branches: done once it is no longer
      busy, true where the page wasn't loaded again for it */
  const press = async (locator) => {
    await page.evaluate(() => (window.__samePage = true));
    await locator.click();
    await sleep(300);
    await until(async () => ((await page.locator(".busy-button.is-busy").count().catch(() => 1)) === 0 ? true : undefined), 60_000);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    return page.evaluate(() => window.__samePage === true).catch(() => false);
  };
  const step = (key) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${key}$`) }) });
  const labelled = async () =>
    Promise.all(["one", "two", "three"].map(async (key) => (await step(key).locator(".stack-not-rebased").count()) === 1));
  check(S, "a stack on top of itself says nothing about rebasing", JSON.stringify(await labelled()) === "[false,false,false]", JSON.stringify(await labelled()));

  // review edits kept on the bottom PR's last commit, made from the page
  const oneTip = git("rev-parse one");
  await go("one");
  await openDiff(page, "b.ts");
  await page.evaluate(() => {
    const editor = window.monaco.editor
      .getEditors()
      .find((candidate) => decodeURIComponent(candidate.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/b.ts");
    const content = editor.getModel();
    editor.setPosition({ lineNumber: content.getLineCount(), column: content.getLineMaxColumn(content.getLineCount()) });
    editor.focus();
  });
  await page.keyboard.type("\nexport const kept = 3;");
  const keptAt = await until(() => keptEdits(repo, "one", oneTip) || undefined);
  check(S, "an edit to a PR not checked out is kept as its review edits", keptAt !== undefined && git(`rev-parse ${keptAt}^`) === oneTip, keptEdits(repo, "one"));
  await sleep(1500);

  // the bottom PR amended in a terminal - in a worktree of its own, so the
  // served checkout stays where it is - with a new file in it
  const outside = join(ROOT, "repo-v-outside");
  rmSync(outside, { recursive: true, force: true });
  sh(`git worktree add -q ${outside} one`, repo);
  write(outside, { "a.ts": "export const a = 11;\n", "one-new.ts": "export const fresh = true;\n" });
  sh("git add -A && git commit -q --amend --no-edit", outside);
  const amendedAt = Date.now();
  const amendedTip = git("rev-parse one");
  // the kept edits move onto what the commit became, as soon as it is
  const carried = await until(() => {
    const at = keptEdits(repo, "one", amendedTip);
    return at !== "" && git(`rev-parse ${at}^`) === amendedTip && keptEdits(repo, "one", oneTip) === "" ? Date.now() - amendedAt : undefined;
  }, 10_000);
  check(S, "a rewrite in a terminal carries kept edits onto the new commit within a second", carried !== undefined && carried < 1_000, `${carried}ms | ${keptEdits(repo, "one")}`);
  check(S, "...the edits as they were", git(`show ${keptEdits(repo, "one", amendedTip) || "HEAD"}:b.ts`).includes("kept = 3"));
  const stranded = await until(async () => ((await page.locator(".held-row").count()) === 1 && (await page.locator(".held-row.is-stranded").count()) === 0 ? true : undefined), 5_000);
  check(S, "...and the page never shows them left behind on the old commit", stranded === true && !(await page.locator(".held-bar").innerText().catch(() => "")).includes("older version"), (await page.locator(".held-bar").innerText().catch(() => "")).replace(/\s+/g, " "));
  sh(`git worktree remove --force ${outside}`, repo);

  const seen = await until(async () => JSON.stringify(await labelled()) === "[false,true,true]", 30_000);
  check(S, "the PRs above an amended PR say they are not rebased", seen === true, JSON.stringify(await labelled()));
  check(S, "...and are offered a rebase upstack", (await page.locator(".stack-restack").innerText().catch(() => "")) === "Rebase 2 upstack");

  // the page rebuilt for the amend, with nothing pushed anywhere
  await go("one");
  const fresh1 = await until(async () => ((await rowsOf(page)).includes("one-new.ts") ? true : undefined), 30_000);
  check(S, "a file the amend brought into the PR shows, with no push", fresh1 === true, JSON.stringify(await rowsOf(page)));
  await openDiff(page, "a.ts");
  const amended = await until(async () => (await model(page, "modified", "a.ts"))?.includes("a = 11"), 45_000);
  check(S, "...and the amended file reads as amended", amended === true, `${await model(page, "modified", "a.ts")} | ${server.log().split("\n").filter((line) => !line.includes(" GET ") && !line.includes(" POST ")).slice(-8).join(" / ")}`);

  // a PR not rebased still reads only its own change, from the old head
  await go("two");
  const twoRows = await rowsOf(page);
  check(S, "a PR not rebased reads only its own files, not the amended PR's", !twoRows.includes("a.ts") && !twoRows.includes("one-new.ts"), JSON.stringify(twoRows));
  await openDiff(page, "b.ts");
  const twoBefore = await until(() => model(page, "original", "b.ts"));
  check(S, "...measured from the head it still sits on", twoBefore?.includes("bb = 2;") === true, twoBefore);

  // its commits: each of a PR not rebased says so
  await go("three");
  const commitLabels = await page.locator(".commit-bar .commit-step").evaluateAll((nodes) =>
    nodes.filter((node) => node.querySelector(".commit-subject") !== null).map((node) => node.querySelector(".commit-not-rebased") !== null),
  );
  check(S, "each commit of a PR not rebased says so too", commitLabels.length === 2 && commitLabels.every(Boolean), JSON.stringify(commitLabels));

  // rebase upstack: the old head found in the reflog, as nothing recorded it
  const inPlace = await press(page.locator(".stack-restack"));
  const onTop = (lower, upper) => sh(`git merge-base --is-ancestor ${lower} ${upper} && echo yes || echo no`, repo).trim() === "yes";
  check(S, "rebasing upstack after an amend made outside the page puts each PR back on the one below", onTop("one", "two") && onTop("two", "three"));
  check(S, "...taken in where the reader is, with no reload", inPlace === true);
  check(S, "...replaying only their own commits", git("rev-list --count one..two") === "2" && git("rev-list --count two..three") === "2");
  const cleared = await until(async () => JSON.stringify(await labelled()) === "[false,false,false]", 30_000);
  check(S, "...and nothing says not rebased any more", cleared === true, JSON.stringify(await labelled()));
  check(S, "...on the commits either", (await page.locator(".commit-not-rebased").count()) === 0);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- X: a moved branch reads again only the PRs it changed ---------------
   a stack built again keeps the page's review of every PR whose diff,
   reading order and options are what they were: an amend low in the stack,
   and the rebase that follows it, reads only the amended PR and "all" again.
   A kept review is the one a fresh build would make - even where a renamed
   name it calls gone from the branch comes back, below it, which it checks
   for. Served, nothing is built again at all: the server reads again only
   the PRs whose own diff the move changed, and their pills pulse while it
   does - the only sign of it */
const scenarioX = async () => {
  const S = "X";
  const repo = fresh("repo-x");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
  };
  commit({ "README.md": "x\n", "lib.ts": "export const oldName = 1;\nexport const use = oldName + 1;\n" }, "trunk");
  sh("git checkout -qb one", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  commit({ "b.ts": "export const b = 1;\n" }, "two: add b");
  sh("git checkout -qb three", repo);
  // a rename, and the old name gone from the branch: mechanical
  commit({ "lib.ts": "export const newName = 1;\nexport const use = newName + 1;\n", "c.ts": "export const c = 1;\n" }, "three: rename");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-x");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one"), entry("three", "two")] }));
  const item = (path, status) => ({ path, status, note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "one", items: [item("a.ts", "A")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: [item("b.ts", "A")] }] }));
  writeFileSync(join(dir, "three.groups.json"), JSON.stringify({ meta: { title: "three" }, groups: [{ title: "three", items: [item("lib.ts", "M"), item("c.ts", "A")] }] }));
  const html = join(ROOT, "x.html");
  const freshHtml = join(ROOT, "x-fresh.html");
  const buildX = (extra = "", out = html) => sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${out} --repo . ${extra}`, repo);
  const keptIn = (out) => out.split("\n").filter((line) => line.includes("kept, unchanged")).map((line) => line.split(/\s+/)[0]);
  /** every review's payload block, as written - the shell aside, which records when it was built */
  const payloadsOf = (file) =>
    Object.fromEntries(
      [...readFileSync(file, "utf8").matchAll(/<script type="application\/json" id="(review-[^"]+)">([\s\S]*?)<\/script>/g)].map(([, id, text]) => [id, text]),
    );
  const sameAsFresh = () => {
    // a build with no page to replace reads every PR
    rmSync(freshHtml, { force: true });
    buildX("", freshHtml);
    const kept = payloadsOf(html);
    const made = payloadsOf(freshHtml);
    const differ = Object.keys(made).filter((id) => kept[id] !== made[id]);
    return { same: Object.keys(kept).length === Object.keys(made).length && differ.length === 0, differ };
  };
  const mechanicalIn = (file, key) => JSON.parse(payloadsOf(file)[`review-${key}`] ?? "{}").mechanical ?? {};

  buildX();
  check(S, "a renamed name gone from the branch makes a mechanical change", mechanicalIn(html, "three")["lib.ts"]?.startsWith("rename") === true, JSON.stringify(mechanicalIn(html, "three")));
  const again = buildX();
  check(S, "building a stack again with nothing moved keeps every review", JSON.stringify(keptIn(again).sort()) === JSON.stringify(["all", "one", "three", "two"]), again);

  // the bottom PR amended, and the rest rebased onto it: only it and "all"
  // have a new diff
  const outside = join(ROOT, "repo-x-outside");
  const moveOne = (files) => {
    rmSync(outside, { recursive: true, force: true });
    sh(`git worktree add -q ${outside} three`, repo);
    sh("git checkout -q one", outside);
    const was = sh("git rev-parse one", outside).trim();
    write(outside, files);
    // the amended commit replaces the old one: only what is above it replays
    sh(`git add -A && git commit -q --amend --no-edit && git checkout -q three && git rebase -q --update-refs --onto one ${was}`, outside);
    sh(`git worktree remove --force ${outside}`, repo);
  };
  moveOne({ "a.ts": "export const a = 2;\n" });
  const rebuilt = buildX();
  check(S, "an amend low in the stack reads again only the amended PR and all", JSON.stringify(keptIn(rebuilt).sort()) === JSON.stringify(["three", "two"]), rebuilt);
  const asFresh = sameAsFresh();
  check(S, "...and every review it kept is the one a fresh build makes", asFresh.same, asFresh.differ.join(", "));

  // the old name comes back below the rename: the PR above's diff is just as
  // it was, but its rename is no longer one
  moveOne({ "back.ts": "export const again = oldName;\n" });
  const renamedBack = buildX();
  check(S, "a renamed name used again below the rename reads that PR again", !keptIn(renamedBack).includes("three") && keptIn(renamedBack).includes("two"), renamedBack);
  check(S, "...and its rename is no longer mechanical", mechanicalIn(html, "three")["lib.ts"] === undefined, JSON.stringify(mechanicalIn(html, "three")));
  const asFresh2 = sameAsFresh();
  check(S, "...the same as a fresh build", asFresh2.same, asFresh2.differ.join(", "));

  // served: nothing built again - an amend low in the stack reads again
  // only the amended PR and all, the PRs rebased onto it left untouched,
  // and only the amended PR's pill pulses meanwhile
  const builtAt = statSync(html).mtimeMs;
  const server = await serve(repo, html);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  const { page, errors } = await open(server.port);
  const frames = [];
  page.on("websocket", (socket) => socket.on("framereceived", (frame) => frames.push(String(frame.payload))));
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(2_000);
  await page.evaluate(() => {
    window.__notReloaded = true;
  });
  const pulsing = () =>
    page.locator(".stack-step .stack-pr-pill.is-updating").evaluateAll((nodes) => nodes.map((node) => node.querySelector(".stack-number")?.textContent?.trim()));
  const pulsed = new Set();
  let watching = true;
  const watch = (async () => {
    while (watching) {
      for (const label of await pulsing().catch(() => [])) pulsed.add(label);
      await sleep(100);
    }
  })();
  const mark = frames.length;
  moveOne({ "a.ts": "export const a = 3;\n", "one-new.ts": "export const n = 1;\n" });
  const twoNow = sh("git rev-parse two", repo).trim();
  const followed = await until(async () => ((await page.evaluate(() => document.documentElement.dataset.head)) === twoNow ? true : undefined), 20_000);
  check(S, "the PR being read is followed when the amend below rebases it", followed === true);
  const twoScope = (await liveState(server.port, [idOf.two], (live) => live.reviews[idOf.two]?.scope !== undefined))?.reviews[idOf.two]?.scope;
  check(
    S,
    "...and doesn't take the amended PR's files for its own",
    twoScope !== undefined && [...twoScope.live, ...twoScope.gone.map((path) => ({ path }))].every((file) => file.path !== "one-new.ts" && file.path !== "a.ts"),
    JSON.stringify(twoScope),
  );
  await sleep(2_500);
  watching = false;
  await watch;
  const rowOps = frames
    .slice(mark)
    .flatMap((frame) => {
      const message = JSON.parse(frame);
      return message.type === "diff" ? message.ops : [];
    })
    .filter((op) => op.path[0] === "reviews" && (op.path[2] === "rows" || op.path[2] === "chapters"));
  check(S, "a PR rebased onto an amended one, its own diff as it was, is left untouched", rowOps.length === 0 && (await page.evaluate(() => window.__notReloaded)) === true, JSON.stringify(rowOps.map((op) => op.path)));
  const moves = server.log().split("\n").filter((line) => line.includes(" moved "));
  const readAgain = moves.filter((line) => line.includes("reading again")).map((line) => line.trim().split(" ")[0]).sort();
  check(S, "an amend low in the stack reads again only the amended PR and all", JSON.stringify(readAgain) === '["all","one"]', moves.join(" / "));
  check(S, "...the amended PR's pill pulses while it does, and no other", JSON.stringify([...pulsed]) === '["one"]', JSON.stringify([...pulsed]));
  const said = await page.locator(".toast").allInnerTexts();
  check(S, "...and nothing on the page says so", !said.some((text) => /rebuil|moved/i.test(text)) && (await page.getByText(/rebuilding/i).count()) === 0, JSON.stringify(said));
  check(S, "...until it is done", (await pulsing()).length === 0);
  check(S, "nothing was built again", statSync(html).mtimeMs === builtAt && !/rebuil/i.test(server.log()));
  // the amended PR, read now: as its branch is
  await page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: /^one$/ }) }).locator("button.stack-pr").click();
  const aNow = await until(async () => {
    if ((await rowInfo(page, "a.ts")) === null) return undefined;
    await openDiff(page, "a.ts").catch(() => {});
    return (await model(page, "modified", "a.ts"))?.includes("a = 3") ? true : undefined;
  }, 20_000);
  check(S, "the amended PR, read after it moved, is read as its branch is now", aNow === true, await model(page, "modified", "a.ts"));
  const newIn = await until(async () => (await rowInfo(page, "one-new.ts")) ?? undefined, 10_000);
  check(S, "...its new file in it too", newIn !== undefined, JSON.stringify(await rowsOf(page)));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- Y: a stack's PRs are named by their branches -----------------------
   a PR's title is usually one of its commits' messages, and a layer nobody
   has pushed is given its newest commit's subject for one: the stack bar
   names each PR by its branch instead, with the forge's title on hover, and
   a PR read in path order is titled by its branch too */
const scenarioY = async () => {
  const S = "Y";
  const repo = fresh("repo-y");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
  };
  commit({ "README.md": "y\n" }, "trunk");
  sh("git checkout -qb sign-in-tokens", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "feat: tokens are signed");
  sh("git checkout -qb serve-routes", repo);
  commit({ "b.ts": "export const b = 1;\n" }, "feat: routes check the token");
  sh("git checkout -qb login-form", repo);
  commit({ "c/d.ts": "export const d = 1;\n" }, "feat: a login form");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-y");
  // as resolveStack.ts writes them: a PR has its number and forge title; a
  // layer with no PR is labelled by its branch and titled by its newest commit
  const entries = [
    { key: "1", label: "#1", number: 1, title: "feat: tokens are signed", url: "https://example.invalid/pull/1", base: "main", head: "sign-in-tokens" },
    { key: "serve-routes", label: "serve-routes", title: "feat: routes check the token", url: "", base: "sign-in-tokens", head: "serve-routes" },
    { key: "3", label: "#3", number: 3, title: "feat: a login form", url: "https://example.invalid/pull/3", base: "serve-routes", head: "login-form" },
  ];
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "1", entries }));
  const groups = (title, path) => JSON.stringify({ meta: { title }, groups: [{ title, items: [{ path, status: "A", note: "here" }] }] });
  writeFileSync(join(dir, "1.groups.json"), groups("Signing", "a.ts"));
  writeFileSync(join(dir, "serve-routes.groups.json"), groups("Routes", "b.ts"));
  const html = join(ROOT, "y.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);

  const pills = await page.locator(".stack-step .stack-pr").evaluateAll((nodes) =>
    nodes.map((node) => [node.querySelector(".stack-number")?.textContent.trim(), node.querySelector(".stack-title")?.textContent.trim() ?? null]),
  );
  check(
    S,
    "a PR of a stack is named by its branch, not its title",
    JSON.stringify(pills) === JSON.stringify([["#1", "sign-in-tokens"], ["serve-routes", null], ["#3", "login-form"]]),
    JSON.stringify(pills),
  );
  const bar = await page.locator(".stack-bar").innerText();
  check(S, "...and no commit's message is shown for one", !bar.includes("feat:"), bar.replace(/\s+/g, " "));
  const tipOf = (label) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${label}$`) }) }).locator(".stack-pr").getAttribute("title");
  const pushedTip = await tipOf("#1");
  check(S, "...with its title on the forge on hover", pushedTip?.startsWith("#1 sign-in-tokens\n“feat: tokens are signed”") === true, pushedTip);
  const localTip = await tipOf("serve-routes");
  check(S, "...and a PR with none says no commit's message in its place", localTip?.startsWith("serve-routes") === true && !localTip.includes("feat:"), localTip);

  await page.goto(`http://127.0.0.1:${server.port}/?review=3`);
  await page.waitForSelector(".row", { state: "attached" });
  const heading = (await page.locator("h1").first().textContent())?.trim();
  check(S, "a PR read in path order is titled by its branch", heading === "login-form", heading);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- Z: comment bubbles say whose turn it is ------------------------------
   every bubble in the page is one component: red and filled where a comment
   waits for the reader (an agent's finding nobody has answered, a question,
   a forge thread someone else spoke last on), yellow and filled where the
   reader spoke last, grey and hollow once resolved - a bubble for each state
   any of them is in. Hovering one lists its comments, file and first line.
   The same on a file in the sidebar, its row, and the PRs' pills */
const scenarioZ = async () => {
  const S = "Z";
  const repo = fresh("repo-z");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
  };
  commit({ "README.md": "z\n" }, "trunk");
  sh("git checkout -qb one", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  commit({ "b.ts": "export const b = 1;\nexport const bb = 2;\n", "c.ts": "export const c = 1;\n", "d.ts": "export const d = 1;\n" }, "two: add b, c, d");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-z");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one")] }));
  const item = (path) => ({ path, status: "A", note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "one", items: [item("a.ts")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: ["b.ts", "c.ts", "d.ts"].map(item) }] }));
  const html = join(ROOT, "z.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  await until(() => existsSync(join(ROOT, idOf.one, "token")));
  const postNotes = async (key, notes) => putNotes(idOf[key], notes);
  const agent = (text, more = {}) => ({ from: "agent", text, ...more });
  const reviewer = (text) => ({ from: "reviewer", text });
  await postNotes("two", {
    // an agent's finding nobody has answered, and a question answered
    "b.ts": [
      { line: 1, messages: [agent("🔎 **important** (review agent): `b` is the first line\nand this the second")] },
      { line: 2, messages: [reviewer("why bb?"), agent("it was asked for")] },
    ],
    "c.ts": [{ line: 1, messages: [reviewer("rename this?")] }],
    "d.ts": [{ line: 1, messages: [reviewer("is this right?"), agent("which do you want, 1 or 2?", { asking: true })] }],
  });
  await postNotes("one", { "a.ts": [{ line: 1, messages: [agent("a finding on one")] }] });
  // the PR's threads on the forge, as prComments.ts writes them
  const thread = (path, resolved, authors) => ({
    id: `t-${path}`, replyTo: 1, path, line: 1, side: "RIGHT", outdated: false, resolved, url: "https://example.invalid/t",
    comments: authors.map((author, index) => ({ author, body: `${author} says ${index}`, createdAt: "", url: "" })),
  });
  writeFileSync(
    join(ROOT, idOf.two, "github.json"),
    JSON.stringify({
      pr: 2, url: "https://example.invalid/pull/2", title: "two", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
      threads: [thread("b.ts", true, ["someone", "me"]), thread("c.ts", false, ["someone", "me"]), thread("d.ts", false, ["me", "someone"])],
      conversation: [], verdicts: [],
    }),
  );

  const { page, errors } = await open(server.port);
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });
  /** a place's bubbles, in order: "for-you:1 resolved:2" */
  const bubblesIn = (locator) =>
    locator.locator(".note-bubble").evaluateAll((nodes) =>
      nodes.map((node) => `${[...node.classList].find((name) => name.startsWith("is-"))?.slice(3)}:${node.textContent.trim()}`).join(" "),
    );
  const settled = await until(async () => (await bubblesIn(page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: /^one$/ }) }))) === "for-you:1", 20_000);
  const sidebar = Object.fromEntries(
    await Promise.all(["b.ts", "c.ts", "d.ts"].map(async (path) => [path, await bubblesIn(page.locator(`.tree-file:has-text("${path}")`).first())])),
  );
  check(S, "a file with comments in more than one state shows a bubble for each, most pressing first", sidebar["b.ts"] === "for-you:1 resolved:2", JSON.stringify(sidebar));
  check(S, "...an agent's finding nobody has answered waits for you, red", sidebar["b.ts"].startsWith("for-you:1"));
  check(S, "...where you spoke last is yellow, on the forge too", sidebar["c.ts"] === "from-you:2", JSON.stringify(sidebar));
  check(S, "...an agent's question, and a forge thread someone else spoke last on, wait for you", sidebar["d.ts"] === "for-you:2", JSON.stringify(sidebar));
  const rows = Object.fromEntries(
    await Promise.all(["b.ts", "c.ts", "d.ts"].map(async (path) => [path, await bubblesIn(page.locator(`.row[data-path="${path}"] .row-head`))])),
  );
  check(S, "a file's row shows the same bubbles as the sidebar", JSON.stringify(rows) === JSON.stringify(sidebar), JSON.stringify(rows));
  const pill = (key) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${key}$`) }) });
  check(S, "a PR's pill shows every one of its comments, by whose turn it is", (await bubblesIn(pill("two"))) === "for-you:3 from-you:2 resolved:2", await bubblesIn(pill("two")));
  check(S, "...and another PR's pill its own", settled === true, await bubblesIn(pill("one")));
  const tip = (await pill("two").locator(".note-bubble.is-for-you").getAttribute("title")) ?? "";
  check(
    S,
    "hovering a bubble lists each of its comments: file, line and first line",
    tip.startsWith("3 comments on this PR waiting for you") &&
      tip.includes("b.ts:1 - 🔎 important (review agent): b is the first line") &&
      !tip.includes("the second") &&
      tip.includes("d.ts:1 - which do you want, 1 or 2?") === false &&
      tip.includes("d.ts:1 - is this right?") &&
      tip.includes("d.ts:1 - me on GitHub: me says 0"),
    tip,
  );
  const icons = await page.locator(".tree-file:has-text('b.ts') .note-bubble").first().evaluate((node) => getComputedStyle(node, "::before").content);
  const hollow = await page.locator(".tree-file:has-text('b.ts') .note-bubble.is-resolved").evaluate((node) => getComputedStyle(node, "::before").content);
  check(S, "a resolved bubble is hollow, the others filled", icons !== hollow && icons !== "none" && hollow !== "none", `${icons} / ${hollow}`);
  const colours = await Promise.all(
    ["for-you", "from-you", "resolved"].map((state) => page.locator(`.stack-bar .note-bubble.is-${state}`).first().evaluate((node) => getComputedStyle(node).color)),
  );
  check(S, "...and each state is its own colour", new Set(colours).size === 3, JSON.stringify(colours));

  // closing a conversation: nothing more is wanted on it, wherever it's counted
  const dRow = page.locator('.row[data-path="d.ts"]');
  await openDiff(page, "d.ts");
  const close = dRow.locator(".note-zone button", { hasText: "Close conversation" });
  await close.waitFor({ timeout: 15_000 }).catch(() => {});
  await close.click();
  const closedBubbles = await until(async () => {
    const now = await bubblesIn(page.locator('.tree-file:has-text("d.ts")').first());
    return now === "for-you:1 resolved:1" ? now : undefined;
  }, 8000);
  check(S, "a closed conversation counts as resolved, though the agent asked last", closedBubbles !== undefined, await bubblesIn(page.locator('.tree-file:has-text("d.ts")').first()));
  check(S, "...on the PR's pill too", (await bubblesIn(pill("two"))) === "for-you:2 from-you:2 resolved:3", await bubblesIn(pill("two")));
  const stored = await until(() => {
    const notes = JSON.parse(readFileSync(join(ROOT, idOf.two, "notes.json"), "utf8"));
    return notes["d.ts"]?.[0]?.closedThrough === 2 ? notes : undefined;
  }, 5000);
  check(S, "...kept with the note", stored !== undefined);
  check(S, "...and notes.md tells the agent it's closed", readFileSync(join(ROOT, idOf.two, "notes.md"), "utf8").includes("- L1 (closed by the reviewer): is this right?"));
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  await openDiff(page, "d.ts");
  const reopen = await until(() => dRow.locator(".note-reopen").count(), 15_000);
  check(S, "...and stays closed through a reload", reopen === 1 && (await bubblesIn(page.locator('.tree-file:has-text("d.ts")').first())) === "for-you:1 resolved:1");
  // something said after the close is news: it opens again
  const answered = JSON.parse(readFileSync(join(ROOT, idOf.two, "notes.json"), "utf8"));
  answered["d.ts"][0].messages.push(agent("one more thing?", { asking: true }));
  await postNotes("two", answered);
  const reopened = await until(async () => (await bubblesIn(page.locator('.tree-file:has-text("d.ts")').first())) === "for-you:2", 8000);
  check(S, "a closed conversation the agent writes on again opens, waiting for you", reopened === true, await bubblesIn(page.locator('.tree-file:has-text("d.ts")').first()));
  check(S, "...its thread unfolded in the diff", (await until(() => dRow.locator(".note-zone button", { hasText: "Close conversation" }).count(), 5000)) === 1);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AA: a PR reads as read, or not, whichever PR is in view ─────────────
   A PR's pill in the stack bar counts its rows that are ticked. The PR in
   view counts the rows its page shows: the reading order's still in the
   change, and any the change gained since it was written. A PR out of view
   was counted against its reading order as written - so a PR read to the
   end showed as read only while it was the one selected. */
const scenarioAA = async () => {
  const S = "AA";
  const repo = fresh("repo-aa");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
  };
  commit({ "README.md": "aa\n" }, "trunk");
  sh("git checkout -qb one", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  commit({ "b.ts": "export const b = 1;\n", "c.ts": "export const c = 1;\n" }, "two: add b, c");
  sh("git checkout -q main", repo);

  const dir = fresh("stack-aa");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one")] }));
  const item = (path) => ({ path, status: "A", note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "one", items: [item("a.ts")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: ["b.ts", "c.ts"].map(item) }] }));
  const html = join(ROOT, "aa.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });

  // two moves on after its reading order was written: c.ts leaves it, e.ts joins
  sh("git checkout -q two && git rm -q c.ts && git commit -qm 'two: c goes'", repo);
  write(repo, { "e.ts": "export const e = 1;\n" });
  sh("git add e.ts && git commit -qm 'two: add e' && git checkout -q main", repo);
  const rowsInView = () => page.locator(".row").evaluateAll((nodes) => nodes.map((node) => node.dataset.path));
  const moved = await until(async () => JSON.stringify(await rowsInView()) === '["b.ts","e.ts"]', 30_000);
  check(S, "the PR in view shows the files it has now", moved === true, JSON.stringify(await rowsInView()));
  for (const path of ["b.ts", "e.ts"]) {
    await page.locator(`.row[data-path="${path}"] .row-head input.tick`).check();
  }
  await sleep(1500);
  const pill = (key) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${key}$`) }) });
  const boxOf = (key) => pill(key).locator("input.tick");
  const stateOf = (key) => boxOf(key).evaluate((node) => (node.checked ? "ticked" : node.indeterminate ? "partly" : "unticked"));
  check(S, "read to the end, its pill is ticked while it's in view", (await stateOf("two")) === "ticked", await stateOf("two"));

  await page.goto(`http://127.0.0.1:${server.port}/?review=one`);
  await page.waitForSelector(".row", { state: "attached" });
  const away = await until(async () => ((await stateOf("two")) === "ticked" ? true : undefined), 8000);
  check(S, "...and still ticked with another PR in view", away === true, await stateOf("two"));

  // ticking it from there ticks the files it has now, the joined one too
  await boxOf("two").uncheck();
  await sleep(800);
  await boxOf("two").check();
  await sleep(1500);
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });
  const all = await until(async () => {
    const ticked = await page.locator(".row .row-head input.tick").evaluateAll((nodes) => nodes.map((node) => node.checked));
    return ticked.length === 2 && ticked.every(Boolean) ? true : undefined;
  }, 15_000);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  const stored = readFileSync(join(ROOT, idOf.two, "ticks.json"), "utf8");
  check(S, "a PR ticked from another's view has every file it has now ticked", all === true && tickedOnDisk(idOf.two, "e.ts"), stored.replace(/\s+/g, ""));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AB: what changes under the page leaves the reader where they are ────
   A poll bringing a reply elsewhere, a chapter emptied by the change, the
   checkout switching branch: each changes only what it changes. The note
   being typed keeps its box and its focus, a Space typed as focus goes is
   never a tick, folded chapters stay folded, and the scroll stays put. */
const scenarioAB = async () => {
  const S = "AB";
  const repo = fresh("repo-ab");
  gitInit(repo);
  const lines = (name, n) => Array.from({ length: n }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
  write(repo, { "a.ts": lines("a", 40), "b.ts": lines("b", 40), "c.ts": lines("c", 40), "d.ts": lines("d", 40) });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  for (const name of ["a", "b", "c", "d"]) swap(repo, `${name}.ts`, `${name}5 = 5;`, `${name}5 = 500;`);
  sh("git commit -qam change", repo);
  const id = `ab-${Date.now()}`;
  const item = (path) => ({ path, status: "M" });
  const { html } = build(
    repo,
    "ab",
    { meta: { title: "AB" }, groups: [{ title: "First", items: [item("a.ts")] }, { title: "Second", items: [item("b.ts"), item("c.ts")] }, { title: "Third", items: [item("d.ts")] }] },
    `--mode pr --base main --head feature --id ${id}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.evaluate(() => (window.__samePage = true));
  const postNotes = async (notes) => putNotes(id, notes);
  const ticked = () => page.locator(".row input.tick:checked").count();
  const inNoteBox = () => page.evaluate(() => (document.activeElement?.closest(".note-zone") != null && document.activeElement.tagName === "TEXTAREA" ? document.activeElement.value : undefined));

  // 1. a note half typed, and a reply lands on another file
  await openDiff(page, "a.ts");
  await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts");
    editor.setPosition({ lineNumber: 3, column: 1 });
    editor.focus();
  });
  await page.keyboard.press("Alt+KeyN");
  await until(() => inNoteBox());
  await page.keyboard.type("half typed");
  await postNotes({ "b.ts": [{ line: 2, messages: [{ from: "reviewer", text: "why?" }, { from: "agent", text: "because" }] }] });
  await until(async () => (await page.locator('.tree-file:has-text("b.ts") .note-bubble').count()) > 0, 8000);
  await sleep(2500);
  check(S, "a note being typed keeps its box and the focus through a poll that brings a reply elsewhere", (await inNoteBox()) === "half typed", String(await inNoteBox()));
  await page.keyboard.type(" and more");
  check(S, "...so the next words, spaces and all, go on into it", (await inNoteBox()) === "half typed and more" && (await ticked()) === 0, `${await inNoteBox()} / ${await ticked()} ticked`);

  // 2. the focus going from under the typing: the next Space is still typing
  await page.keyboard.type("x");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("Space");
  check(S, "a Space typed just as a note's box loses the focus ticks nothing", (await ticked()) === 0, `${await ticked()} ticked`);
  await sleep(1700);
  await page.keyboard.press("Space");
  const spaceTicks = await until(async () => ((await ticked()) === 1 ? true : undefined), 3000);
  check(S, "...while a Space a moment after typing still ticks the file being read", spaceTicks === true);
  await untickAll(page);

  // 3. a chapter emptied by the change: the others stay folded as they were
  const readingChapter = (title) => page.locator(".group", { has: page.locator(".group-title", { hasText: title }) });
  await readingChapter("Third").locator(".group-head .caret").click();
  const sideChapter = (title) => page.locator(".tree-group-head", { hasText: title }).first();
  await sideChapter("Second").locator(".caret").click();
  await sleep(500);
  const sideOpen = (title) => sideChapter(title).evaluate((node) => node.closest("[aria-expanded]")?.getAttribute("aria-expanded"));
  const before = [await readingChapter("Third").evaluate((node) => node.classList.contains("is-open")), await sideOpen("Second")];
  write(repo, { "a.ts": lines("a", 40) });
  sh("git commit -qam 'a is back as it was'", repo);
  const emptied = await until(async () => ((await page.locator('.row[data-path="a.ts"]').count()) === 0 ? true : undefined), 30_000);
  check(S, "a chapter whose files all leave the change goes", emptied === true);
  await sleep(1500);
  const after = [await readingChapter("Third").evaluate((node) => node.classList.contains("is-open")), await sideOpen("Second")];
  check(S, "...and the chapters after it stay folded as they were, in the reading order and the sidebar", JSON.stringify(after) === JSON.stringify(before) && after[0] === false && after[1] === "false", `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
  check(S, "...and the chapter between stays open", await readingChapter("Second").evaluate((node) => node.classList.contains("is-open")));

  // 4. the checkout switching branch, under the page
  await openDiff(page, "b.ts");
  await page.evaluate(() => window.scrollTo(0, 300));
  await sleep(800);
  const scrolled = await page.evaluate(() => window.scrollY);
  const hint = async () => (await rowInfo(page, "b.ts"))?.hint ?? "";
  check(S, "checked out, the PR's rows save to disk", (await hint()).startsWith("editable — hover a line"), await hint());
  sh("git checkout -q main", repo);
  const away = await until(async () => ((await hint()).includes("review edits") ? true : undefined), 10_000);
  check(S, "the checkout switching away is taken in where the reader is: the rows now save into held edits", away === true, await hint());
  check(S, "...without the page loading again", await page.evaluate(() => window.__samePage === true));
  check(S, "...the scroll where it was", Math.abs((await page.evaluate(() => window.scrollY)) - scrolled) < 5, `${scrolled} → ${await page.evaluate(() => window.scrollY)}`);
  check(S, "...the folds as they were", JSON.stringify([await readingChapter("Third").evaluate((node) => node.classList.contains("is-open")), await sideOpen("Second")]) === JSON.stringify(after));
  check(S, "...and the row reading the branch's content", (await model(page, "modified", "b.ts"))?.includes("b5 = 500;") === true);
  sh("git checkout -q feature", repo);
  const back = await until(async () => ((await hint()).startsWith("editable — hover a line") ? true : undefined), 10_000);
  check(S, "...and switching back saves to disk again, still in place", back === true && (await page.evaluate(() => window.__samePage === true)), await hint());

  // 5. an edit not saved yet, which the switch sends somewhere else: taken
  // in place all the same, the edit kept, and saved where it goes now
  const refuse = (route) => route.abort();
  await page.route("**/save?*", refuse);
  await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/b.ts");
    editor.setPosition({ lineNumber: 1, column: 1 });
    editor.focus();
  });
  await page.keyboard.type("// unsaved\n");
  await sleep(1500);
  sh("git checkout -q main", repo);
  const movedOn = await until(async () => ((await hint()).includes("review edits") ? true : undefined), 10_000);
  check(S, "a switch that moves where an unsaved edit goes is taken in place, asking nothing", movedOn === true && (await page.evaluate(() => window.__samePage === true)) && !(await toasts(page)).some((text) => /reload/i.test(text)), JSON.stringify(await toasts(page)));
  check(S, "...keeping the edit", (await model(page, "modified", "b.ts"))?.startsWith("// unsaved") === true, JSON.stringify((await model(page, "modified", "b.ts"))?.slice(0, 20)));
  // the server answering again: the edit goes where its row saves now
  await page.unroute("**/save?*", refuse);
  const savedThere = await until(() => {
    const at = keptEdits(repo, "feature");
    return at !== "" && sh(`git show ${at.split(" ")[0]}:b.ts`, repo).startsWith("// unsaved") ? true : undefined;
  }, 10_000);
  check(S, "...and saving it where it goes now, the PR's review edits, once the server answers", savedThere === true, keptEdits(repo, "feature"));
  sh("git checkout -q -f feature", repo);
  // the saves refused above are the browser logging what it was told
  const unexpected = errors.filter((error) => !error.includes("net::ERR_FAILED"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AC: half ticked - read, and changed since ────────────────────────────
   A file ticked, then changed, shows a half box: "–" on yellow. Whatever is
   made of files - a chapter, a directory, a PR - is as read as the least
   read of them. Ticking a half box reads it again. */
const scenarioAC = async () => {
  const S = "AC";
  const repo = fresh("repo-ac");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
  };
  commit({ "README.md": "ac\n" }, "trunk");
  sh("git checkout -qb one", repo);
  commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  commit({ "src/b.ts": "export const b = 1;\n", "src/c.ts": "export const c = 1;\n" }, "two: add b, c");

  const dir = fresh("stack-ac");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one")] }));
  const item = (path) => ({ path, status: "A", note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "One", items: [item("a.ts")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "Both", items: [item("src/b.ts"), item("src/c.ts")] }] }));
  const html = join(ROOT, "ac.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });

  /** what a tick box shows: ticked, half or unticked */
  const shows = (box) =>
    box
      .evaluate((node) => (node.classList.contains("is-half") && node.indeterminate && !node.checked ? "half" : node.checked ? "ticked" : node.classList.contains("is-half") ? "half?" : "unticked"), undefined, { timeout: 3000 })
      .catch(async () => `missing(${await box.count()})`);
  const rowBox = (path) => page.locator(`.row[data-path="${path}"] .row-head input.tick`);
  const sideFile = (path) => page.locator(".tree-file", { hasText: path.split("/").pop() }).locator("input.tick");
  const chapterBox = page.locator(".group", { has: page.locator(".group-title", { hasText: "Both" }) }).locator(".group-head input.tick");
  const sideChapter = page.locator(".tree-group-head", { hasText: "Both" }).first().locator("input.tick");
  const pillBox = (key) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${key}$`) }) }).locator("input.tick");
  const everywhere = async () => JSON.stringify([await shows(rowBox("src/b.ts")), await shows(chapterBox), await shows(sideChapter), await shows(pillBox("two"))]);
  /** the sidebar's own row for a file - its chapter folds once read to the end */
  const sideFileShows = async (path) => {
    const head = page.locator(".tree-group-head", { hasText: "Both" }).first();
    if ((await sideFile(path).count()) === 0) await head.locator(".caret").click();
    await sleep(300);
    return shows(sideFile(path));
  };

  for (const path of ["src/b.ts", "src/c.ts"]) {
    await rowBox(path).check();
  }
  await sleep(1500);
  check(S, "read to the end: the files, the chapter and the PR are ticked", (await everywhere()) === JSON.stringify(Array(4).fill("ticked")) && (await sideFileShows("src/b.ts")) === "ticked", `${await everywhere()} ${await sideFileShows("src/b.ts")}`);

  // the agent edits a file that was read
  write(repo, { "src/b.ts": "export const b = 2;\n" });
  const halved = await until(async () => ((await shows(rowBox("src/b.ts"))) === "half" ? true : undefined), 10_000);
  check(S, "a file ticked and changed since shows a half box", halved === true, await shows(rowBox("src/b.ts")));
  check(S, "...in the sidebar too", (await sideFileShows("src/b.ts")) === "half", await sideFileShows("src/b.ts"));
  check(S, "...and its chapter, in the reading order and the sidebar, is half too", (await shows(chapterBox)) === "half" && (await shows(sideChapter)) === "half", await everywhere());
  check(S, "...as is its PR's pill", (await shows(pillBox("two"))) === "half", await shows(pillBox("two")));
  check(S, "...while the file that didn't change stays ticked", (await shows(rowBox("src/c.ts"))) === "ticked");
  const look = await rowBox("src/b.ts").evaluate((node) => ({ mark: getComputedStyle(node, "::after").content, ground: getComputedStyle(node).backgroundColor }));
  const tickedGround = await rowBox("src/c.ts").evaluate((node) => getComputedStyle(node).backgroundColor);
  check(S, "a half box is a dash on its own ground", look.mark.includes("–") && look.ground !== tickedGround, JSON.stringify(look));
  check(S, "...and says what it means on hover", ((await rowBox("src/b.ts").getAttribute("title")) ?? "").includes("changed since"));

  // another PR in view: this one's pill still half
  await page.goto(`http://127.0.0.1:${server.port}/?review=one`);
  await page.waitForSelector(".row", { state: "attached" });
  const away = await until(async () => ((await shows(pillBox("two"))) === "half" ? true : undefined), 8000);
  check(S, "a PR with a file changed since ticked is half with another PR in view", away === true, await shows(pillBox("two")));

  // ticking the half box reads it again
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });
  await until(async () => ((await shows(rowBox("src/b.ts"))) === "half" ? true : undefined), 10_000);
  await rowBox("src/b.ts").click();
  await sleep(1500);
  check(S, "ticking a half box reads the file again: ticked, everywhere", (await everywhere()) === JSON.stringify(Array(4).fill("ticked")) && (await sideFileShows("src/b.ts")) === "ticked", `${await everywhere()} ${await sideFileShows("src/b.ts")}`);
  check(S, "...and it no longer says it changed since", !((await rowInfo(page, "src/b.ts"))?.chips ?? []).some((chip) => chip.startsWith("Changed since ticked")));

  // the least read of a chapter's files: one not ticked leaves it unticked
  write(repo, { "src/b.ts": "export const b = 3;\n" });
  await until(async () => ((await shows(rowBox("src/b.ts"))) === "half" ? true : undefined), 10_000);
  await rowBox("src/c.ts").uncheck();
  await sleep(800);
  check(S, "a chapter with a file not ticked is unticked, though another is half", (await shows(chapterBox)) === "unticked" && (await shows(pillBox("two"))) === "unticked", await everywhere());
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AD: what the PR's CI said, at the top of it; and its pages on GitHub ──
   The repo's .guidedReview/config.json asks for outputs of its workflows'
   runs; the server reads them through gh - here a stand-in on its PATH that
   answers from a routes file - and the page shows each in a fold above the
   reading order. The "…" of a PR and of a commit link to it on GitHub. The
   repos' origin is on a host that never resolves: a GitHub url to the page,
   and nothing anyone could fetch */
const scenarioAD = async () => {
  const S = "AD";
  const repo = fresh("repo-ad");
  gitInit(repo);
  const config = {
    actionOutputs: [
      { title: "site size", workflow: "size check", job: "size", start: "<!-- size -->", end: "[size]" },
      { title: "tests", workflow: ".github/workflows/size.yml", job: "size", from: "check" },
      { title: "lint", workflow: "nope", start: "<!-- lint -->" },
      { title: "coverage", workflow: "size check" },
    ],
  };
  write(repo, { "README.md": "ad\n", ".guidedReview/config.json": JSON.stringify(config, null, 2) });
  sh("git add -A && git commit -qm trunk && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 1;\n" });
  sh("git add -A && git commit -qm 'feature: add a'", repo);
  write(repo, { "b.ts": "export const b = 1;\n" });
  sh("git add -A && git commit -qm 'feature: add b'", repo);
  sh("git remote add origin https://github.invalid/acme/widgets.git", repo);
  const [first, head] = sh("git rev-list --reverse main..feature", repo).trim().split("\n");
  // the first commit pushed, the second not yet
  sh(`git update-ref refs/remotes/origin/feature ${first}`, repo);

  // gh, as far as the server asks it: the api calls a round makes
  const fake = fresh("fake-gh-ad");
  writeFileSync(
    join(fake, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(fake)};
const args = process.argv.slice(2).filter((arg) => arg !== "--allow-escape-sequences");
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ") + "\\n");
if (args[0] !== "api") { process.stderr.write("fake gh: only api\\n"); process.exit(1); }
const wanted = args[1].replace("repos/{owner}/{repo}/", "").split("?")[0];
const routes = JSON.parse(fs.readFileSync(path.join(dir, "routes.json"), "utf8"));
if (!(wanted in routes)) { process.stderr.write("gh: Not Found (HTTP 404) " + wanted + "\\n"); process.exit(1); }
const value = routes[wanted];
process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
`,
    { mode: 0o755 },
  );
  const at = "2026-12-23T22:19:25.9163449Z ";
  const logOf = (size) =>
    [
      "##[group]Run size",
      "\u001b[36mmeasuring...\u001b[0m",
      "<!-- size -->",
      "\u001b[1m### 📡 real network cost\u001b[0m",
      "",
      "| | PR | vs main |",
      "| --- | --- | --- |",
      `| 🎮 to game | ${size} | 🤷 ±0 B<br>*was 762.5 kB* |`,
      "",
      "<details><summary>changed files</summary>",
      "",
      "| file | delta |",
      "| --- | --- |",
      "| game.js | +1 B |",
      "",
      "</details>",
      "",
      '<script>window.__ciRan = true</script><img src="x" onerror="window.__ciRan = true">',
      "<sub>measured by [size](https://example.invalid/size)</sub>",
      "",
      "```mermaid",
      "xychart-beta",
      '  title "to game"',
      '  x-axis ["a", "b", "c"]',
      '  y-axis "kB" 0 --> 10',
      "  line [1, 5, 3]",
      "```",
      "[size] comment posted",
      "##[endgroup]",
    ]
      .map((line) => `${at}${line}`)
      .join("\n");
  const runOf = (id, number, status, conclusion, sha) => ({
    id, run_number: number, status, conclusion, head_sha: sha, event: "pull_request",
    html_url: `https://github.invalid/acme/widgets/actions/runs/${id}`, created_at: "2026-12-23T22:00:00Z", updated_at: "2026-12-23T22:20:00Z",
  });
  const jobOf = (id, run) => ({ id, name: "size", status: "completed", conclusion: "success", html_url: `https://github.invalid/acme/widgets/actions/runs/${run}/job/${id}` });
  const routes = {
    "actions/workflows": { workflows: [{ id: 11, name: "size check", path: ".github/workflows/size.yml" }] },
    // a run of the head still going; the newest finished one is of the commit before
    "actions/workflows/11/runs": { workflow_runs: [runOf(902, 8, "in_progress", null, head), runOf(901, 7, "completed", "success", first)] },
    "actions/runs/901/jobs": { jobs: [jobOf(5001, 901)] },
    "actions/jobs/5001/logs": logOf("762.4 kB"),
    "check-runs/5001": { output: { title: "4 passed", summary: "**4** tests passed", text: null } },
  };
  writeFileSync(join(fake, "routes.json"), JSON.stringify(routes));

  const groups = join(ROOT, "ad.json");
  writeFileSync(groups, JSON.stringify({ meta: { title: "feature" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "A" }, { path: "b.ts", status: "A" }] }] }));
  const html = join(ROOT, "ad.html");
  sh(`node ${SKILL}/build.ts --groups ${groups} --out ${html} --repo . --mode pr --base main --head feature --id ad-${Date.now()}`, repo);
  const server = await serve(repo, html, { env: { PATH: `${fake}:${process.env.PATH}` }, args: ["--actions-every", "1"] });
  const { page, errors } = await open(server.port);

  const output = (title) => page.locator(".ci-output", { has: page.locator(".ci-title", { hasText: new RegExp(`^${title}$`) }) });
  const size = output("site size");
  const shown = await until(async () => (await size.locator(".ci-body table").count()) > 0, 20_000);
  const placed = await page.evaluate(() => {
    const outputs = document.querySelector(".ci-outputs");
    const order = document.querySelector("main");
    return outputs !== null && order !== null && (outputs.compareDocumentPosition(order) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
  check(S, "a CI output the repo's config asks for shows at the top of the PR, above the reading order", shown === true && placed, `shown ${shown} placed ${placed}`);
  check(S, "...open, at first", await size.evaluate((node) => node.open));
  const body = await size.locator(".ci-body").innerText();
  check(S, "...its table is a table, and its html fold a fold", (await size.locator(".ci-body table td", { hasText: "762.4 kB" }).count()) === 1 && (await size.locator(".ci-body details > summary", { hasText: "changed files" }).count()) === 1);
  check(
    S,
    "...cut from its start line to its end, the log's timestamps and colours gone",
    (await size.locator(".ci-body h3").innerText()) === "📡 real network cost" && !/measuring|comment posted|2026-12-23T|\u001b/.test(body),
    body.slice(0, 160),
  );
  const unsafe = await page.evaluate(() => ({
    ran: window.__ciRan === true,
    scripts: document.querySelectorAll(".ci-body script").length,
    handlers: [...document.querySelectorAll(".ci-body *")].filter((node) => [...node.attributes].some((attribute) => attribute.name.startsWith("on"))).length,
  }));
  check(S, "...a script in it is not run, nor kept", !unsafe.ran && unsafe.scripts === 0 && unsafe.handlers === 0, JSON.stringify(unsafe));
  check(S, "...its links open in a tab of their own", await size.locator(".ci-body a").evaluateAll((links) => links.length > 0 && links.every((link) => link.target === "_blank" && link.rel === "noreferrer")));
  const charted = await until(async () => (await size.locator(".md-chart svg").count()) === 1, 20_000);
  check(S, "...its mermaid chart is drawn", charted === true, `${await size.locator(".md-chart svg").count()} charts, ${await size.locator("pre[data-chart]").count()} not drawn`);
  check(
    S,
    "...it says which run, linking to its job, and that the run was of an earlier commit",
    (await size.locator(".ci-run").innerText()).includes("run #7") &&
      (await size.locator(".ci-run").getAttribute("href")) === "https://github.invalid/acme/widgets/actions/runs/901/job/5001" &&
      (await size.locator(".ci-sha.is-behind").count()) === 1,
    await size.locator(".ci-head").innerText(),
  );
  check(S, "...and that a newer run is going", (await size.locator(".ci-newer").innerText().catch(() => "")) === "a newer run is running");
  check(S, "an output from a job's check run shows too, the workflow named by its file", (await output("tests").locator(".ci-body strong", { hasText: "4" }).count()) === 1 && (await output("tests").locator(".ci-body").innerText()).includes("tests passed"));
  check(S, "a config naming a workflow the repo hasn't says so, in that output's fold", (await output("lint").locator(".ci-error").innerText().catch(() => "")).includes('no workflow named "nope"'));
  check(S, "...and one reading a log from no start line says what it's missing", (await output("coverage").locator(".ci-error").innerText().catch(() => "")).includes('says no "start"'), await output("coverage").locator(".ci-error").innerText().catch(() => "none"));

  // the reader opens a fold inside the output, and marks the chart; rounds
  // and polls that bring the same output again must leave both alone
  await size.locator(".ci-body details > summary", { hasText: "changed files" }).click();
  await size.locator(".md-chart svg").evaluate((node) => (node.dataset.mark = "kept"));
  await page.evaluate(() => (window.__sameDocument = true));
  await sleep(4500);
  check(
    S,
    "rounds that bring the same output again leave it alone: its chart, and a fold the reader opened in it",
    (await size.locator('.md-chart svg[data-mark="kept"]').count()) === 1 && (await size.locator(".ci-body details").evaluate((node) => node.open)),
  );

  // the run of the head finishes, with a new size
  routes["actions/workflows/11/runs"] = { workflow_runs: [runOf(902, 8, "completed", "success", head), runOf(901, 7, "completed", "success", first)] };
  routes["actions/runs/902/jobs"] = { jobs: [jobOf(5002, 902)] };
  routes["actions/jobs/5002/logs"] = logOf("770.0 kB");
  routes["check-runs/5002"] = routes["check-runs/5001"];
  writeFileSync(join(fake, "routes.json"), JSON.stringify(routes));
  const updated = await until(async () => (await size.locator(".ci-body td", { hasText: "770.0 kB" }).count()) === 1, 20_000);
  check(
    S,
    "a newer run finishing shows, in place, without loading the page again",
    updated === true && (await page.evaluate(() => window.__sameDocument === true)) && (await size.locator(".ci-newer").count()) === 0 && (await size.locator(".ci-sha.is-behind").count()) === 0,
    await size.locator(".ci-head").innerText(),
  );

  // folding it is the reader's to keep
  await size.locator(".ci-head").click({ position: { x: 5, y: 5 } });
  await sleep(300);
  await page.reload();
  await page.waitForSelector(".ci-output", { state: "attached", timeout: 20_000 });
  await sleep(500);
  check(
    S,
    "an output the reader folds stays folded across a reload, the others open",
    !(await size.evaluate((node) => node.open)) && (await output("tests").evaluate((node) => node.open)),
  );

  // the commits' "…"
  const pill = (sha) => page.locator(".commit-pill", { has: page.locator(".commit-sha", { hasText: sha.slice(0, 7) }) });
  await pill(first).locator(".commit-more").click();
  const commitLink = pill(first).locator(".more-menu a[role=menuitem]", { hasText: "View on GitHub" });
  check(
    S,
    "a commit's … menu has View on GitHub, linking to the commit there",
    (await commitLink.isVisible()) && (await commitLink.getAttribute("href")) === `https://github.invalid/acme/widgets/commit/${first}` && (await commitLink.getAttribute("target")) === "_blank",
    String(await commitLink.getAttribute("href").catch(() => "none")),
  );
  check(S, "...opening it reads no other commit", (await page.locator(".commit-bar .commit-step.is-current").innerText()).trim() === "all");
  await page.keyboard.press("Escape");
  await pill(head).locator(".commit-more").click();
  const notYet = pill(head).locator(".more-menu [role=menuitem]", { hasText: "View on GitHub" });
  check(
    S,
    "...but a commit not pushed yet has it greyed, saying why",
    (await notYet.isDisabled()) && ((await notYet.getAttribute("title")) ?? "").includes("isn't pushed yet"),
    String(await notYet.getAttribute("title")),
  );
  await page.keyboard.press("Escape");
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();

  // a stack, for the PRs' "…" - and a config committed in one PR's branch
  // alone, with the checkout on a branch that has none
  const stackRepo = fresh("repo-ad-stack");
  gitInit(stackRepo);
  write(stackRepo, { "README.md": "ad\n" });
  sh("git add -A && git commit -qm trunk && git checkout -qb one", stackRepo);
  write(stackRepo, { "a.ts": "export const a = 1;\n" });
  sh("git add -A && git commit -qm 'one: add a' && git checkout -qb two", stackRepo);
  write(stackRepo, { "b.ts": "export const b = 1;\n" });
  sh("git add -A && git commit -qm 'two: add b'", stackRepo);
  write(stackRepo, { ".guidedReview/config.json": JSON.stringify({ actionOutputs: [config.actionOutputs[0]] }) });
  sh("git add -A && git commit -qm 'two: show the size report' && git checkout -q main", stackRepo);
  sh("git remote add origin https://github.invalid/acme/widgets.git", stackRepo);
  sh("git update-ref refs/remotes/origin/one one && git update-ref refs/remotes/origin/two two", stackRepo);
  const dir = fresh("stack-ad");
  writeFileSync(
    join(dir, "stack.json"),
    JSON.stringify({
      current: "2",
      entries: [
        { key: "one", label: "one", title: "one", url: "", base: "main", head: "one" },
        { key: "2", label: "#2", number: 2, title: "two", url: "https://github.invalid/acme/widgets/pull/2", base: "one", head: "two" },
      ],
    }),
  );
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "one", items: [{ path: "a.ts", status: "A" }] }] }));
  writeFileSync(join(dir, "2.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "two", items: [{ path: "b.ts", status: "A" }] }] }));
  const stackHtml = join(ROOT, "ad-stack.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${stackHtml} --repo .`, stackRepo);
  const stackServer = await serve(stackRepo, stackHtml, { env: { PATH: `${fake}:${process.env.PATH}` }, args: ["--actions-every", "1"] });
  const stacked = await open(stackServer.port);
  const step = (label) => stacked.page.locator(".stack-step", { has: stacked.page.locator(".stack-number", { hasText: new RegExp(`^${label}$`) }) });
  const prLink = async (label) => {
    await step(label).locator(".stack-pr-more").click();
    const link = step(label).locator(".more-menu a[role=menuitem]", { hasText: "View on GitHub" });
    const href = (await link.isVisible()) ? await link.getAttribute("href") : null;
    await stacked.page.keyboard.press("Escape");
    return href;
  };
  check(S, "a PR's … menu has View on GitHub, linking to the PR", (await prLink("#2")) === "https://github.invalid/acme/widgets/pull/2");
  check(S, "...and for a branch with no PR, to the branch", (await prLink("one")) === "https://github.invalid/acme/widgets/tree/one");
  await stacked.page.goto(`http://127.0.0.1:${stackServer.port}/?review=2`);
  await stacked.page.waitForSelector(".row", { state: "attached" });
  const fromBranch = await until(async () => (await stacked.page.locator(".ci-output .ci-title", { hasText: /^site size$/ }).count()) === 1, 20_000);
  check(S, "a config committed in a PR's branch shows that PR's CI, though the checkout's branch has none", fromBranch === true);
  await step("one").locator("button.stack-pr").click();
  await until(async () => (await stacked.page.locator(".stack-pr.is-current .stack-number").textContent())?.trim() === "one");
  await sleep(2500);
  check(S, "...and a PR whose branch, checkout and default branch have none shows no CI at all", (await stacked.page.locator(".ci-outputs").count()) === 0);
  check(S, "no page errors on the stack", stacked.errors.length === 0, stacked.errors.slice(0, 3).join(" | "));
  await stacked.page.close();
  stackServer.stop();
};

/* ── AE: an install without its dependencies says how to install them ─────
   An update through the skills CLI replaces the skill's directory,
   node_modules and all. What is started from it then must say what to run -
   not fail on whichever import resolves first */
const scenarioAE = async () => {
  const S = "AE";
  const bare = join(ROOT, "skill-without-deps");
  cpSync(SKILL, bare, { recursive: true, filter: (src) => !src.startsWith(join(SKILL, "node_modules")) });
  const repo = fresh("repo-ae");
  gitInit(repo);
  write(repo, { "README.md": "ae\n" });
  sh("git add -A && git commit -qm trunk && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 1;\n" });
  sh("git add -A && git commit -qm 'feature: add a'", repo);
  const groups = join(ROOT, "ae.json");
  writeFileSync(groups, JSON.stringify({ meta: { title: "ae" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "A" }] }] }));
  const notes = join(ROOT, "ae-notes.json");
  writeFileSync(notes, "{}");
  /** what a script of the bare install says as it stops - empty if it didn't */
  const said = (script, args) => {
    try {
      execFileSync(process.execPath, [join(bare, script), ...args], { cwd: repo, stdio: "pipe", timeout: 30_000 });
      return "";
    } catch (error) {
      return `${error.stderr ?? ""}${error.stdout ?? ""}`;
    }
  };
  const saysWhatToRun = (text) => text.includes("pnpm install --ignore-workspace") && text.includes("missing") && text.includes("vite") && text.includes("dompurify");
  const building = said("build.ts", ["--groups", groups, "--out", join(ROOT, "ae.html"), "--repo", ".", "--mode", "pr", "--base", "main", "--head", "feature", "--github", "none"]);
  check(S, "a build from an install without its dependencies says what is missing, and what to run", saysWhatToRun(building), building.split("\n").find((line) => line.includes("Error")) ?? building.slice(0, 200));
  const serving = said("serve.ts", ["--html", join(ROOT, "ae.html"), "--port", "0"]);
  check(S, "...and so does the server", saysWhatToRun(serving), serving.split("\n").find((line) => line.includes("Error")) ?? serving.slice(0, 200));
  const awaiting = said("awaitNotes.ts", ["--notes", notes]);
  check(S, "...and awaitNotes.ts", saysWhatToRun(awaiting), awaiting.split("\n").find((line) => line.includes("Error")) ?? awaiting.slice(0, 200));
};

/* ── AF: the PR's strip - its checks counted, its comments as GitHub has them ─
   github.json as prComments.ts writes it: checks on the head commit, some
   required; a conversation comment and an inline thread in GitHub markdown */
const scenarioAF = async () => {
  const S = "AF";
  const repo = fresh("repo-af");
  gitInit(repo);
  write(repo, { "README.md": "af\n" });
  sh("git add -A && git commit -qm trunk && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 1;\n" });
  sh("git add -A && git commit -qm 'feature: add a'", repo);
  const id = `af-${Date.now()}`;
  const { html } = build(repo, "af", { meta: { title: "AF" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "A" }] }] }, `--mode pr --base main --head feature --id ${id}`);
  const ran = (name, workflow, state, required) => ({ name, workflow, state, required, url: `https://example.invalid/checks/${name}` });
  const checks = [
    ran("check", "Check", "pass", true),
    ran("size", "true site size", "pass", true),
    ran("gen", "Generated", "fail", true),
    ran("lint-extra", "Lint", "fail", false),
    ran("e2e-1", "E2E", "pass", false),
    ran("e2e-2", "E2E", "pass", false),
    ran("e2e-3", "E2E", "pass", false),
    ran("deploy", "Deploy", "pending", false),
    ran("backfill", "true site size", "skipped", false),
  ];
  const report = [
    "### 📡 size",
    "",
    "| | PR |",
    "| --- | --- |",
    "| 🎮 game | 762 kB |",
    "",
    "<details><summary>changed files</summary>",
    "",
    "| file | delta |",
    "| --- | --- |",
    "| game.js | +1 B |",
    "",
    "</details>",
  ].join("\n");
  const github = (withChecks) => ({
    pr: 7, url: "https://example.invalid/pull/7", title: "AF", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
    threads: [{
      id: "t-a", replyTo: 1, path: "a.ts", line: 1, side: "RIGHT", outdated: false, resolved: false, url: "https://example.invalid/t",
      comments: [{ author: "someone", body: "as a **table**:\n\n| a | b |\n| - | - |\n| 1 | 2 |", createdAt: "", url: "" }],
    }],
    conversation: [{ author: "github-actions[bot]", body: report, createdAt: "", url: "" }],
    verdicts: [],
    checks: withChecks,
  });
  mkdirSync(join(ROOT, id), { recursive: true });
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify(github(checks)));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);

  // the PR's comments slow to come: the page doesn't wait for them, and
  // says they're on their way. Only the comments are slow - the state the
  // first paint waits for comes as quickly as ever, without them
  const slow = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  // the socket's first state without them, and the socket dropped a while
  // later: they come as it connects again
  let sockets = 0;
  await slow.routeWebSocket(/\/live/, (ws) => {
    const live = ws.connectToServer();
    if (++sockets > 1) {
      return;
    }
    live.onMessage((message) => {
      const parsed = JSON.parse(String(message));
      if (parsed.type === "state") {
        for (const review of Object.values(parsed.state.reviews ?? {})) delete review.github;
      }
      if (parsed.type !== "diff" || !parsed.ops.some((op) => op.path.includes("github"))) {
        ws.send(JSON.stringify(parsed));
      }
    });
    setTimeout(() => ws.close(), 3_000);
  });
  await slow.goto(`http://127.0.0.1:${server.port}/`);
  const early = await until(async () => (await slow.locator(".row").count()) > 0, 2_000);
  await sleep(400);
  check(S, "a PR shows before its GitHub comments arrive, with a placeholder saying they're coming", early === true && (await slow.locator(".pr-talk.is-loading").count()) === 1);
  const arrived = await until(async () => (await slow.locator(".pr-talk-toggle .check-count").count()) > 0, 8_000);
  check(S, "...which the comments replace when they come", arrived === true && (await slow.locator(".pr-talk.is-loading").count()) === 0);
  await slow.close();

  // the PR's comments, its CI, the notes and the ticks are the socket's:
  // there is no poll to carry them
  const token = readFileSync(join(ROOT, id, "token"), "utf8").trim();
  const polled = await fetch(`http://127.0.0.1:${server.port}/state?review=${encodeURIComponent(id)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": token },
    body: JSON.stringify({ paths: [] }),
  });
  check(S, "there's no poll for comments, CI, notes or ticks: the socket sends them", polled.status === 404, String(polled.status));

  const counts = () => page.locator(".pr-talk-toggle .check-count").allInnerTexts();
  await until(async () => (await counts()).length > 0);
  check(
    S,
    "the PR's strip counts its checks: required passed and failed, then the rest failed and passed, then any running",
    JSON.stringify(await counts()) === JSON.stringify(["✓ 2", "✗ 1", "✗ 1", "✓ 3", "◌ 1"]),
    JSON.stringify(await counts()),
  );
  const colours = await page.locator(".pr-talk-toggle .check-count").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).color));
  const [requiredPass, requiredFail, otherFail, otherPass] = colours;
  check(
    S,
    "...required ones in full green and red, the rest dimmed",
    requiredPass !== requiredFail && !requiredPass.includes("0.5") && !requiredFail.includes("0.5") && otherFail.includes("0.5") && otherPass.includes("0.5") && otherPass !== otherFail,
    JSON.stringify(colours),
  );
  const failTip = await page.locator(".pr-talk-toggle .check-count.is-fail.is-required").getAttribute("title");
  check(S, "...each saying which checks it counts", (failTip ?? "").includes("1 required checks failed") && (failTip ?? "").includes("Generated / gen"), failTip ?? "");

  await page.locator(".pr-talk-toggle").click({ position: { x: 5, y: 5 } });
  const chips = page.locator(".pr-check-list .check-chip");
  const first = chips.first();
  check(
    S,
    "...and the strip, opened, lists every check, failing first, each linking to its run",
    (await chips.count()) === checks.length && (await first.innerText()).includes("Generated / gen") && (await first.getAttribute("href")) === "https://example.invalid/checks/gen" && (await first.getAttribute("target")) === "_blank",
    `${await chips.count()} ${await first.innerText()}`,
  );

  const comment = page.locator(".pr-talk-body .gh-comment .gh-body").first();
  const fold = comment.locator("details", { has: page.locator("summary", { hasText: "changed files" }) });
  check(S, "a PR comment's table is a table, and its <details> a fold", (await comment.locator("table td", { hasText: "762 kB" }).count()) === 1 && !(await fold.evaluate((node) => node.open)));
  await fold.locator("summary").click();
  // a read that brings the same comment again, with the running check done
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify(github(checks.map((one) => (one.state === "pending" ? { ...one, state: "pass" } : one)))));
  const taken = await until(async () => JSON.stringify(await counts()) === JSON.stringify(["✓ 2", "✗ 1", "✗ 1", "✓ 4"]), 10_000);
  check(S, "a read bringing the same comment again leaves a fold the reader opened in it open", taken === true && (await fold.evaluate((node) => node.open)), JSON.stringify(await counts()));

  await openDiff(page, "a.ts");
  const inline = await until(async () => (await page.locator(".gh-thread .gh-body table td", { hasText: "2" }).count()) === 1, 10_000);
  check(S, "an inline thread's comment is GitHub markdown too", inline === true);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AG: a stack's page loads one PR at a time ----------------------------
   served, the page carries the PR it opens on and no other: a stack's page
   whole is every PR's payload and images, tens of megabytes for a big one.
   Switching fetches the PR switched to, with its ticks and notes, and shows
   it once they're in; the pill spins meanwhile, and a later click wins. The
   other PRs' pills come from one summary of the stack, not a request each */
const scenarioAG = async () => {
  const S = "AG";
  const repo = join(ROOT, "repo-ag");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const dir = fresh("stack-ag");
  writeFileSync(join(dir, "stack.json"), sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const filesOf = (base, head) =>
    sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t"));
  for (const [base, head] of [["main", "auth"], ["auth", "api"], ["api", "ui"]]) {
    writeFileSync(join(dir, `${head}.groups.json`), JSON.stringify({ meta: { title: head }, groups: [{ title: head, items: filesOf(base, head).map(([status, path]) => ({ path, status: status.charAt(0) })) }] }));
  }
  const html = join(ROOT, "ag.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  const server = await serve(repo, html);
  const base = `http://127.0.0.1:${server.port}`;
  const blocksIn = (text) => [...text.matchAll(/<script type="application\/json" id="(review-[^"]+)"/g)].map((found) => found[1]);

  const built = blocksIn(readFileSync(html, "utf8"));
  const served = blocksIn(await (await fetch(`${base}/?review=api`)).text());
  check(S, "the served page carries only the PR it opens on", built.length >= 3 && JSON.stringify(served) === '["review-api"]', `${JSON.stringify(built)} → ${JSON.stringify(served)}`);
  const named = blocksIn(await (await fetch(`${base}/?review=ui`)).text());
  check(S, "...the one its url names", JSON.stringify(named) === '["review-ui"]', JSON.stringify(named));
  // a page whose client reads every review out of itself, as one built
  // before it could fetch them did, is sent whole
  const older = join(ROOT, "ag-older.html");
  writeFileSync(older, readFileSync(html, "utf8").replaceAll("/ticks-all?review=", "/ticks?all=1&review=").replaceAll("/live?reviews=", "/live?all=1&reviews="));
  const olderServer = await serve(repo, older);
  const whole = blocksIn(await (await fetch(`http://127.0.0.1:${olderServer.port}/`)).text());
  check(S, "a page from before its client could fetch a PR is sent whole", JSON.stringify(whole) === JSON.stringify(built), JSON.stringify(whole));
  olderServer.stop();

  const { page, errors } = await open(server.port);
  await page.goto(`${base}/?review=api`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(800);
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  const current = async () => (await page.locator(".stack-pr.is-current .stack-number").textContent().catch(() => ""))?.trim();
  const rowsOf = () => page.locator(".row").evaluateAll((rows) => rows.map((row) => row.dataset.path));

  // every request the page makes while it switches
  let asked = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.host === `127.0.0.1:${server.port}` && url.pathname !== "/state" && !url.pathname.startsWith("/vs")) {
      asked.push(`${url.pathname}${url.search}`);
    }
  });
  asked = [];
  await step("ui").locator("button.stack-pr").click();
  const switched = await until(async () => (await current()) === "ui" && (await rowsOf()).length > 0);
  await sleep(1_000);
  const uiId = encodeURIComponent(idOf.ui);
  const forOthers = asked.filter((url) => /^\/(notes|github|ticks|actions)\?/.test(url) && !url.includes(`review=${uiId}`));
  check(S, "a switch shows the PR switched to, its rows its own", switched === true && JSON.stringify(await rowsOf()) === JSON.stringify(filesOf("api", "ui").map(([, path]) => path)), JSON.stringify(await rowsOf()));
  check(
    S,
    "...taking it from the socket's state, and nothing for the stack's other PRs - their pills come over the page's socket",
    !asked.some((url) => url.startsWith("/payload")) && !asked.some((url) => url === "/stack") && forOthers.length === 0,
    JSON.stringify(asked),
  );
  check(S, "...and now holds the two PRs it has shown", (await page.locator('script[type="application/json"][id^="review-"]').count()) === 2);
  asked = [];
  await step("api").locator("button.stack-pr").click();
  await until(async () => (await current()) === "api");
  await sleep(500);
  check(S, "a PR already shown is switched back to without fetching it again", !asked.some((url) => url.startsWith("/payload")), JSON.stringify(asked));

  // its state slow to come over the socket: the pill says so, and the PR in
  // view stays. Everything the server sends from the PR's state on is held
  // up, in order
  let slow;
  await page.routeWebSocket(/\/live/, (socket) => {
    const toServer = socket.connectToServer();
    let sent = Promise.resolve();
    toServer.onMessage((message) => {
      const holds = slow !== undefined && String(message).includes(`"reviews","${slow.id}"`);
      const ms = holds ? slow.ms : 0;
      if (holds) {
        slow = undefined;
      }
      sent = sent.then(() => (ms > 0 ? sleep(ms) : undefined)).then(() => socket.send(message));
    });
  });
  const slowState = (key, ms) => {
    slow = { id: idOf[key], ms };
  };
  await page.goto(`${base}/?review=api`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(800);
  slowState("auth", 2_000);
  await step("auth").locator("button.stack-pr").click();
  await sleep(600);
  check(S, "the pill of a PR still loading spins, the PR in view still shown", (await step("auth").locator(".stack-pr.is-loading").count()) === 1 && (await current()) === "api" && (await rowsOf()).length > 0);
  const landed = await until(async () => (await current()) === "auth", 6_000);
  check(S, "...until it is in, and shown", landed === true && (await page.locator(".stack-pr.is-loading").count()) === 0);

  // a second click, while the first PR is still loading, wins
  await page.goto(`${base}/?review=api`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(800);
  slowState("auth", 2_500);
  await step("auth").locator("button.stack-pr").click();
  await sleep(300);
  await step("ui").locator("button.stack-pr").click();
  await until(async () => (await current()) === "ui", 6_000);
  await sleep(3_500);
  check(S, "a second switch, made while the first is loading, wins", (await current()) === "ui" && new URL(page.url()).searchParams.get("review") === "ui", `${await current()} ${page.url()}`);
  slow = undefined;

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AH: HEAD is in the pill of the commit it is, after what it moved past
   the HEAD chip says where the checkout is against what the page shows, in
   the commit bar: in a commit's pill when it is exactly that; when the
   branch has moved on past the commits the page has, just after the last of
   them. The stack bar has none */
const scenarioAH = async () => {
  const S = "AH";
  const repo = join(ROOT, "repo-ah");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  write(repo, { "src/api/health.ts": "export const health = () => 'ok';\n" });
  sh("git add -A && git commit -qm 'api: a health check'", repo);
  const stackJson = join(ROOT, "ah-stack.json");
  writeFileSync(stackJson, sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const commitsOf = sh("git rev-list --reverse auth..api", repo).trim().split("\n");
  const itemsOf = (sha) =>
    sh(`git show --format= --name-status ${sha}`, repo).trim().split("\n").map((line) => line.split("\t")).map(([status, path]) => ({ path, status: status.charAt(0) }));
  const { html } = build(
    repo,
    "ah",
    { meta: { title: "api" }, commits: commitsOf.map((ref) => ({ ref, groups: [{ title: ref.slice(0, 7), items: itemsOf(ref) }] })) },
    `--mode pr --base auth --head api --stack ${stackJson} --id ah-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  const where = async () => ({
    prIn: await step("api").locator(".stack-pr .head-pointer").count(),
    prAfter: await step("api").locator(":scope > .head-pointer.is-after").count(),
    commitIn: (await page.locator(".commit-bar .commit-step", { has: page.locator(".head-pointer") }).allInnerTexts()).map((text) => text.split(/\s+/)[0]),
    commitAfter: await page.locator(".commit-bar .commit-pill + .head-pointer.is-after").count(),
    lastCommit: (await page.locator(".commit-bar .commit-pill").last().locator(".commit-sha").innerText().catch(() => "")).trim(),
  });

  const inStackBar = (now) => now.prIn + now.prAfter;
  const at = await until(async () => ((await where()).commitIn.length === 1 ? where() : undefined));
  check(S, "checked out at the PR as the page has it, HEAD is in the pill of the commit it is at", JSON.stringify(at?.commitIn) === JSON.stringify([commitsOf.at(-1)?.slice(0, 7)]) && at?.commitAfter === 0, JSON.stringify(at));
  check(S, "...and not in the stack bar", at !== undefined && inStackBar(at) === 0, JSON.stringify(at));

  // a commit made in a terminal: the page doesn't show it, and HEAD is past
  // the PR it has, and past its last commit
  write(repo, { "src/api/version.ts": "export const version = 2;\n" });
  sh("git add -A && git commit -qm 'api: a version'", repo);
  const ahead = await until(async () => ((await where()).commitAfter === 1 ? where() : undefined), 10_000);
  check(S, "the branch moved on past the page's version, HEAD is just after the last commit the page shows, in none of them", ahead?.commitAfter === 1 && ahead.commitIn.length === 0 && ahead.lastCommit === commitsOf.at(-1)?.slice(0, 7), JSON.stringify(ahead ?? (await where())));
  check(S, "...and still not in the stack bar", ahead !== undefined && inStackBar(ahead) === 0, JSON.stringify(ahead ?? (await where())));

  // and back to the version the page has
  sh("git reset -q --hard HEAD~1", repo);
  const back = await until(async () => ((await where()).commitIn.length === 1 ? where() : undefined), 10_000);
  check(S, "back at the page's version, HEAD is in its commit's pill again", back?.commitAfter === 0 && back.commitIn.length === 1 && inStackBar(back) === 0, JSON.stringify(back ?? (await where())));

  // another PR checked out: none of this one's
  sh("git checkout -q auth", repo);
  const away = await until(async () => {
    const now = await where();
    return now.prIn + now.prAfter + now.commitAfter + now.commitIn.length === 0 ? now : undefined;
  }, 10_000);
  check(S, "with another PR checked out, this one has no HEAD", away !== undefined, JSON.stringify(await where()));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AI: a pill whose name another file shares says which one it is ──────────
   four SKILL.md in a chapter - two told apart by their nearest directory, two
   only by the one above that - beside a name of its own, and one more SKILL.md
   alone in a chapter of its own */
const scenarioAI = async () => {
  const S = "AI";
  const repo = fresh("repo-ai");
  gitInit(repo);
  write(repo, { "README.md": "ai\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  const skills = [".claude/skills/fetching/SKILL.md", ".claude/skills/guided-review/SKILL.md", "a/x/SKILL.md", "b/x/SKILL.md", "solo.md"];
  const elsewhere = ["other/SKILL.md"];
  write(repo, Object.fromEntries([...skills, ...elsewhere].map((path) => [path, `# ${path}\n`])));
  sh("git add . && git commit -qm files", repo);
  const { html } = build(
    repo,
    "ai",
    {
      meta: { title: "AI" },
      groups: [
        { title: "Skills", items: skills.map((path) => ({ path, status: "A" })) },
        { title: "Elsewhere", items: elsewhere.map((path) => ({ path, status: "A" })) },
      ],
    },
    `--mode pr --base main --head HEAD --id ai-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const item = (path) => page.locator(`.tree[role="tree"] [role=treeitem][aria-label="${path}"]`);
  /** what each pill reads, by its file's path */
  const pills = () =>
    page.locator(".tree[role=tree] .tree-file.is-ticked").evaluateAll((nodes) =>
      Object.fromEntries(nodes.map((node) => [node.getAttribute("aria-label"), node.querySelector(".tree-file-link").textContent])),
    );

  await item(skills[0]).locator("input.tick").check();
  await sleep(400);
  const one = await pills();
  check(S, "a read file whose name an unread one shares says which it is", one[skills[0]] === "fetching/SKILL.md", JSON.stringify(one));
  check(S, "...and an unread file gets no pill directories", (await page.locator(".tree[role=tree] .tree-file:not(.is-ticked) .tree-pill-dir").count()) === 0);

  for (const path of [...skills.slice(1), ...elsewhere]) {
    // a click, not check(): the last of a chapter folds it, taking the box away
    await item(path).locator("input.tick").click();
    await sleep(250);
  }
  // a chapter read to the end folds; unfold them to see their pills
  const folded = page.locator('.tree-group-head .caret[aria-expanded="false"]');
  for (let left = 5; left > 0 && (await folded.count()) > 0; left--) {
    await folded.first().click();
    await sleep(200);
  }
  await sleep(300);
  const all = await pills();
  check(S, "read files sharing a name are told apart by the directory nearest each", all[skills[0]] === "fetching/SKILL.md" && all[skills[1]] === "guided-review/SKILL.md", JSON.stringify(all));
  check(S, "...going up as far as it takes to tell them apart", all["a/x/SKILL.md"] === "a/x/SKILL.md" && all["b/x/SKILL.md"] === "b/x/SKILL.md", JSON.stringify(all));
  check(S, "a pill whose name is its own is just the name", all["solo.md"] === "solo.md", JSON.stringify(all));
  check(S, "a name another chapter shares is no clash in a chapter of its own", all["other/SKILL.md"] === "SKILL.md", JSON.stringify(all));
  const cut = await page.locator(".tree[role=tree] .tree-pill-dir").evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent));
  check(S, "the directories fit in the pill, before the name", cut.length === 0 && (await page.locator(".tree[role=tree] .tree-pill-dir").count()) === 4, JSON.stringify(cut));

  // the diff-size view is one list of every file
  await page.selectOption('select[aria-label="Contents view"]', "size");
  await page.waitForSelector('.tree-flat[role="tree"] [role=treeitem]');
  const flat = await pills();
  check(S, "in the diff-size view, every file of the list counts", flat["other/SKILL.md"] === "other/SKILL.md" && flat[skills[0]] === "fetching/SKILL.md" && flat["a/x/SKILL.md"] === "a/x/SKILL.md" && flat["solo.md"] === "solo.md", JSON.stringify(flat));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AJ: a comment no row can show still has a place ─────────────────────────
   a forge thread on a file the reading order leaves out, and a note waiting on
   the reader on a file the change then stops covering: both count on the PR's
   pill, so both sit after the last chapter, answerable, until the file is back */
const scenarioAJ = async () => {
  const S = "AJ";
  const repo = fresh("repo-aj");
  gitInit(repo);
  write(repo, { "README.md": "aj\n", "a.ts": "export const a = 1;\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 2;\n", "b.ts": "export const b = 1;\nexport const c = 2;\n", "lock.json": "{}\n" });
  sh("git add . && git commit -qm change", repo);
  const id = `aj-${Date.now()}`;
  const { html } = build(
    repo,
    "aj",
    { meta: { title: "AJ" }, groups: [{ title: "Code", items: [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "A" }] }] },
    `--mode pr --base main --head feature --id ${id}`,
  );
  const notesFile = join(ROOT, id, "notes.json");
  mkdirSync(join(ROOT, id), { recursive: true });
  writeFileSync(notesFile, JSON.stringify({
    "a.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why two?" }, { from: "agent", text: "it was asked for" }] }],
    "b.ts": [{ line: 2, messages: [{ from: "reviewer", text: "is c needed?" }, { from: "agent", text: "Should c stay, or go?", asking: true }] }],
  }));
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify({
    pr: 9, url: "https://example.invalid/pull/9", title: "AJ", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
    threads: [{
      id: "t-lock", replyTo: 1, path: "lock.json", line: 1, side: "RIGHT", outdated: false, resolved: false, url: "https://example.invalid/t",
      comments: [{ author: "someone", body: "why does the lockfile change?", createdAt: "", url: "" }],
    }],
    conversation: [],
    verdicts: [],
    checks: [],
  }));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const stray = (path) => page.locator(`.stray-comments .stray-file[data-path="${path}"]`);
  /** a place's bubbles, by state */
  const bubbles = (selector) =>
    page.locator(`${selector} .note-bubble`).evaluateAll((nodes) =>
      Object.fromEntries(nodes.map((node) => [[...node.classList].find((name) => name.startsWith("is-")), Number(node.textContent)])),
    );

  const forge = await until(async () => (await stray("lock.json").count()) === 1);
  check(S, "a forge thread on a file the reading order leaves out has a place of its own", forge === true && (await stray("lock.json").innerText()).includes("why does the lockfile change?"), await page.locator(".stray-comments").innerText().catch(() => "no section"));
  check(S, "...after the last chapter", await page.evaluate(() => document.querySelector("main > section.group:last-of-type")?.classList.contains("stray-comments") === true));
  check(S, "...while a file with a row keeps its comments in its row", (await stray("a.ts").count()) + (await stray("b.ts").count()) === 0);
  const holds = async (what) => {
    const breaks = await compositeBreaks(page);
    check(S, what, breaks.length === 0, breaks.join(" || "));
  };
  await holds("every chapter's bubbles are its files', with a thread on a left-out file counted apart");

  // b.ts leaves the change: its note, waiting on the reader, has no row now
  sh("git rm -q b.ts && git commit -qm 'drop b'", repo);
  const gone = await until(async () => (await stray("b.ts").count()) === 1 && (await page.locator('.row[data-path="b.ts"]').count()) === 0, 20_000);
  check(S, "a note on a file the change no longer covers moves to that place", gone === true && (await stray("b.ts").innerText()).includes("Should c stay, or go?"), await page.locator(".stray-comments").innerText().catch(() => "no section"));
  const counted = await bubbles(".stray-comments > .group-head");
  check(S, "...whose bubbles count what waits on the reader there", counted["is-for-you"] === 2, JSON.stringify(counted));
  const linked = await bubbles(".stray-comments-link");
  check(S, "...as does the contents' link to it", JSON.stringify(linked) === JSON.stringify(counted), JSON.stringify(linked));
  await holds("...and with a file gone from the change, though it still has a row in the commit that added it");
  await page.locator(".stray-comments-link").click();
  const inView = await until(() => page.evaluate(() => {
    const top = document.querySelector(".stray-comments")?.getBoundingClientRect().top ?? -1;
    return top >= 0 && top < window.innerHeight / 2;
  }), 5_000);
  check(S, "...which goes to it", inView === true);
  await stray("b.ts").locator("textarea").fill("c goes");
  await stray("b.ts").getByRole("button", { name: "Send" }).click();
  const answered = await until(() => {
    const thread = JSON.parse(readFileSync(notesFile, "utf8"))["b.ts"]?.[0]?.messages ?? [];
    return thread.at(-1)?.from === "reviewer" && thread.at(-1)?.text === "c goes";
  }, 10_000);
  check(S, "...and it can be answered there", answered === true, readFileSync(notesFile, "utf8"));

  // and back
  sh("git revert --no-edit HEAD >/dev/null", repo);
  const back = await until(async () => (await stray("b.ts").count()) === 0 && (await page.locator('.row[data-path="b.ts"]').count()) === 1, 20_000);
  check(S, "a file back in the change takes its comments back to its row", back === true, `stray b.ts: ${await stray("b.ts").count()}, row: ${await page.locator('.row[data-path="b.ts"]').count()}`);
  await holds("...and back, it all still adds up");
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── AK: a parent's bubbles are its children's, together ─────────────────────
   the rule, checked everywhere bubbles nest (compositeBreaks) on a stack of
   three PRs whose comments include every way one has gone missing before: a
   note on a file the PR no longer has, forge threads on files it never had,
   a closed thread, every state - on the PR opened, on a sibling counted from
   the server's summary and then opened, and after the reader acts on them */
const scenarioAK = async () => {
  const S = "AK";
  const repo = join(ROOT, "repo-ak");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const dir = fresh("stack-ak");
  writeFileSync(join(dir, "stack.json"), sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const filesOf = (base, head) =>
    sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t"));
  for (const [base, head] of [["main", "auth"], ["auth", "api"], ["api", "ui"]]) {
    // two chapters each, so a PR is more than one chapter's worth
    const items = filesOf(base, head).map(([status, path]) => ({ path, status: status.charAt(0) }));
    const tests = items.filter((item) => item.path.includes(".test."));
    const code = items.filter((item) => !item.path.includes(".test."));
    writeFileSync(join(dir, `${head}.groups.json`), JSON.stringify({
      meta: { title: head },
      groups: [{ title: `${head}: code`, items: code }, ...(tests.length > 0 ? [{ title: `${head}: tests`, items: tests }] : [])],
    }));
  }
  const html = join(ROOT, "ak.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  const said = (from, text, extra = {}) => ({ from, text, ...extra });
  const seed = (key, notes, threads) => {
    mkdirSync(join(ROOT, idOf[key]), { recursive: true });
    writeFileSync(join(ROOT, idOf[key], "notes.json"), JSON.stringify(notes));
    if (threads !== undefined) {
      writeFileSync(join(ROOT, idOf[key], "github.json"), JSON.stringify({
        pr: 1, url: "https://example.invalid/pull/1", title: key, state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
        threads: threads.map(([path, line, author, body, resolved], index) => ({
          id: `t-${key}-${index}`, replyTo: index + 1, path, line, side: "RIGHT", outdated: false, resolved, url: "https://example.invalid/t",
          comments: [{ author, body, createdAt: "", url: "" }],
        })),
        conversation: [{ author: "someone", body: "the PR's own conversation is about the PR, not a line of it", createdAt: "", url: "" }],
        verdicts: [],
        checks: [],
      }));
    }
  };
  seed("api", {
    "src/api/routes.ts": [{ line: 2, messages: [said("reviewer", "why a map?"), said("agent", "Would a switch read better?", { asking: true })] }],
    "src/auth/token.ts": [
      { line: 1, messages: [said("reviewer", "is this import needed?"), said("agent", "yes, for the clock")] },
      { line: 3, messages: [said("reviewer", "rename Token?")] },
    ],
    "src/api/routes.test.ts": [{ line: 1, closedThrough: 2, messages: [said("reviewer", "one more case?"), said("agent", "added")] }],
    // the PR no longer has this file - reverted, renamed or moved since
    "src/gone.ts": [{ line: 3, messages: [said("reviewer", "drop this?"), said("agent", "Drop it, or keep it for later?", { asking: true })] }],
  }, [
    ["src/api/routes.ts", 1, "someone", "routes, plural?", true],
    // a thread on a file the PR never touched - an outdated one, say
    ["README.md", 1, "someone", "mention the api here?", false],
  ]);
  seed("ui", {
    "src/ui/LoginForm.ts": [{ line: 1, messages: [said("reviewer", "a11y?"), said("agent", "Labels on both inputs?", { asking: true })] }],
    // the agent's own finding, on a file ui doesn't have
    "src/old/thing.ts": [{ line: 1, messages: [said("agent", "this was moved out of ui")] }],
  }, [
    ["src/config.ts", 1, "me", "sixty minutes?", false],
    ["docs/login.md", 2, "someone", "document the form?", false],
  ]);

  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const pillOf = (key) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${key}$`) }) }).locator(".stack-pr");
  const holds = async (what) => {
    const breaks = await compositeBreaks(page);
    check(S, what, breaks.length === 0, breaks.join(" || "));
  };
  const switchTo = async (key) => {
    await pillOf(key).click();
    await until(async () => (await page.locator(".stack-pr.is-current .stack-number").innerText().catch(() => "")).trim() === key, 10_000);
    await sleep(1500);
  };

  await page.goto(`http://127.0.0.1:${server.port}/?review=api`);
  await page.waitForSelector(".row", { state: "attached" });
  // the forge's threads come in after the page: wait for them before judging
  await until(async () => (await threadsShown(page.locator(".stack-pr.is-current"))).keys.length === 7, 10_000);
  const apiPill = await threadsShown(page.locator(".stack-pr.is-current"));
  check(S, "the PR opened counts every thread of its own, the PR's conversation left out", apiPill.keys.length === 7, JSON.stringify(apiPill.keys));
  await holds("on the PR opened, every parent's bubbles are its children's - a note on a file it no longer has, and a thread on one it never had, included");

  // a sibling: counted from the server's summary, then opened
  const uiFromSummary = await until(async () => {
    const shown = await threadsShown(pillOf("ui"));
    return shown.keys.length === 4 ? shown : undefined;
  }, 15_000);
  check(S, "a sibling's pill counts its threads from the server's summary", uiFromSummary !== undefined, JSON.stringify((await threadsShown(pillOf("ui"))).keys));
  await switchTo("ui");
  const uiOpened = await threadsShown(page.locator(".stack-pr.is-current"));
  check(S, "...the same ones it counts once opened", JSON.stringify(uiOpened.keys) === JSON.stringify(uiFromSummary?.keys), `${JSON.stringify(uiFromSummary?.keys)} → ${JSON.stringify(uiOpened.keys)}`);
  await holds("...and opened, its parents' bubbles are their children's");
  await switchTo("auth");
  check(S, "a PR with no comments has no bubbles anywhere", (await page.locator(".stack-pr.is-current .note-bubble, .tree .note-bubble, main .note-bubble").count()) === 0);
  await holds("...nor any its children don't have");
  await switchTo("api");
  await until(async () => (await threadsShown(page.locator(".stack-pr.is-current"))).keys.length === 7, 10_000);

  // the reader acts: a stray note answered, then closed - every bubble moves at once
  const gone = page.locator('.stray-comments .stray-file[data-path="src/gone.ts"]');
  await gone.locator("textarea").fill("keep it");
  await gone.getByRole("button", { name: "Send" }).click();
  await until(async () => (await threadsShown(page.locator(".stack-pr.is-current"))).keys.some((key) => key.startsWith("is-from-you|src/gone.ts")), 5_000);
  await holds("a note answered where no chapter holds it moves on the PR's pill too");
  await gone.getByRole("button", { name: "Close conversation" }).click();
  await until(async () => (await threadsShown(page.locator(".stack-pr.is-current"))).keys.some((key) => key.startsWith("is-resolved|src/gone.ts")), 5_000);
  await holds("...as does one closed");
  // every file read: the chapters fold to their headings, the files to pills
  for (const box of await page.locator(".tree-group-head input.tick").all()) {
    if (!(await box.isChecked())) await box.click();
    await sleep(300);
  }
  await holds("read to the end, the folded chapters and the pills still add up");
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AL: editing is never refused - a save merges with what changed under
   it, only a same-line clash asks; a server restart's new token is picked up
   without a word; nothing the page doesn't edit goes into review edits; a
   file read then changed is a whole row again, from the first paint ------- */
const scenarioAL = async () => {
  const S = "AL";
  const repo = fresh("repo-al");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const nine = (prefix, change = {}) => Array.from({ length: 9 }, (_, index) => change[index + 1] ?? `${prefix}${index + 1}`).join("\n") + "\n";
  write(repo, { "m.ts": nine("m"), "n.ts": nine("n") });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "m.ts": nine("m", { 1: "m1 first" }), "n.ts": nine("n", { 1: "n1 first" }) });
  sh("git commit -qam first", repo);
  const first = git("rev-parse HEAD");
  write(repo, { "m.ts": nine("m", { 1: "m1 first", 9: "m9 second" }) });
  sh("git commit -qam second", repo);
  const { html } = build(
    repo,
    "al",
    { meta: { title: "AL" }, groups: [{ title: "Both", items: [{ path: "m.ts", status: "M" }, { path: "n.ts", status: "M" }] }] },
    `--mode pr --base main --head HEAD --id al-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const everyToast = [];
  page.on("console", () => {});
  const keepToasts = async (on) => everyToast.push(...(await toasts(on)));
  /** puts the cursor at the end of a line of a row's editor and types there */
  const typeAt = async (on, key, line, text) => {
    const path = key.slice(key.lastIndexOf(":") + 1);
    const toggle = on.locator(`.row[data-path="${path}"] .diff-toggle`).first();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await until(() => model(on, "modified", key));
    await on.evaluate(
      ([key, line]) => {
        const editor = window.monaco.editor.getEditors().find((candidate) => decodeURIComponent(candidate.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${key}`);
        editor.setPosition({ lineNumber: line, column: editor.getModel().getLineMaxColumn(line) });
        editor.focus();
      },
      [key, line],
    );
    await on.keyboard.type(text);
  };
  const disk = (path) => readFileSync(join(repo, path), "utf8");

  /** one part of the scenario: one that throws - on an older page, say -
      fails here and lets the parts after it run */
  const part = async (name, body) => {
    try {
      await body();
    } catch (error) {
      check(S, `${name}: ran to the end`, false, String(error?.message ?? error).split("\n")[0]);
    }
  };

  // ---- a save to a file changed on disk since: merged, never refused
  await part("a save to a file changed on disk since: merged, never refuse", async () => {
    await typeAt(page, "m.ts", 3, " mine");
    writeFileSync(join(repo, "m.ts"), disk("m.ts").replace("m7\n", "m7 theirs\n"));
    const merged = await until(() => (disk("m.ts").includes("m3 mine") && disk("m.ts").includes("m7 theirs") ? true : undefined), 8_000);
    check(S, "a save to a file changed on disk since is merged with that change", merged === true, disk("m.ts"));
    const shown = await until(async () => ((await model(page, "modified", "m.ts"))?.includes("m7 theirs") ? true : undefined), 6_000);
    check(S, "...and the editor shows the merged file", shown === true, JSON.stringify(await model(page, "modified", "m.ts")));
    await keepToasts(page);
    check(S, "...with no question asked", !everyToast.some((text) => text.includes("m.ts") && !text.includes("updated")), JSON.stringify(everyToast));
    // whatever an older page asked, answered, so the rest of the scenario runs
    await page.locator(".toast button", { hasText: /Overwrite on disk|Keep mine/ }).first().click({ timeout: 2_000 }).catch(() => undefined);
    sh("git checkout -q -- m.ts", repo);
    await sleep(2500);
  });

  // ---- the same lines changed on both sides: the reader picks
  await part("the same lines changed on both sides: the reader picks", async () => {
    await typeAt(page, "m.ts", 5, " mine");
    writeFileSync(join(repo, "m.ts"), disk("m.ts").replace("m5\n", "m5 theirs\n"));
    const asked = await until(async () => ((await toasts(page)).some((text) => text.includes("Which should it be")) ? true : undefined), 8_000);
    check(S, "a save clashing with a change on the same lines asks which to keep", asked === true, JSON.stringify(await toasts(page)));
    await page.locator(".toast button", { hasText: /Keep mine|Overwrite on disk/ }).first().click({ timeout: 5_000 }).catch(() => undefined);
    const kept = await until(() => (disk("m.ts").includes("m5 mine\n") && !disk("m.ts").includes("m5 theirs") ? true : undefined), 6_000);
    check(S, "...and Keep mine writes the edit over it", kept === true, disk("m.ts"));
  });

  // ---- a server restart's new token: picked up, the save goes through
  await part("a server restart's new token: picked up, the save goes throu", async () => {
    await page.evaluate(() => {
      window.__reviewServer.token = "from-a-server-that-restarted";
    });
    await typeAt(page, "n.ts", 4, " after restart");
    const landed = await until(() => (disk("n.ts").includes("n4 after restart") ? true : undefined), 8_000);
    check(S, "a page holding a stale token saves anyway, taking the server's token", landed === true && (await page.evaluate(() => window.__reviewServer.token)) !== "from-a-server-that-restarted", disk("n.ts"));
    await keepToasts(page);
    check(S, "...without a word about it", !everyToast.some((text) => /token|reload/i.test(text)), JSON.stringify(everyToast));
    sh("git checkout -q -- m.ts n.ts", repo);
    await sleep(2500);
  });

  // ---- a save sent while the last is still out: the reader's own two edits never clash
  await part("a save sent while the last is still out: never a question", async () => {
    const slow = async (route) => {
      await sleep(2_000);
      await route.continue().catch(() => undefined);
    };
    await page.route("**/save?*", slow);
    await typeAt(page, "m.ts", 3, " one");
    // the first save is out by now, and slow to answer
    await sleep(1_100);
    await page.keyboard.type(" two");
    const landed = await until(() => (disk("m.ts").includes("m3 one two\n") ? true : undefined), 12_000);
    await sleep(1_000);
    const asked = (await toasts(page)).filter((text) => text.includes("Which should it be"));
    await page.unroute("**/save?*", slow);
    check(S, "an edit saved while the last save is still out lands after it", landed === true, disk("m.ts"));
    check(S, "...and the reader isn't asked to choose between their own two edits", asked.length === 0, JSON.stringify(asked));
    await page.locator(".toast button", { hasText: /Keep mine/ }).first().click({ timeout: 2_000 }).catch(() => undefined);
    sh("git checkout -q -- m.ts", repo);
    await sleep(2500);
  });

  // ---- a save whose answer was lost (the server restarting): it was the reader's own
  await part("a save whose answer was lost: never a question", async () => {
    // written, but the page never hears back - until it has typed on
    const loseAnswers = async (route) => {
      if (String(route.request().postData()).includes("two")) {
        await route.continue().catch(() => undefined);
        return;
      }
      await route.fetch().catch(() => undefined);
      await route.abort().catch(() => undefined);
    };
    await page.route("**/save?*", loseAnswers);
    await typeAt(page, "n.ts", 5, " one");
    await until(() => (disk("n.ts").includes("n5 one\n") ? true : undefined), 6_000);
    await sleep(1_000);
    await page.keyboard.type(" two");
    const landed = await until(() => (disk("n.ts").includes("n5 one two\n") ? true : undefined), 12_000);
    await sleep(1_000);
    const asked = (await toasts(page)).filter((text) => text.includes("Which should it be"));
    await page.unroute("**/save?*", loseAnswers);
    check(S, "an edit after a save whose answer was lost lands", landed === true, disk("n.ts"));
    check(S, "...without asking to choose between it and that lost save", asked.length === 0, JSON.stringify(asked));
    await page.locator(".toast button", { hasText: /Keep mine/ }).first().click({ timeout: 2_000 }).catch(() => undefined);
    sh("git checkout -q -- m.ts n.ts", repo);
    await sleep(2500);
  });

  // ---- a page that never heard of edits kept since: its save merges with them
  await part("a page that never heard of edits kept since: its save merges", async () => {
    await page.locator(".commit-bar .commit-step", { hasText: first.slice(0, 7) }).click();
    await sleep(1500);
    const behind = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await behind.goto(`http://127.0.0.1:${server.port}/?commit=${first}`);
    await behind.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    // a second page on the same commit, typed into as well
    await typeAt(page, `${first}:n.ts`, 2, " here");
    const keptHere = await until(() => keptEdits(repo, "feature", first) || undefined);
    check(S, "an edit to a commit is kept as that commit's review edits", keptHere !== undefined && git(`show ${keptHere}:n.ts`).includes("n2 here"));
    await typeAt(behind, `${first}:n.ts`, 8, " there");
    const both = await until(() => {
      const at = keptEdits(repo, "feature", first);
      return at !== "" && git(`show ${at}:n.ts`).includes("n2 here") && git(`show ${at}:n.ts`).includes("n8 there") ? true : undefined;
    }, 8_000);
    check(S, "a page that never saw edits kept since saves into them, merged, not refused", both === true, git(`show ${keptEdits(repo, "feature", first) || first}:n.ts`));
    await keepToasts(behind);
    check(S, "...without a word of refusal", !everyToast.some((text) => /isn't saved|not saved|refused|reload/i.test(text)), JSON.stringify(everyToast));
    await behind.close();
    check(S, "saving into review edits leaves the checkout where it was", git("rev-parse --abbrev-ref HEAD") === "feature" && sh("git status --porcelain", repo).trim() === "", sh("git status --porcelain", repo));
  });

  // ---- an agent's checkout on those edits: what it changes goes in, a tool's leftovers don't
  await part("an agent's checkout on those edits: what it changes goes in,", async () => {
    sh(`git checkout -q --detach ${keptEdits(repo, "feature", first)}`, repo);
    mkdirSync(join(repo, ".temp"), { recursive: true });
    writeFileSync(join(repo, ".temp", "cli-latest"), "v1\n");
    writeFileSync(join(repo, "n.ts"), disk("n.ts").replace("n6\n", "n6 by the agent\n"));
    const folded = await until(() => {
      const at = keptEdits(repo, "feature", first);
      return at !== "" && git(`show ${at}:n.ts`).includes("n6 by the agent") ? at : undefined;
    }, 8_000);
    check(S, "a change made in a checkout on the review edits goes into them", folded !== undefined);
    check(S, "...but an untracked file never does", folded !== undefined && sh(`git ls-tree -r --name-only ${folded}`, repo).split("\n").every((path) => !path.startsWith(".temp")), folded === undefined ? "" : sh(`git ls-tree -r --name-only ${folded}`, repo));
    sh("git checkout -q --force feature", repo);
    sh("rm -r .temp", repo);
  });

  // ---- read, then changed since: half read, a whole row - from the first paint
  await part("read, then changed since: half read, a whole row - from the ", async () => {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    const treeFile = page.locator('.tree[role=tree] .tree-file[aria-label="m.ts"]');
    await treeFile.locator("input.tick").click();
    await sleep(600);
    check(S, "a read file is a pill in the contents", ((await treeFile.getAttribute("class")) ?? "").includes("is-ticked"));
    writeFileSync(join(repo, "m.ts"), disk("m.ts").replace("m2\n", "m2 changed after reading\n"));
    const unpilled = await until(async () => {
      const classes = (await treeFile.getAttribute("class")) ?? "";
      return classes.includes("is-changed") && !classes.includes("is-ticked") ? true : undefined;
    }, 8_000);
    check(S, "...and changed since it was read, a whole row again, marked half", unpilled === true, await treeFile.getAttribute("class"));
    // what the contents first draws, on a fresh load, of a file read then changed
    await page.addInitScript(() => {
      window.__firstSeen = undefined;
      new MutationObserver(() => {
        const found = document.querySelector('.tree[role=tree] .tree-file[aria-label="m.ts"]');
        if (found !== null && window.__firstSeen === undefined) {
          window.__firstSeen = found.className;
        }
      }).observe(document, { subtree: true, childList: true });
    });
    // a tick written as the page loads: posted, as pages did, or sent as an
    // action over its socket - or the server writing the ticks file itself
    const tickWrites = [];
    const countTickWrites = (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/ticks") tickWrites.push(request.url());
    };
    const countTickActions = (socket) =>
      socket.on("framesent", ({ payload }) => {
        if (/"action":"tick"/.test(String(payload))) tickWrites.push(String(payload));
      });
    const ticksFile = join(ROOT, shellOf(html)[0].reviewId, "ticks.json");
    const ticksBefore = readFileSync(ticksFile, "utf8");
    page.on("request", countTickWrites);
    page.on("websocket", countTickActions);
    await page.reload();
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(2500);
    const firstSeen = await page.evaluate(() => window.__firstSeen ?? "");
    check(S, "a fresh load first draws a file read then changed as half read, never as read", firstSeen.includes("is-changed") && !firstSeen.includes("is-ticked"), firstSeen);
    await sleep(2500);
    page.off("request", countTickWrites);
    page.off("websocket", countTickActions);
    check(S, "loading a review writes no ticks", tickWrites.length === 0 && readFileSync(ticksFile, "utf8") === ticksBefore, `${tickWrites.length} writes`);
  });

  // ---- a page left open: it polls nothing, what changes comes over its socket
  await part("a page left open polls nothing", async () => {
    const asked = [];
    const sockets = [];
    const countAsks = (request) => {
      const url = new URL(request.url());
      if (url.port === String(server.port) && request.resourceType() !== "websocket") asked.push(url.pathname);
    };
    const countSockets = (socket) => sockets.push(socket.url());
    page.on("request", countAsks);
    page.on("websocket", countSockets);
    await sleep(9_000);
    page.off("request", countAsks);
    page.off("websocket", countSockets);
    check(S, "a page left open asks the server for nothing, and keeps the one socket it has", asked.length === 0 && sockets.length === 0, JSON.stringify({ asked, sockets }));
    sh("git checkout -q -- m.ts", repo);
  });

  // ---- an editor going away with an edit not yet saved: saved all the same
  await part("an editor going away with an edit not yet saved", async () => {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    await openDiff(page, "n.ts");
    const blockSaves = (route) => route.abort();
    await page.route("**/save?*", blockSaves);
    await typeAt(page, "n.ts", 3, " typed then left");
    await sleep(800);
    // reading one commit instead: every row of the whole PR goes
    await page.locator(".commit-bar .commit-step", { hasText: first.slice(0, 7) }).click();
    await sleep(1500);
    await page.unroute("**/save?*", blockSaves);
    const landed = await until(() => (disk("n.ts").includes("n3 typed then left") ? true : undefined), 10_000);
    check(S, "an edit whose editor goes away before it is saved is saved anyway", landed === true, disk("n.ts"));
    sh("git checkout -q -- n.ts", repo);
    await sleep(2500);
  });

  // ---- a reload: the page comes back as the reader left it
  await part("a reload: the page comes back as the reader left it", async () => {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(1500);
    await untickAll(page);
    await page.locator('.row[data-path="n.ts"] .caret').first().click();
    await sleep(600);
    const before = await page.locator('.row[data-path="n.ts"] .caret').first().getAttribute("aria-expanded");
    await page.reload();
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(2000);
    const after = await page.locator('.row[data-path="n.ts"] .caret').first().getAttribute("aria-expanded");
    check(S, "a reload keeps a file the reader folded folded", before === "false" && after === "false", `${before} -> ${after}`);
  });

  // ---- the page's own code updated under it: taken in by itself, nothing typed lost
  await part("the page's own code updated under it: taken in by itself, no", async () => {
    await page.evaluate(() => (window.__oldCode = true));
    writeFileSync(html, readFileSync(html, "utf8").replace('<script type="module">', '<script type="module">/* a newer page */'));
    // the reader moving about the page: never taken in under them
    for (let step = 0; step < 6; step += 1) {
      await page.mouse.move(300 + step * 20, 400);
      await sleep(1_000);
    }
    check(S, "a page whose code is updated under it waits while the reader is using it", await page.evaluate(() => window.__oldCode === true).catch(() => false));
    const caret = page.locator('.row[data-path="n.ts"] .caret').first();
    if ((await caret.getAttribute("aria-expanded")) === "false") await caret.click();
    await openDiff(page, "n.ts");
    const blockSaves = (route) => route.abort();
    await page.route("**/save?*", blockSaves);
    await typeAt(page, "n.ts", 7, " before the update");
    // the reader gone to another tab
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await sleep(6_000);
    check(S, "...and while an edit can't be saved, the reader away or not", await page.evaluate(() => window.__oldCode === true).catch(() => false));
    await keepToasts(page);
    await page.unroute("**/save?*", blockSaves);
    const updated = await until(async () => ((await page.evaluate(() => window.__oldCode === true).catch(() => true)) ? undefined : true), 15_000);
    check(S, "...then, the reader away and every edit saved, takes the new code in by itself", updated === true);
    check(S, "...with the edit saved first", disk("n.ts").includes("n7 before the update"), disk("n.ts"));
    await page.waitForSelector(".row", { state: "attached" });
    sh("git checkout -q -- n.ts", repo);
  });

  await keepToasts(page);
  check(S, "nothing in all this told the reader to reload", !everyToast.some((text) => /reload/i.test(text)), JSON.stringify(everyToast));
  const unexpected = errors.filter((error) => !error.includes("status of 409") && !error.includes("status of 403") && !error.includes("net::ERR_FAILED"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AM: nothing is rebuilt under the reader -------------------------------
   Only what changed is drawn again, and nothing the reader is using is ever
   built again from scratch: closing the contents, a window crossing the
   overlay width, a click in the contents, a poll that changed another file,
   an agent editing the file open - each leaves every open editor as it was
   (the same editor, its cursor, its unsaved text), and the file the reader
   chose stays the one being read. */
const scenarioAM = async () => {
  const S = "AM";
  const repo = fresh("repo-am");
  gitInit(repo);
  const long = (prefix, change = {}) => Array.from({ length: 80 }, (_, index) => change[index + 1] ?? `${prefix} line ${index + 1}`).join("\n") + "\n";
  const names = Array.from({ length: 10 }, (_, index) => `f${index}.ts`);
  write(repo, Object.fromEntries(names.map((name) => [name, long(name)])));
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, Object.fromEntries(names.map((name) => [name, long(name, { 3: `${name} changed`, 60: `${name} changed late` })])));
  sh("git commit -qam change", repo);
  const { html } = build(
    repo,
    "am",
    { meta: { title: "AM" }, groups: [{ title: "All", items: names.map((path) => ({ path, status: "M" })) }] },
    `--mode pr --base main --head HEAD --id am-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.setViewportSize({ width: 1400, height: 900 });
  await sleep(1500);
  const disk = (path) => readFileSync(join(repo, path), "utf8");

  /** marks a row's editor, so finding the mark again says it is the same one */
  const mark = (key, line, column) =>
    page.evaluate(
      ([wanted, lineNumber, col]) => {
        const editor = window.monaco.editor.getEditors().find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${wanted}`);
        if (editor === undefined) return false;
        editor.__mark = wanted;
        editor.setPosition({ lineNumber, column: col });
        editor.focus();
        return true;
      },
      [key, line, column],
    );
  const marked = (key) =>
    page.evaluate((wanted) => {
      const editor = window.monaco.editor.getEditors().find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === `inmemory://review/modified/${wanted}`);
      return editor === undefined ? { same: false } : { same: editor.__mark === wanted, line: editor.getPosition()?.lineNumber, value: editor.getModel()?.getValue() ?? "" };
    }, key);

  await openDiff(page, "f1.ts");
  await mark("f1.ts", 40, 3);
  // an edit that can't be saved yet: the server's saves held up
  const holdSaves = (route) => route.abort();
  await page.route("**/save?*", holdSaves);
  await page.keyboard.type("// unsaved ");
  await sleep(400);
  const typed = await marked("f1.ts");

  // ---- the contents closed and opened again
  await page.locator(".contents-hide").click();
  await sleep(600);
  await page.locator(".contents-tab").click();
  await sleep(600);
  const afterContents = await marked("f1.ts");
  check(S, "closing and opening the contents keeps every open editor, its cursor and its unsaved edit", afterContents.same && afterContents.line === typed.line && afterContents.value.includes("// unsaved"), JSON.stringify({ ...afterContents, value: undefined }));
  const tree = page.locator('.sidebar .tree[role="tree"]');
  check(S, "...and the contents comes back, its list and all", (await tree.locator(".tree-file").count()) === names.length);

  // ---- the window crossing the width the contents overlays at, and back
  await page.setViewportSize({ width: 800, height: 900 });
  await sleep(800);
  await page.setViewportSize({ width: 1400, height: 900 });
  await sleep(800);
  const afterResize = await marked("f1.ts");
  check(S, "a window resized across the overlay width keeps every open editor, its cursor and its unsaved edit", afterResize.same && afterResize.line === typed.line && afterResize.value.includes("// unsaved"), JSON.stringify({ ...afterResize, value: undefined }));
  await page.unroute("**/save?*", holdSaves);
  await until(() => (disk("f1.ts").includes("// unsaved") ? true : undefined), 8_000);
  sh("git checkout -q -- f1.ts", repo);
  await sleep(2500);

  // ---- a file clicked in the contents: it is the one read, and stays so
  if ((await tree.count()) === 0 || !(await tree.isVisible())) await page.locator(".contents-tab").click().catch(() => undefined);
  await tree.locator('.tree-file[aria-label="f7.ts"]').click();
  await sleep(3_000);
  const activeNow = () => page.locator(".sidebar .tree-file.is-active").getAttribute("aria-label").catch(() => null);
  const inUrl = () => page.evaluate(() => new URLSearchParams(location.search).get("file"));
  check(S, "a file clicked in the contents is still the one being read once its editor and the scroll have settled", (await activeNow()) === "f7.ts" && (await inUrl()) === "f7.ts", `${await activeNow()} ${await inUrl()}`);
  check(S, "...put at the top of the reading, under the header", await page.evaluate(() => {
    const row = document.querySelector('.row[data-path="f7.ts"]');
    const header = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
    return row !== null && Math.abs(row.getBoundingClientRect().top - header) < 40;
  }));
  // its diff closed: the row short, the next file where the reading is -
  // still the file chosen, until the reader moves on
  await page.locator('.row[data-path="f7.ts"] .diff-toggle').click();
  await sleep(1500);
  check(S, "...and stays the one being read with its diff closed, the next file where it was", (await activeNow()) === "f7.ts", String(await activeNow()));
  // another file changing on disk: the poll takes it in, and the reading stays
  writeFileSync(join(repo, "f2.ts"), disk("f2.ts").replace("f2.ts line 10\n", "f2.ts line 10 by an agent\n"));
  await sleep(5_000);
  check(S, "...and a poll taking in a change to another file doesn't move the file being read", (await activeNow()) === "f7.ts" && (await inUrl()) === "f7.ts", `${await activeNow()} ${await inUrl()}`);
  sh("git checkout -q -- f2.ts", repo);
  await sleep(2500);
  // the reader scrolling on: what they scroll to is the one read
  const scrolledFrom = await page.evaluate(() => window.scrollY);
  await page.mouse.move(800, 450);
  await page.mouse.wheel(0, -600);
  await sleep(1500);
  const band = await page.evaluate(() =>
    [...document.querySelectorAll(".row")].map((row) => `${row.getAttribute("data-path")}@${Math.round(row.getBoundingClientRect().top)}-${Math.round(row.getBoundingClientRect().bottom)}`).join(" "),
  );
  check(S, "...until the reader scrolls on, and then the file they scroll to is the one read", (await activeNow()) !== "f7.ts" && (await activeNow()) !== null, `${await activeNow()} scrolled ${scrolledFrom}->${await page.evaluate(() => window.scrollY)} ${band}`);

  // ---- an agent editing the file open: an edit, the reader's place kept
  await openDiff(page, "f7.ts");
  await mark("f7.ts", 50, 4);
  writeFileSync(join(repo, "f7.ts"), disk("f7.ts").replace("f7.ts line 10\n", "f7.ts line 10 by an agent\n"));
  const tookIn = await until(async () => ((await marked("f7.ts")).value.includes("line 10 by an agent") ? true : undefined), 8_000);
  const afterAgent = await marked("f7.ts");
  check(S, "an agent's edit to the file being read is taken in without moving the reader's cursor", tookIn === true && afterAgent.same && afterAgent.line === 50, JSON.stringify({ ...afterAgent, value: undefined }));
  const undone = await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((e) => decodeURIComponent(e.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/f7.ts");
    editor?.trigger("e2e", "undo", null);
    return editor?.getModel()?.getValue() ?? "";
  });
  check(S, "...and it can be undone", !undone.includes("line 10 by an agent"));
  sh("git checkout -q -- f7.ts", repo);
  await sleep(2500);

  const unexpected = errors.filter((error) => !error.includes("net::ERR_FAILED"));
  check(S, "no page errors", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AU: several agents listening on one review, each note sent to one -----
   each agent names itself (awaitNotes.ts --as); each note's picker offers
   them, or an @name in it sends it; one sent to any agent goes to the first
   to claim it, and one sent to no agent to none - the reviewer's own;
   whoever has a thread hears the reviewer's next word on it */
const scenarioAU = async () => {
  const S = "AU";
  const repo = fresh("repo-au");
  gitInit(repo);
  const lines = (name, changed = {}) => `${Array.from({ length: 9 }, (_, at) => changed[at + 1] ?? `const ${name}${at + 1} = ${at + 1};`).join("\n")}\n`;
  write(repo, { "a.ts": lines("a") });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": lines("a", { 2: "const a2 = 20;", 4: "const a4 = 40;", 6: "const a6 = 60;", 8: "const a8 = 80;" }) });
  sh("git commit -qam change", repo);
  const id = `au-${Date.now()}`;
  const { html } = build(repo, "au", { meta: { title: "AU" }, groups: [{ title: "A", items: [{ path: "a.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id ${id}`);
  const notesFile = join(ROOT, id, "notes.json");
  mkdirSync(join(ROOT, id), { recursive: true });
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);

  /** an agent waiting for notes - named, or the one way there was before */
  const listen = (name) => {
    const child = spawn(process.execPath, [`${SKILL}/awaitNotes.ts`, "--notes", notesFile, ...(name === undefined ? [] : ["--as", name])], { stdio: ["ignore", "pipe", "pipe"] });
    let heard = "";
    child.stdout.on("data", (chunk) => (heard += chunk));
    return { child, heard: () => heard };
  };
  const ed = listen("ed");
  const bob = listen("bob");
  const unnamed = listen(undefined);

  await openDiff(page, "a.ts");
  /** writes a note as a reviewer does - Alt+N on the line, the agent picked
      if `to`, typed, sent - in the note's own box */
  const zoneOf = (text) => page.locator(".note-zone", { hasText: text });
  const writeNote = async (line, text, to) => {
    await page.evaluate((line) => {
      const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts");
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.focus();
    }, line);
    await page.keyboard.press("Alt+KeyN");
    await until(() => page.evaluate(() => document.activeElement?.closest(".note-zone") != null && document.activeElement.tagName === "TEXTAREA"));
    const zone = await page.evaluateHandle(() => document.activeElement.closest(".note-zone"));
    if (to !== undefined) {
      await (await zone.$(".note-to select")).selectOption(to);
      await (await zone.$("textarea")).focus();
    }
    await page.keyboard.type(text);
    await page.keyboard.press("ControlOrMeta+Enter");
    await sleep(300);
  };
  /** says something more on the thread with `text` in it */
  const sayOn = async (text, said, to) => {
    if (to !== undefined) await zoneOf(text).locator(".note-to select").selectOption(to);
    await zoneOf(text).locator("textarea").fill(said);
    await zoneOf(text).locator("textarea").press("ControlOrMeta+Enter");
    await sleep(300);
  };
  const pending = (text) => zoneOf(text).locator(".note-pending").innerText().catch(() => "");
  const whoHeard = (text) => [["ed", ed], ["bob", bob], ["unnamed", unnamed]].filter(([, agent]) => agent.heard().includes(text)).map(([name]) => name);

  // 1. the picker: every named agent listening, and any agent
  await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts");
    editor.setPosition({ lineNumber: 8, column: 1 });
    editor.focus();
  });
  await page.keyboard.press("Alt+KeyN");
  const offered = await until(async () => {
    const options = await page.locator(".note-zone .note-to option").allInnerTexts();
    return options.length === 4 ? options : undefined;
  }, 15_000);
  check(S, "a note's picker offers each named agent listening, any agent, and none", JSON.stringify(offered) === '["any agent","bob","ed","no agent — just for you"]', JSON.stringify(await page.locator(".note-zone .note-to option").allInnerTexts()));
  await page.keyboard.press("Escape");
  await page.locator(".note-zone button", { hasText: "Cancel" }).click().catch(() => {});

  // 2. sent to one agent: that one hears it, and the thread says so
  await writeNote(2, "rename a2 please", "bob");
  await until(() => (bob.heard().includes("rename a2") ? true : undefined), 10_000);
  await sleep(1500);
  check(S, "a note sent to one agent reaches that agent, and no other", JSON.stringify(whoHeard("rename a2")) === '["bob"]', JSON.stringify(whoHeard("rename a2")));
  check(S, "...told it is for them, with how to answer as themselves", bob.heard().includes("new review note(s) for bob") && bob.heard().includes("reply.ts --notes") && bob.heard().includes("--as bob"), bob.heard().slice(0, 300));
  check(S, "...and the thread says who it went to", /sent to bob/.test(await pending("rename a2")), await pending("rename a2"));

  // 3. sent to no agent: exactly one of them has it
  await writeNote(4, "tidy a4 up");
  const first = await until(() => (whoHeard("tidy a4").length > 0 ? true : undefined), 10_000);
  await sleep(1500);
  check(S, "a note sent to any agent reaches exactly one of them - unnamed or not", first === true && whoHeard("tidy a4").length === 1, JSON.stringify(whoHeard("tidy a4")));
  const claimer = whoHeard("tidy a4")[0];
  // an unnamed agent's claim isn't named: one unnamed agent reads as it always did
  const says = claimer === "unnamed" ? "sent — waiting for an agent to notice" : `sent to ${claimer}`;
  const shown = await until(async () => ((await pending("tidy a4")).includes(says) ? true : undefined), 5_000);
  check(S, "...and the thread says which has it", shown === true, `${claimer}: ${await pending("tidy a4")}`);

  // 3b. sent to no agent at all: the reviewer's own, handed to none
  await writeNote(9, "remember why a9 is 9", "(no agent)");
  await sleep(3_000);
  check(S, "a note sent to no agent reaches none of them", whoHeard("remember why a9").length === 0, JSON.stringify(whoHeard("remember why a9")));
  check(S, "...is kept with the review all the same", readFileSync(notesFile, "utf8").includes("remember why a9"));
  check(S, "...isn't in the notes an agent reads", !readFileSync(join(ROOT, id, "notes.md"), "utf8").includes("remember why a9") && readFileSync(join(ROOT, id, "notes.md"), "utf8").includes("rename a2"), readFileSync(join(ROOT, id, "notes.md"), "utf8").slice(0, 300));
  check(S, "...and its thread says it is kept for the reviewer, waiting on nobody", /kept for you/.test(await pending("remember why a9")) && !/waiting/.test(await pending("remember why a9")), await pending("remember why a9"));
  await sayOn("remember why a9", "ed, over to you on a9", "ed");
  await until(() => (ed.heard().includes("over to you on a9") ? true : undefined), 10_000);
  check(S, "...until it is sent on to an agent, which then hears it", JSON.stringify(whoHeard("over to you on a9")) === '["ed"]' && /sent to ed|ed is on it/.test(await pending("remember why a9")), `${JSON.stringify(whoHeard("over to you on a9"))} ${await pending("remember why a9")}`);

  // 4. an agent's reply says which agent it is; the next word goes back to it
  execFileSync(process.execPath, [`${SKILL}/reply.ts`, "--notes", notesFile, "--as", "bob", "--path", "a.ts", "--line", "2", "--text", "renamed it"]);
  const signed = await until(async () => ((await zoneOf("renamed it").locator(".note-from-agent .note-who").textContent().catch(() => "")) === "bob" ? true : undefined), 8_000);
  check(S, "an agent's reply says which agent wrote it", signed === true, await zoneOf("renamed it").locator(".note-who").allInnerTexts().then(JSON.stringify).catch(() => "no thread"));
  await sayOn("renamed it", "thanks - and a3 too");
  await until(() => (bob.heard().includes("a3 too") ? true : undefined), 10_000);
  await sleep(1500);
  check(S, "the reviewer's next word on a thread goes to the agent that has it", JSON.stringify(whoHeard("a3 too")) === '["bob"]', JSON.stringify(whoHeard("a3 too")));

  // 5. an @name in the note sends it to that agent
  await writeNote(6, "@ed have a look at a6");
  await until(() => (ed.heard().includes("look at a6") ? true : undefined), 10_000);
  await sleep(1500);
  check(S, "an @name in a note sends it to that agent", JSON.stringify(whoHeard("look at a6")) === '["ed"]', JSON.stringify(whoHeard("look at a6")));

  // 6. picked again, the thread goes to the agent picked
  await sayOn("renamed it", "ed, take this one over", "ed");
  await until(() => (ed.heard().includes("take this one over") ? true : undefined), 10_000);
  await sleep(1500);
  check(S, "a thread sent on to another agent reaches that one instead", JSON.stringify(whoHeard("take this one over")) === '["ed"]', JSON.stringify(whoHeard("take this one over")));
  const kept = JSON.parse(readFileSync(notesFile, "utf8"))["a.ts"]?.find((note) => note.line === 2);
  check(S, "...the thread now ed's", kept?.to === "ed" && /sent to ed/.test(await pending("take this one over")), `${kept?.to} / ${await pending("take this one over")}`);

  // 7. an agent that stops listening is said to be busy, not gone
  bob.child.kill("SIGTERM");
  const busy = await until(async () => ((await zoneOf("tidy a4").locator(".note-to option").allInnerTexts()).includes("bob (busy)") ? true : undefined), 15_000);
  check(S, "an agent that stops listening shows as busy in the picker", busy === true, JSON.stringify(await zoneOf("tidy a4").locator(".note-to option").allInnerTexts()));

  for (const agent of [ed, bob, unnamed]) agent.child.kill();
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AT: an old tick, from before ids were of the change alone ------------
   an old tick's id is of both sides whole and kept nothing of them: once the
   diff moved on, nothing said what changed since. What it was of is found
   again in git - here only the reflog has it, the commit amended since - so
   the half tick shows what changed. A review of one commit keeps its files'
   ticks as they are; a PR's are of its commits' files (readTree.ts), and
   its old ticks of files read whole a one-off migration's to carry over */
const scenarioAT = async () => {
  const S = "AT";
  const { hashOf } = await import(`${SKILL}/src/sinceTicked.ts`);
  const { createHash } = await import("node:crypto");
  const repo = fresh("repo-at");
  gitInit(repo);
  const before = "const a = 1;\nconst b = 1;\n";
  const ticked = "const a = 2;\nconst b = 1;\n";
  write(repo, { "a.ts": before, "c.ts": "const c = 1;\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": ticked, "c.ts": "const c = 2;\n" });
  sh("git add -A && git commit -qm feature", repo);
  // amended since it was ticked: a.ts's change grew a line
  write(repo, { "a.ts": "const a = 2;\nconst b = 1;\nconst extra = 3;\n" });
  sh("git add -A && git commit -q --amend -m feature", repo);
  const id = `at-${Date.now()}`;
  const { html } = build(repo, "at", { meta: { title: "AT" }, groups: [{ title: "All", items: ["a.ts", "c.ts"].map((path) => ({ path, status: "M" })) }] }, `--mode commit --ref feature --id ${id}`);
  const ticksFile = join(ROOT, id, "ticks.json");
  mkdirSync(join(ROOT, id), { recursive: true });
  const legacy = `${hashOf(before)}:${createHash("sha256").update(ticked, "utf8").digest("hex")}`;
  writeFileSync(ticksFile, JSON.stringify([{ key: "a.ts", sha: legacy }]));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);

  const settled = await until(() => {
    const entry = JSON.parse(readFileSync(ticksFile, "utf8"))[0];
    return entry?.sha?.startsWith("d1:") ? entry : undefined;
  }, 15_000);
  check(S, "an old tick of a diff that changed since is found again in git, and given the id of what it was of", settled !== undefined, readFileSync(ticksFile, "utf8"));
  check(S, "...what it was of kept beside the ticks", settled !== undefined && existsSync(join(ROOT, id, "ticked", `${createHash("sha256").update(settled.sha, "utf8").digest("hex")}.json`)));
  const half = await until(async () => ((await tickBoxOf(page, "a.ts")) === "half" ? true : undefined), 10_000);
  check(S, "...still read, its box half", half === true, await tickBoxOf(page, "a.ts"));
  await openDiff(page, "a.ts");
  const labels = await until(async () => {
    const said = await page.locator('.row[data-path="a.ts"] .tick-label').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    return said.includes("changes since ticked") ? said : undefined;
  }, 10_000);
  check(S, "...and its diff marks what changed since", labels !== undefined && (await page.locator('.row[data-path="a.ts"] .tick-since-new').count()) >= 1, JSON.stringify(labels));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AS: a PR with nothing left to do shrinks when the bar is tight ------
   when the stack bar doesn't fit, a PR read through - none of it changed
   since, no review edits, no conversation open - is its checkbox and its
   number alone, and says the rest on hover */
const scenarioAS = async () => {
  const S = "AS";
  const repo = join(ROOT, "repo-as");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const dir = fresh("stack-as");
  writeFileSync(join(dir, "stack.json"), sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const filesOf = (base, head) =>
    sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t"));
  for (const [base, head] of [["main", "auth"], ["auth", "api"], ["api", "ui"]]) {
    writeFileSync(join(dir, `${head}.groups.json`), JSON.stringify({ meta: { title: head }, groups: [{ title: head, items: filesOf(base, head).map(([status, path]) => ({ path, status: status.charAt(0) })) }] }));
  }
  const html = join(ROOT, "as.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const idOf = Object.fromEntries(shellOf(html).map((review) => [review.key, review.reviewId]));
  for (const id of Object.values(idOf)) {
    mkdirSync(join(ROOT, id), { recursive: true });
    writeFileSync(join(ROOT, id, "ticks.json"), "[]");
    putNotes(id, {});
  }
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  const shrunk = (name) => step(name).locator(".stack-pr-pill.is-shrunk").count();
  // the colours of a PR's number and name, and of a greyed-out text
  const colours = () =>
    page.evaluate(() => {
      const of = (name, part) => {
        const found = [...document.querySelectorAll(".stack-step")].find((each) => each.querySelector(".stack-number")?.textContent?.trim() === name);
        const node = found?.querySelector(part);
        return node === null || node === undefined ? null : getComputedStyle(node).color;
      };
      const probe = document.createElement("span");
      probe.style.color = "var(--ink-faint)";
      document.body.append(probe);
      const faint = getComputedStyle(probe).color;
      probe.remove();
      return { ui: of("ui", ".stack-number"), uiPill: of("ui", "button.stack-pr"), api: of("api", ".stack-number"), faint };
    });

  // the page opens on auth; ui, another PR, is read through from its pill
  const current = async () => (await page.locator(".stack-pr.is-current .stack-number").textContent())?.trim();
  check(S, "(the page opens on auth)", (await current()) === "auth", await current());
  await step("ui").locator("input.tick").click();
  const read = await until(() => step("ui").locator("input.tick").isChecked(), 10_000);
  check(S, "(ui read through, from its pill)", read === true);
  await sleep(1_000);
  check(S, "a PR read through keeps its whole pill while the bar fits", (await shrunk("ui")) === 0);
  const whole = await colours();
  check(S, "...greyed out all the same, so the PRs still to read stand out", whole.ui === whole.faint && whole.uiPill === whole.faint && whole.api !== whole.faint, JSON.stringify(whole));

  await page.setViewportSize({ width: 420, height: 900 });
  const tight = await until(async () => ((await shrunk("ui")) === 1 ? true : undefined), 5_000);
  const pill = step("ui").locator(".stack-pr-pill");
  check(
    S,
    "when the bar doesn't fit, a PR with nothing left to do is its ticked checkbox and its number alone",
    tight === true && (await pill.locator("input.tick").isChecked()) && (await pill.locator(".stack-title, .stack-pr-more, .note-bubble").count()) === 0 && (await pill.innerText()).trim() === "ui",
    `${JSON.stringify(await pill.innerText())} ${await page.evaluate(() => { const nav = document.querySelector(".stack-bar"); return nav === null ? "no bar" : `bar ${nav.scrollWidth}/${nav.clientWidth}, page ${document.documentElement.scrollWidth}/${innerWidth}`; })}`,
  );
  const tightColours = await colours();
  check(S, "...its number greyed out too", tightColours.ui === tightColours.faint && tightColours.api !== tightColours.faint, JSON.stringify(tightColours));
  check(S, "...and says the rest on hover", /every file read, none changed since; no review edits; no conversation open/.test((await pill.getAttribute("title")) ?? ""), await pill.getAttribute("title"));
  check(S, "...while the PR being read, and one not read through, keep their whole pills", (await shrunk("auth")) === 0 && (await shrunk("api")) === 0 && (await step("api").locator(".stack-pr-more").count()) === 1);
  await pill.locator("button.stack-pr").click();
  const switched = await until(async () => ((await current()) === "ui" ? true : undefined), 10_000);
  check(S, "...and a shrunk PR's number still switches to it", switched === true, await current());
  check(S, "...where, being read now, it is whole again", (await shrunk("ui")) === 0);
  await step("auth").locator("button.stack-pr").click();
  await until(async () => ((await current()) === "auth" ? true : undefined), 10_000);

  await page.setViewportSize({ width: 420, height: 900 });
  await until(async () => ((await shrunk("ui")) === 1 ? true : undefined), 5_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const roomy = await until(async () => ((await shrunk("ui")) === 0 ? true : undefined), 5_000);
  check(S, "it grows back once there's room for the whole bar", roomy === true);

  // a conversation open on it: it isn't done with, however tight the bar
  await page.setViewportSize({ width: 420, height: 900 });
  await until(async () => ((await shrunk("ui")) === 1 ? true : undefined), 5_000);
  putNotes(idOf.ui, { [filesOf("api", "ui")[0][1]]: [{ line: 1, messages: [{ from: "reviewer", text: "why?" }] }] });
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  const talking = await until(async () => ((await step("ui").locator(".note-bubble").count()) > 0 ? true : undefined), 20_000);
  check(S, "a PR read through with a conversation open keeps its whole pill, however tight the bar", talking === true && (await shrunk("ui")) === 0, `${await shrunk("ui")} shrunk`);

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AR: GitHub tells the server when a PR changes ------------------------
   gh event listen holds a stream open on the PR the page reads: the server
   reads the PR as the stream attaches and again only when it says
   something happened - never on a timer. Here gh is a stand-in on the
   server's PATH: its stream prints what the test appends to a file, its
   GraphQL answers what the test writes, and it logs what it was asked */
const scenarioAR = async () => {
  const S = "AR";
  const repo = fresh("repo-ar");
  gitInit(repo);
  write(repo, { "README.md": "ar\n" });
  sh("git add -A && git commit -qm trunk && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 1;\n" });
  sh("git add -A && git commit -qm 'feature: add a'", repo);

  const fake = fresh("fake-gh-ar");
  writeFileSync(
    join(fake, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(fake)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ").replace(/\\s+/g, " ").slice(0, 120) + "\\n");
const say = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
if (args[0] === "repo" && args[1] === "view") { say({ nameWithOwner: "acme/widgets", url: "https://github.com/acme/widgets" }); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") { say([{ number: 7, state: "OPEN" }]); process.exit(0); }
if (args[0] === "api" && args[1] === "graphql") { say(fs.readFileSync(path.join(dir, "graphql.json"), "utf8")); process.exit(0); }
if (args[0] === "event" && args[1] === "listen") {
  process.stderr.write("Listening for events.\\nChanges made before this point are not reported; read the current state now.\\n");
  const events = path.join(dir, "events.jsonl");
  let sent = 0;
  let orphaned;
  setInterval(() => {
    // left behind by the server: gone a while later, so a run that fails
    // here leaves nothing running - later than the server should end it
    if (process.ppid === 1) orphaned ??= Date.now();
    if (orphaned !== undefined && Date.now() - orphaned > 4000) process.exit(0);
    const lines = fs.existsSync(events) ? fs.readFileSync(events, "utf8").split("\\n").filter(Boolean) : [];
    for (const line of lines.slice(sent)) process.stdout.write(line + "\\n");
    sent = lines.length;
  }, 100);
} else {
  process.stderr.write("fake gh: not this\\n");
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  const said = (texts) => ({
    data: {
      viewer: { login: "me" },
      repository: {
        pullRequest: {
          number: 7, url: "https://github.com/acme/widgets/pull/7", title: "AR", state: "OPEN",
          comments: { nodes: texts.map((body) => ({ author: { login: "someone" }, body, createdAt: "2026-12-27T08:00:00Z", url: "" })) },
          reviews: { nodes: [] },
          reviewThreads: { nodes: [] },
          commits: { nodes: [] },
        },
      },
    },
  });
  writeFileSync(join(fake, "graphql.json"), JSON.stringify(said(["first word"])));
  const asked = (what) => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").split("\n").filter((line) => line.startsWith(what)).length : 0);

  const groups = join(ROOT, "ar.json");
  writeFileSync(groups, JSON.stringify({ meta: { title: "feature" }, groups: [{ title: "x", items: [{ path: "a.ts", status: "A" }] }] }));
  const html = join(ROOT, "ar.html");
  const id = `ar-${Date.now()}`;
  sh(`node ${SKILL}/build.ts --groups ${groups} --out ${html} --repo . --mode pr --base main --head feature --id ${id}`, repo);
  const server = await serve(repo, html, { env: { PATH: `${fake}:${process.env.PATH}` } });
  const { page, errors } = await open(server.port);
  const counts = () => page.locator(".pr-talk-counts").innerText().catch(() => "");

  const first = await until(async () => (/\b1 comment\b/.test(await counts()) ? true : undefined), 15_000);
  check(S, "with gh's events, the server reads the PR itself as its stream attaches", first === true, `${await counts()} | ${existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").split("\n").slice(-6).join(" / ") : "gh never asked"}`);
  check(S, "...and says it is listening", /#7: GitHub tells this server when the PR changes/.test(server.log()), server.log().split("\n").slice(-4).join(" / "));
  check(S, "...and marks the PR as heard, for prComments.ts to leave alone", existsSync(join(ROOT, id, "github.live")));

  // quiet: nothing on GitHub changes, and nothing is asked of it
  const readsBefore = asked("api graphql");
  await sleep(12_000);
  check(S, "while GitHub says nothing, the server asks it nothing", asked("api graphql") === readsBefore && asked("event listen") === 1, `${asked("api graphql") - readsBefore} reads, ${asked("event listen")} streams`);

  // a comment posted on GitHub: the stream says so, and the page shows it
  writeFileSync(join(fake, "graphql.json"), JSON.stringify(said(["first word", "second word"])));
  const toldAt = Date.now();
  appendFileSync(join(fake, "events.jsonl"), `${JSON.stringify({ specversion: "1.0", type: "com.github.pull_request.comment.created.v1", data: { api_url: "https://api.github.com/repos/acme/widgets/issues/comments/1" } })}\n`);
  const second = await until(async () => (/\b2 comments\b/.test(await counts()) ? true : undefined), 10_000);
  check(S, "a comment posted on GitHub shows in the open page as GitHub says so", second === true && Date.now() - toldAt < 5_000, `${Date.now() - toldAt}ms, ${await counts()}`);
  check(S, "...read once for it", asked("api graphql") === readsBefore + 1, `${asked("api graphql") - readsBefore} reads`);

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
  const gone = await until(async () => (sh("ps -eo ppid,command", repo).split("\n").some((line) => line.includes(fake) && line.includes("event listen")) ? undefined : true), 2_000);
  check(S, "the stream ends with the server", gone === true);
};

/* ---- AQ: reading by chapter, one chapter at a time -----------------------
   The page shows only the chapter being read, with the chapters either side
   a click away under it; a file chosen in another chapter shows that one.
   Read by file tree or diff size, every file is on the page, as before. */
const scenarioAQ = async () => {
  const S = "AQ";
  const repo = fresh("repo-aq");
  gitInit(repo);
  write(repo, { "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "a changed\n", "b.ts": "b changed\n", "c.ts": "c changed\n" });
  sh("git commit -qam change", repo);
  const { html } = build(
    repo,
    "aq",
    {
      meta: { title: "AQ" },
      groups: [
        { title: "One", items: [{ path: "a.ts", status: "M" }] },
        { title: "Two", items: [{ path: "b.ts", status: "M" }] },
        { title: "Three", items: [{ path: "c.ts", status: "M" }] },
      ],
    },
    `--mode pr --base main --head HEAD --id aq-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const page = await readerPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  const rows = () => page.locator("main .row").evaluateAll((nodes) => nodes.map((node) => node.dataset.path));
  const shows = async (want) => (await until(async () => (JSON.stringify(await rows()) === JSON.stringify(want) ? true : undefined), 5_000)) === true;
  check(S, "reading by chapter, the page shows only the chapter being read", await shows(["a.ts"]), JSON.stringify(await rows()));
  const next = page.locator(".chapter-nav-next");
  check(S, "...with the next chapter a click away under it", (await next.innerText().catch(() => "")).includes("Chapter 2: Two"), await next.innerText().catch(() => "none"));
  await next.click();
  check(S, "the next chapter shows in place of this one", await shows(["b.ts"]), JSON.stringify(await rows()));
  check(S, "...the one before a click away too", (await page.locator(".chapter-nav-prev").innerText().catch(() => "")).includes("Chapter 1: One"));
  await page.locator('.sidebar .tree-file-link[title="c.ts"]').click();
  check(S, "a file chosen in the contents shows its chapter", await shows(["c.ts"]), JSON.stringify(await rows()));
  check(S, "...the last chapter has no next", (await page.locator(".chapter-nav-next").count()) === 0);
  await page.locator(".sidebar select").selectOption("tree");
  check(S, "read by file tree, every file is on the page, as before", await shows(["a.ts", "b.ts", "c.ts"]), JSON.stringify(await rows()));
  await page.locator(".sidebar select").selectOption("size");
  check(S, "...and by diff size", (await rows()).length === 3, JSON.stringify(await rows()));
  await page.locator(".sidebar select").selectOption("guided");
  check(S, "back to reading by chapter, one chapter again: the one being read", await shows(["c.ts"]), JSON.stringify(await rows()));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AP: the first paint is right, and half reads are the server's -------
   The page draws once the server has said what is in scope now and which
   reads changed since: never the build's files first, then fewer. Whether a
   read file changed since is the server's call alone, and the progress bar
   shows those files apart, in the half-read colour. */
const scenarioAP = async () => {
  const S = "AP";
  const repo = fresh("repo-ap");
  gitInit(repo);
  write(repo, { "a.ts": "one\n", "b.ts": "two\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "one changed\n", "b.ts": "two changed\n" });
  sh("git commit -qam change", repo);
  const id = `ap-${Date.now()}`;
  const { html } = build(
    repo,
    "ap",
    { meta: { title: "AP" }, groups: [{ title: "All", items: [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "M" }] }] },
    `--mode pr --base main --head HEAD --id ${id}`,
  );
  // after the build, b.ts goes back to what main has: it's no longer in the PR
  write(repo, { "b.ts": "two\n" });
  sh("git commit -qam 'b back'", repo);
  const server = await serve(repo, html);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__mostRows = 0;
    new MutationObserver(() => {
      window.__mostRows = Math.max(window.__mostRows, document.querySelectorAll(".row").length);
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(4_000);
  const most = await page.evaluate(() => window.__mostRows);
  const rows = await page.locator(".row").evaluateAll((nodes) => nodes.map((node) => node.dataset.path));
  check(S, "the first paint has only the files in the PR now, never the build's first", most === 1 && JSON.stringify(rows) === '["a.ts"]', `${most} at most, now ${JSON.stringify(rows)}`);

  // read a.ts, then an agent changes it on disk: half, by the server's word
  await page.locator('.row[data-path="a.ts"] .row-head input.tick').check();
  await sleep(1_500);
  const meter = async () => ({
    count: (await page.locator(".meter .count").innerText()).trim(),
    half: await page.locator(".meter .fill-half").count(),
  });
  const read = await meter();
  check(S, "a read file counts as read in the progress bar", read.count === "1/1" && read.half === 0, JSON.stringify(read));
  write(repo, { "a.ts": "one changed again\n" });
  const halfNow = await until(async () => ((await meter()).half === 1 ? true : undefined), 15_000);
  const after = await meter();
  check(S, "a read file changed since shows in the progress bar in the half-read colour, not as read", halfNow === true && after.count === "0/1", JSON.stringify(after));
  check(S, "...and its row says it changed since read", (await page.locator('.row[data-path="a.ts"] input.tick.is-half').count()) === 1);

  // read again, and the page loaded afresh: read, not half
  await page.locator('.row[data-path="a.ts"]').getByRole("button", { name: /Mark read/ }).click().catch(() => undefined);
  await sleep(2_500);
  await page.reload();
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(3_000);
  const reloaded = await meter();
  check(S, "a file read again is read after a reload, not half", reloaded.count === "1/1" && reloaded.half === 0 && (await page.locator('.row[data-path="a.ts"] input.tick.is-half').count()) === 0, JSON.stringify(reloaded));

  // a question still open on a read file keeps it a whole row in the
  // contents, still ticked; closed, it's a pill again
  const sideRow = page.locator("li.tree-file", { has: page.locator('.tree-file-link[title="a.ts"]') });
  const sideState = async () =>
    (await sideRow.count()) === 0 ?
      { missing: await page.locator(".sidebar").evaluate((node) => `${node.hidden} ${node.innerText.slice(0, 200)} | ${node.querySelectorAll("li").length} li`).catch((error) => String(error)) }
    : { pill: await sideRow.evaluate((node) => node.classList.contains("is-ticked")), ticked: await sideRow.locator("input.tick").isChecked() };
  const notesFile = join(ROOT, id, "notes.json");
  // read to the end, the chapter folds in the contents: opened, to see the row
  await page.locator(".tree-group-head", { hasText: "All" }).first().locator(".caret").click();
  await sleep(500);
  writeFileSync(notesFile, JSON.stringify({ "a.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why this?" }] }] }));
  const opened = await until(async () => (JSON.stringify(await sideState()) === '{"pill":false,"ticked":true}' ? true : undefined), 10_000);
  check(S, "a read file with a question still open is a whole row in the contents, still ticked", opened === true, JSON.stringify(await sideState()));
  writeFileSync(notesFile, JSON.stringify({ "a.ts": [{ line: 1, closedThrough: 1, messages: [{ from: "reviewer", text: "why this?" }] }] }));
  const closed = await until(async () => (JSON.stringify(await sideState()) === '{"pill":true,"ticked":true}' ? true : undefined), 10_000);
  check(S, "...and a pill again once the thread is closed", closed === true, JSON.stringify(await sideState()));

  // each commit's pill: a pie of how much of it is read, until all of it is
  const commitPill = (subject) => page.locator(".commit-pill", { has: page.locator(".commit-subject", { hasText: new RegExp(`^${subject}$`) }) });
  const pieSays = (subject) => commitPill(subject).locator(".read-pie").getAttribute("aria-label", { timeout: 500 }).catch(() => null);
  check(S, "a file read whole counts as read in the pie of each commit it is in", (await pieSays("change")) === "1 of 2 read", await pieSays("change"));
  await page.locator('.row[data-path="a.ts"] .row-head input.tick').uncheck();
  const none = await until(async () => ((await pieSays("change")) === "0 of 2 read" ? true : undefined), 5_000);
  check(S, "a commit with nothing read has a pie in its pill, none of it read", none === true, await pieSays("change"));
  await commitPill("change").locator(".commit-step").click();
  await page.waitForSelector('.row[data-path="b.ts"]', { state: "attached" });
  await page.locator('.row[data-path="a.ts"] .row-head input.tick').check();
  const partly = await until(async () => ((await pieSays("change")) === "1 of 2 read" ? true : undefined), 5_000);
  check(S, "...a commit partly read, that much of it", partly === true, await pieSays("change"));
  await page.locator('.row[data-path="b.ts"] .row-head input.tick').check();
  const gone = await until(async () => ((await commitPill("change").locator(".read-pie").count()) === 0 ? true : undefined), 5_000);
  check(S, "...and a commit read through, none", gone === true, await pieSays("change"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- AN: one socket, and nothing said of a branch moving ------------------
   The page has one connection to the server, a websocket, and is sent the
   server's state over it - and then only its diffs. A branch moving under
   the page (an agent amending) is taken in without a banner or a toast. */
const scenarioAN = async () => {
  const S = "AN";
  const repo = fresh("repo-an");
  gitInit(repo);
  write(repo, { "a.ts": "one\n", "b.ts": "two\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "one changed\n" });
  sh("git commit -qam change", repo);
  const { html } = build(repo, "an", { meta: { title: "AN" }, groups: [{ title: "All", items: [{ path: "a.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id an-${Date.now()}`);
  const server = await serve(repo, html);
  const browserPage = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const sockets = [];
  const received = [];
  browserPage.on("websocket", (socket) => {
    sockets.push(socket.url());
    socket.on("framereceived", (frame) => received.push(String(frame.payload)));
  });
  const errors = [];
  browserPage.on("pageerror", (error) => errors.push(error.message));
  await browserPage.goto(`http://127.0.0.1:${server.port}/`);
  await browserPage.waitForSelector(".row", { state: "attached" });
  await sleep(2500);
  check(S, "the page has one socket to the server", sockets.length === 1 && new URL(sockets[0]).pathname === "/live", JSON.stringify(sockets));
  const first = received[0] === undefined ? undefined : JSON.parse(received[0]);
  check(S, "...and is sent the server's state over it first", first?.type === "state" && typeof first.state?.page?.client === "string", received[0]?.slice(0, 120));
  check(S, "...then only diffs", received.slice(1).every((text) => JSON.parse(text).type !== "state"), String(received.length));

  // an agent amending the branch under the page
  const seen = [];
  const watch = setInterval(async () => {
    seen.push(...(await browserPage.locator(".toast").allInnerTexts().catch(() => [])));
  }, 200);
  write(repo, { "a.ts": "one changed again\n" });
  sh("git commit -q --amend -am change", repo);
  await sleep(8_000);
  clearInterval(watch);
  check(S, "a branch moving under the page shows no banner or toast about it", !seen.some((text) => /rebuil|moved/i.test(text)), JSON.stringify([...new Set(seen)]));
  check(S, "...and the page takes it in", await until(async () => ((await browserPage.locator('.row[data-path="a.ts"]').count()) === 1 ? true : undefined), 5_000) === true);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browserPage.close();
  server.stop();
};

/* ---- AO: a review's own state comes over the socket -----------------------
   its ticks, which of them are half read (the server's call, judged against
   the rows as they are now), its notes, PR comments and CI outputs: sent as
   they change, whatever changed them - the page, an agent writing the files,
   a file changed on disk. The page asks for none of it over http, and works
   out no half tick of its own */
const scenarioAO = async () => {
  const S = "AO";
  const repo = fresh("repo-ao");
  gitInit(repo);
  write(repo, { "a.ts": "const a = 1;\n", "b.ts": "const b = 1;\n", "c.ts": "const c = 1;\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "const a = 2;\n", "b.ts": "const b = 2;\n", "c.ts": "const c = 2;\n" });
  sh("git commit -qam change", repo);
  const id = `ao-${Date.now()}`;
  const items = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, status: "M" }));
  const { html } = build(repo, "ao", { meta: { title: "AO" }, groups: [{ title: "All", items }] }, `--mode pr --base main --head HEAD --id ${id}`);
  const server = await serve(repo, html);
  const errors = [];
  const newPage = async () => {
    const opened = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    opened.on("pageerror", (error) => errors.push(error.message));
    return opened;
  };
  const boxOf = (on, path) => tickBoxOf(on, path);

  // two files read, and then one of them changed while no page was open
  let page = await newPage();
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await page.locator('.row[data-path="a.ts"] input.tick').check();
  await page.locator('.row[data-path="b.ts"] input.tick').check();
  const stamped = await until(() => {
    const entries = existsSync(join(ROOT, id, "ticks.json")) ? JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")) : [];
    return entries.length === 2 && entries.every((entry) => typeof entry.sha === "string") ? true : undefined;
  });
  check(S, "(two files ticked, each stored with what it was of)", stamped === true);
  await page.close();
  write(repo, { "a.ts": "const a = 2;\nconst aa = 3;\n" });

  // a fresh load: what is said over the socket, what is asked over http,
  // and what the row is first drawn as
  page = await newPage();
  const frames = [];
  page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => frames.push(JSON.parse(String(payload)))));
  const asked = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.host === `127.0.0.1:${server.port}`) asked.push(`${request.method()} ${url.pathname}`);
  });
  await page.addInitScript(() => {
    window.__firstRow = undefined;
    new MutationObserver(() => {
      const row = document.querySelector('.row[data-path="a.ts"]');
      if (row !== null && window.__firstRow === undefined) {
        window.__firstRow = row.className;
      }
    }).observe(document, { subtree: true, childList: true });
  });
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(2_000);
  // the first word of the review's ticks over the socket says which are half too
  // what a frame says of a part of this review's state - a whole state, or
  // a diff setting it, or setting the review, or every review
  const partOf = (frame, part) => {
    if (frame.type === "state") {
      return frame.state.reviews?.[id]?.[part];
    }
    for (const op of frame.type === "diff" ? frame.ops : []) {
      const [top, review, named] = op.path;
      if (top === "reviews" && review === id && named === part) return op.value;
      if (top === "reviews" && review === id && named === undefined) return op.value?.[part];
      if (top === "reviews" && review === undefined) return op.value?.[id]?.[part];
    }
    return undefined;
  };
  const partsOf = (frame) => ["ticks", "marks", "notes", "github", "actions"].filter((part) => partOf(frame, part) !== undefined);
  const ticksFrame = frames.find((frame) => partOf(frame, "ticks") !== undefined);
  check(S, "ticks and which are half arrive together, over the socket", ticksFrame !== undefined && typeof partOf(ticksFrame, "marks")?.["a.ts"] === "string", JSON.stringify(ticksFrame)?.slice(0, 300));
  check(S, "...and the review's notes, PR comments and CI outputs too", ["notes", "github", "actions"].every((part) => frames.some((frame) => partsOf(frame).includes(part))), JSON.stringify(frames.map(partsOf)));
  const firstRow = await page.evaluate(() => window.__firstRow ?? "");
  check(S, "a file read then changed while no page was open is half from the first paint", firstRow.includes("is-changed") && firstRow.includes("is-ticked"), firstRow);
  check(S, "...its box half", (await boxOf(page, "a.ts")) === "half", await boxOf(page, "a.ts"));
  const overHttp = asked.filter((each) => /^\w+ \/(ticks|ticks-all|notes|github|actions|ticked\/(save|read))$/.test(each));
  check(S, "the page asks for no ticks, notes, comments or CI over http", overHttp.length === 0, JSON.stringify(overHttp));

  // a tick: at once, never back, and nothing asked over http for it
  asked.length = 0;
  const seen = [];
  const sampling = setInterval(async () => seen.push(await boxOf(page, "c.ts").catch(() => "gone")), 40);
  await page.locator('.row[data-path="c.ts"] input.tick').check();
  await sleep(2_000);
  clearInterval(sampling);
  const after = seen.slice(seen.indexOf("ticked"));
  check(S, "a tick shows at once, and never flickers back", after.length > 10 && after.every((state) => state === "ticked"), JSON.stringify(seen));
  check(S, "...and lands in the ticks file", tickedOnDisk(id, "c.ts"), JSON.stringify(ticksOnDisk(id)));
  const otherRequests = asked.filter((each) => !/ \/(state|vs\/.*|mermaid\/.*|favicon\.ico)$/.test(each));
  check(S, "...with no request over http: it goes up the socket", otherRequests.length === 0, JSON.stringify(otherRequests));

  // with no poll at all, what an agent writes on disk still shows
  putNotes(id, { "b.ts": [{ line: 1, messages: [{ from: "reviewer", text: "why 2?" }, { from: "agent", text: "it was asked for" }] }] });
  const bubble = await until(() => page.locator('.tree-file[aria-label="b.ts"] .note-bubble, .row[data-path="b.ts"] .note-bubble').count(), 8_000);
  check(S, "a note an agent writes on disk appears without a poll", bubble >= 1);
  writeFileSync(join(ROOT, id, "ticks.json"), JSON.stringify(["b.ts"]));
  const untickedElsewhere = await until(async () => ((await boxOf(page, "c.ts")) === "unticked" && (await boxOf(page, "a.ts")) === "unticked" ? true : undefined), 8_000);
  check(S, "a ticks file written from outside shows without a poll", untickedElsewhere === true, `${await boxOf(page, "a.ts")} ${await boxOf(page, "c.ts")}`);
  write(repo, { "b.ts": "const b = 2;\nconst bb = 3;\n" });
  const halfNow = await until(async () => ((await boxOf(page, "b.ts")) === "half" ? true : undefined), 8_000);
  check(S, "a read file changed on disk is half without a poll: the server judges it", halfNow === true, await boxOf(page, "b.ts"));

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- BA: the reading order is the server's, followed live -----------------
   the chapters an open page shows are state the server holds and sends: an
   agent writing the reading order again - running the build again at the
   same commit, or writing the groups json - changes them under the page,
   which takes them in where the reader is. A chapter that didn't change is
   drawn as it was, its editors and all */
const scenarioBA = async () => {
  const S = "BA";
  const repo = fresh("repo-ba");
  gitInit(repo);
  write(repo, { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n", "c.ts": "export const c = 1;\n" });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": "export const a = 2;\n", "b.ts": "export const b = 2;\n", "c.ts": "export const c = 2;\n" });
  sh("git commit -qam change", repo);
  const id = `ba-${Date.now()}`;
  const groupsFile = join(ROOT, "ba.json");
  const writeGroups = (groups) => writeFileSync(groupsFile, JSON.stringify({ meta: { title: "BA" }, groups }));
  const item = (path, note) => ({ path, status: "M", note });
  writeGroups([
    { title: "One", items: [item("a.ts", "a first"), item("b.ts", "b first")] },
    { title: "Two", items: [item("c.ts", "c first")] },
  ]);
  const html = join(ROOT, "ba.html");
  const buildBA = () => sh(`node ${SKILL}/build.ts --groups ${groupsFile} --out ${html} --repo . --github none --mode pr --base main --head HEAD --id ${id}`, repo);
  buildBA();
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const titles = () => page.locator("main > section.group .group-title").allInnerTexts();
  const noteOf = (path) => page.locator(`.row[data-path="${path}"] .row-summary .note`).innerText().catch(() => "");
  await openDiff(page, "c.ts");
  await page.locator('.row[data-path="a.ts"] input.tick').check();
  await sleep(500);
  // what would go, were anything drawn again from nothing
  await page.evaluate(() => {
    window.__notReloaded = true;
    document.querySelector('.row[data-path="c.ts"]').dataset.marked = "1";
    document.querySelector('.row[data-path="c.ts"] .monaco-editor').dataset.marked = "1";
  });
  const keptAsItWas = () =>
    page.evaluate(() => ({
      reloaded: window.__notReloaded !== true,
      row: document.querySelector('.row[data-path="c.ts"]')?.dataset.marked === "1",
      editor: document.querySelector('.row[data-path="c.ts"] .monaco-editor')?.dataset.marked === "1",
    }));

  // the build run again, the same commit, a new reading order
  writeGroups([
    { title: "First", items: [item("b.ts", "b rewritten")] },
    { title: "Moved here", items: [item("a.ts", "a first")] },
    { title: "Two", items: [item("c.ts", "c first")] },
  ]);
  buildBA();
  const taken = await until(async () => JSON.stringify(await titles()) === JSON.stringify(["Chapter 1: First", "Chapter 2: Moved here", "Chapter 3: Two"]), 10_000);
  check(S, "chapters an agent rewrites at the same commit appear in the open page", taken === true, JSON.stringify(await titles()));
  check(S, "...a file's note as rewritten", (await noteOf("b.ts")) === "b rewritten", await noteOf("b.ts"));
  check(S, "...a file moved to another chapter still read", (await rowInfo(page, "a.ts"))?.ticked === true);
  const kept = await keptAsItWas();
  check(S, "...and a chapter that didn't change is drawn as it was - no reload, its row and editor kept", !kept.reloaded && kept.row && kept.editor, JSON.stringify(kept));
  check(S, "...the contents too", JSON.stringify(await page.locator(".sidebar .tree-group-title").allInnerTexts()) === JSON.stringify(["Chapter 1: First", "Chapter 2: Moved here", "Chapter 3: Two"]), JSON.stringify(await page.locator(".sidebar .tree-group-title").allInnerTexts()));

  // the groups json written, and no build at all
  writeGroups([
    { title: "First", items: [item("b.ts", "b written again")] },
    { title: "Moved here", items: [item("a.ts", "a first")] },
    { title: "Two", items: [item("c.ts", "c first")] },
  ]);
  const followed = await until(async () => (await noteOf("b.ts")) === "b written again", 10_000);
  check(S, "the groups json written again, with no build, changes the open page", followed === true, await noteOf("b.ts"));
  const still = await keptAsItWas();
  check(S, "...again where the reader is", !still.reloaded && still.row && still.editor, JSON.stringify(still));

  // a page opened now reads the reading order as it is
  const other = await open(server.port);
  check(S, "a page opened since reads the reading order as it is now", (await other.page.locator(`.row[data-path="b.ts"] .row-summary .note`).innerText().catch(() => "")) === "b written again");
  await other.page.close();

  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- BB: rows and their text are the server's, sent as they change -------
   a file's two sides and its counts are state the server holds and sends:
   an agent editing a file on disk changes that row alone, in place, and a
   file coming into scope arrives as a row of its own. The page asks for no
   file's text, and says nothing about any of it: the row's change is the
   signal */
const scenarioBB = async () => {
  const S = "BB";
  const repo = fresh("repo-bb");
  gitInit(repo);
  const text = (name, value) => Array.from({ length: 6 }, (_, at) => `export const ${name}${at} = ${value};\n`).join("");
  write(repo, { "a.ts": text("a", 1), "b.ts": text("b", 1), "c.ts": text("c", 1) });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": text("a", 2), "b.ts": text("b", 2), "c.ts": text("c", 2) });
  sh("git commit -qam change", repo);
  const id = `bb-${Date.now()}`;
  const item = (path, status = "M") => ({ path, status, note: `${path} first` });
  const groups = { meta: { title: "BB" }, groups: [{ title: "One", items: [item("a.ts"), item("b.ts")] }, { title: "Two", items: [item("c.ts")] }] };
  const { html } = build(repo, "bb", groups, `--mode pr --base main --head HEAD --id ${id}`);
  const groupsFile = join(ROOT, "bb.json");
  const server = await serve(repo, html);

  // what the page is sent, and what it asks for, from the start
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const frames = [];
  page.on("websocket", (socket) => socket.on("framereceived", (frame) => frames.push(String(frame.payload))));
  const asked = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.host === `127.0.0.1:${server.port}`) asked.push(url.pathname);
  });
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(1_500);
  // an agent edits a file whose diff is open, the reader's cursor in it
  await openDiff(page, "a.ts");
  await page.evaluate(() => {
    window.__notReloaded = true;
    document.querySelector('.row[data-path="a.ts"] .monaco-editor').dataset.marked = "1";
    window.monaco.editor
      .getEditors()
      .find((editor) => decodeURIComponent(editor.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts")
      .setPosition({ lineNumber: 2, column: 3 });
  });
  write(repo, { "a.ts": `${text("a", 2)}export const agent = 1;\n` });
  const tookA = await until(async () => (await model(page, "modified", "a.ts"))?.includes("agent = 1"), 10_000);
  const keptA = await page.evaluate(() => ({
    page: window.__notReloaded === true,
    editor: document.querySelector('.row[data-path="a.ts"] .monaco-editor')?.dataset.marked === "1",
    line: window.monaco.editor
      .getEditors()
      .find((editor) => decodeURIComponent(editor.getModel()?.uri.toString() ?? "") === "inmemory://review/modified/a.ts")
      ?.getPosition()?.lineNumber,
  }));
  check(S, "a file an agent edits on disk updates its open diff in place - the page, the editor and the reader's cursor kept", tookA === true && keptA.page && keptA.editor && keptA.line === 2, JSON.stringify(keptA));
  check(S, "...without a word", (await toasts(page)).length === 0, JSON.stringify(await toasts(page)));

  // one with no diff open: its counts, and only its row sent
  const statBefore = (await rowInfo(page, "b.ts"))?.stat;
  const mark = frames.length;
  write(repo, { "b.ts": `${text("b", 2)}export const more = 1;\nexport const more2 = 2;\n` });
  const statNow = await until(async () => {
    const stat = (await rowInfo(page, "b.ts"))?.stat;
    return stat !== statBefore ? stat : undefined;
  }, 10_000);
  check(S, "a file edited on disk with no diff open has its row's counts updated", statNow !== undefined, `${statBefore} → ${statNow}`);
  await sleep(1_500);
  const rowOps = frames
    .slice(mark)
    .flatMap((frame) => {
      const message = JSON.parse(frame);
      return message.type === "diff" ? message.ops : [];
    })
    .filter((op) => op.path[0] === "reviews" && ["rows", "chapters", "order"].includes(op.path[2]) || (op.path[0] === "reviews" && op.path.length < 3));
  check(S, "...sent as that one row alone", rowOps.length > 0 && rowOps.every((op) => `${op.path.join("/")}/`.startsWith(`reviews/${id}/rows/b.ts/`)), JSON.stringify(rowOps.map((op) => op.path)));

  // a file comes into scope: a row of its own, in the last chapter
  write(repo, { "d.ts": "export const d = 1;\n" });
  sh("git add d.ts", repo);
  const titles = () => page.locator("main > section.group .group-title").allInnerTexts();
  const dIn = await until(async () => (await rowInfo(page, "d.ts")) ?? undefined, 10_000);
  const last = (await titles()).at(-1) ?? "";
  check(S, "a file that comes into scope gets a row in the last chapter, CATCH ALL", dIn !== undefined && last === "CATCH ALL", JSON.stringify(await titles()));
  check(S, "...without a word", (await toasts(page)).length === 0, JSON.stringify(await toasts(page)));

  // the agent places it: its row moves there, with no build
  writeFileSync(groupsFile, JSON.stringify({ ...groups, groups: [groups.groups[0], { title: "Two", items: [item("c.ts"), { path: "d.ts", status: "A", note: "placed" }] }] }));
  const placed = await until(
    async () => (await titles()).length === 2 && (await page.locator("main > section.group").nth(1).locator('.row[data-path="d.ts"]').count()) === 1,
    10_000,
  );
  check(S, "a file placed in the groups json moves from the last chapter to its place, with no build", placed === true, JSON.stringify(await titles()));

  const forText = asked.filter((path) => ["/file", "/before", "/stop-sides", "/sides", "/payload"].includes(path));
  check(S, "the page asked the server for no file's text - it all came over the socket", forText.length === 0, JSON.stringify(forText));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ---- BC: a branch moving reads again only the files it changed ----------
   nothing is built again when a branch moves. The server works out which
   files' diffs the move changed - comparing the range's files before and
   after, blob by blob - and reads only those again, as state: an amend
   that changes one file sends that one row, its open diff updated in
   place, and a rebase that leaves the PR's own diff as it was sends
   nothing at all */
const scenarioBC = async () => {
  const S = "BC";
  const repo = fresh("repo-bc");
  gitInit(repo);
  const text = (name, value) => Array.from({ length: 6 }, (_, at) => `export const ${name}${at} = ${value};\n`).join("");
  write(repo, { "a.ts": text("a", 1), "b.ts": text("b", 1), "c.ts": text("c", 1) });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": text("a", 2), "b.ts": text("b", 2), "c.ts": text("c", 2) });
  sh("git commit -qam change && git checkout -q main", repo);
  const id = `bc-${Date.now()}`;
  const item = (path) => ({ path, status: "M", note: `${path} here` });
  const groups = { meta: { title: "BC" }, groups: [{ title: "One", items: [item("a.ts"), item("b.ts")] }, { title: "Two", items: [item("c.ts")] }] };
  const { html } = build(repo, "bc", groups, `--mode pr --base main --head feature --id ${id}`);
  const builtAt = statSync(html).mtimeMs;
  const server = await serve(repo, html);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const frames = [];
  page.on("websocket", (socket) => socket.on("framereceived", (frame) => frames.push(String(frame.payload))));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(1_500);
  await openDiff(page, "a.ts");
  await openDiff(page, "b.ts");
  const editorOf = (path) => `.row[data-path="${path}"] .monaco-editor`;
  await page.evaluate(([a, b]) => {
    window.__notReloaded = true;
    document.querySelector(a).dataset.marked = "1";
    document.querySelector(b).dataset.marked = "1";
  }, [editorOf("a.ts"), editorOf("b.ts")]);
  const versionOf = (key) =>
    page.evaluate(
      (key) =>
        window.monaco.editor
          .getModels()
          .find((m) => decodeURIComponent(m.uri.toString()) === `inmemory://review/modified/${key}`)
          ?.getAlternativeVersionId(),
      key,
    );
  const aVersion = await versionOf("a.ts");
  const rowOpsSince = (mark) =>
    frames
      .slice(mark)
      .flatMap((frame) => {
        const message = JSON.parse(frame);
        return message.type === "diff" ? message.ops : [];
      })
      .filter((op) => op.path[0] === "reviews" && (op.path[2] === "rows" || op.path.length < 3));
  const headOf = () => page.evaluate(() => document.documentElement.dataset.head).catch(() => "");

  // an amend, made in another worktree, that changes b.ts alone
  const outside = join(ROOT, "repo-bc-outside");
  const amend = (files) => {
    sh(`git worktree add -q ${outside} feature`, repo);
    write(outside, files);
    sh("git commit -qa --amend --no-edit", outside);
    sh(`git worktree remove --force ${outside}`, repo);
  };
  let mark = frames.length;
  amend({ "b.ts": `${text("b", 2)}export const amended = 1;\n` });
  const amended = sh("git rev-parse feature", repo).trim();
  const followed = await until(async () => ((await headOf()) === amended ? true : undefined), 20_000);
  check(S, "an amend is followed into the open page", followed === true, await headOf());
  const tookB = await until(async () => (await model(page, "modified", "b.ts"))?.includes("amended = 1"), 10_000);
  await sleep(1_500);
  const ops = rowOpsSince(mark);
  check(S, "an amend that changes one file reads only that file again - sent as that row alone", tookB === true && ops.length > 0 && ops.every((op) => `${op.path.join("/")}/`.startsWith(`reviews/${id}/rows/b.ts/`)), JSON.stringify(ops.map((op) => op.path)));
  const kept = await page.evaluate(([a, b]) => ({ page: window.__notReloaded === true, a: document.querySelector(a)?.dataset.marked === "1", b: document.querySelector(b)?.dataset.marked === "1" }), [editorOf("a.ts"), editorOf("b.ts")]);
  check(S, "...its open diff updated in place, the page and both editors kept", kept.page && kept.a && kept.b, JSON.stringify(kept));
  check(S, "...a file the amend didn't change left exactly as it was", (await versionOf("a.ts")) === aVersion, `${aVersion} → ${await versionOf("a.ts")}`);
  check(S, "...without a word", (await toasts(page)).length === 0, JSON.stringify(await toasts(page)));
  check(S, "the server says what it read again", /feature moved \(commit \(amend\)[^)]*\) - reading again b\.ts/.test(server.log()), server.log().split("\n").filter((line) => line.includes("moved")).join(" / "));

  // main moves on, and the PR is rebased onto it: its own diff is as it was
  write(repo, { "z.txt": "elsewhere\n" });
  sh("git add z.txt && git commit -qm 'main moves on'", repo);
  // main moved on, the PR not rebased yet: main's new file isn't the PR's
  await sleep(4_000);
  check(S, "main moving on alone doesn't put its new files in the PR", (await rowInfo(page, "z.txt")) === null && !/reading again z\.txt/.test(server.log()), server.log().split("\n").filter((line) => line.includes("moved") || line.includes("z.txt")).join(" / "));
  mark = frames.length;
  sh(`git worktree add -q ${outside} feature`, repo);
  sh("git rebase -q main", outside);
  sh(`git worktree remove --force ${outside}`, repo);
  const rebased = sh("git rev-parse feature", repo).trim();
  const followedAgain = await until(async () => ((await headOf()) === rebased ? true : undefined), 20_000);
  await sleep(1_500);
  const rebaseOps = rowOpsSince(mark);
  check(S, "a rebase that leaves the PR's own diff as it was reads nothing again", followedAgain === true && rebaseOps.length === 0, JSON.stringify(rebaseOps.map((op) => op.path)));
  check(S, "...and says so", /feature moved \(rebase.*\) - its own diff is as it was/.test(server.log()), server.log().split("\n").filter((line) => line.includes("moved")).join(" / "));
  check(S, "...and z.txt, main's own, isn't taken for the PR's", (await rowInfo(page, "z.txt")) === null, JSON.stringify(await rowsOf(page)));

  check(S, "nothing was built again", statSync(html).mtimeMs === builtAt && !/rebuil/i.test(server.log()), server.log().split("\n").filter((line) => /rebuil/i.test(line)).join(" / "));
  const { page: later, errors: laterErrors } = await open(server.port);
  await openDiff(later, "b.ts");
  check(S, "a page opened since shows the branch as it is", (await model(later, "modified", "b.ts"))?.includes("amended = 1") === true && (await later.evaluate(() => document.documentElement.dataset.head)) === rebased);
  check(S, "no page errors", errors.length === 0 && laterErrors.length === 0, [...errors, ...laterErrors].slice(0, 3).join(" | "));
  await later.close();
  await page.close();
  server.stop();
};

/* ---- BD: half reads follow the rows as they are now, with no build ------
   a branch moving is followed with no build (BC), so what a tick is judged
   against has to be the rows as they are now, not as the page was built:
   an amend of one file makes that one half read and leaves the other read,
   and the branch rebased onto an upstream change elsewhere leaves both as
   they were */
const scenarioBD = async () => {
  const S = "BD";
  const repo = fresh("repo-bd");
  gitInit(repo);
  const lines = (name, value) => Array.from({ length: 8 }, (_, at) => `export const ${name}${at} = ${at === 3 ? value : at};\n`).join("");
  write(repo, { "a.ts": lines("a", 0), "b.ts": lines("b", 0), "c.ts": lines("c", 0) });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": lines("a", 1), "b.ts": lines("b", 1) });
  sh("git commit -qam change", repo);
  // the checkout elsewhere: the review reads the branch, not the disk
  sh("git checkout -q main", repo);
  const id = `bd-${Date.now()}`;
  const items = ["a.ts", "b.ts"].map((path) => ({ path, status: "M" }));
  const { html } = build(repo, "bd", { meta: { title: "BD" }, groups: [{ title: "All", items }] }, `--mode pr --base main --head feature --id ${id}`);
  const builtAt = statSync(html).mtimeMs;
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.waitForSelector(".row", { state: "attached" });
  await page.locator('.row[data-path="a.ts"] input.tick').first().check();
  await page.locator('.row[data-path="b.ts"] input.tick').first().check();
  const stamped = await until(() => {
    const entries = existsSync(join(ROOT, id, "ticks.json")) ? JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")) : [];
    return entries.length === 2 && entries.every((entry) => String(entry.sha).startsWith("d1:")) ? true : undefined;
  });
  check(S, "(both files read, each tick saying what it is of)", stamped === true);

  // an amend changing b.ts alone, made outside the page
  sh("git checkout -q feature", repo);
  write(repo, { "b.ts": lines("b", 2) });
  sh("git commit -q --amend -am change && git checkout -q main", repo);
  const bHalf = await until(async () => ((await tickBoxOf(page, "b.ts")) === "half" ? true : undefined), 15_000);
  check(S, "a file an amend changed is half read, with no build", bHalf === true && statSync(html).mtimeMs === builtAt, await tickBoxOf(page, "b.ts"));
  await sleep(2_000);
  check(S, "a read file stays read after an amend of another file, with no build", (await tickBoxOf(page, "a.ts")) === "ticked", await tickBoxOf(page, "a.ts"));

  // the branch rebased onto an upstream change to a file it doesn't touch
  write(repo, { "c.ts": lines("c", 9) });
  sh("git commit -qam upstream && git rebase -q main feature && git checkout -q main", repo);
  await sleep(4_000);
  check(S, "a rebase onto a change elsewhere leaves a read file read", (await tickBoxOf(page, "a.ts")) === "ticked", await tickBoxOf(page, "a.ts"));
  check(S, "...and a half read one half", (await tickBoxOf(page, "b.ts")) === "half", await tickBoxOf(page, "b.ts"));
  check(S, "...with no build", statSync(html).mtimeMs === builtAt);
  // a page opened now judges the same
  const later = await open(server.port);
  await later.page.waitForSelector(".row", { state: "attached" });
  await sleep(1_500);
  check(S, "a page opened since draws them the same from its first paint", `${await tickBoxOf(later.page, "a.ts")} ${await tickBoxOf(later.page, "b.ts")}`  === "ticked half", `${await tickBoxOf(later.page, "a.ts")} ${await tickBoxOf(later.page, "b.ts")}`);
  check(S, "no page errors", errors.length === 0 && later.errors.length === 0, [...errors, ...later.errors].slice(0, 3).join(" | "));
  await later.page.close();
  await page.close();
  server.stop();
};

/* ── BE: a ticked file git pairs another way, its text the same ───────────
   A file moved and changed is paired with its old name while git finds the
   two alike enough. Edited further, then committed, it is a new file to git
   (its old name gone) - the same text as was ticked, its diff made from
   nothing now. Nothing in it is new since it was read, and the page marks
   no line of it so: it stays read. An edit after that is changed since */
const scenarioBE = async () => {
  const S = "BE";
  const repo = fresh("repo-be");
  gitInit(repo);
  const git = (cmd) => sh(`git ${cmd}`, repo).trim();
  const old = Array.from({ length: 10 }, (_, at) => `export const a${at} = ${at};\n`).join("");
  write(repo, { "old.ts": old });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  // moved, and 6 of its 10 lines kept: a rename to git
  sh("mkdir -p src && git mv old.ts src/moved.ts", repo);
  const moved = (kept) => Array.from({ length: 10 }, (_, at) => (at < kept ? `export const a${at} = ${at};\n` : `export const b${at} = "${at}";\n`)).join("");
  write(repo, { "src/moved.ts": moved(6) });
  sh("git commit -qam move", repo);
  check(S, "(git pairs the moved file with its old name)", /^R\d+\told\.ts\tsrc\/moved\.ts$/m.test(git("diff -M --name-status main feature")), git("diff -M --name-status main feature"));
  const id = `be-${Date.now()}`;
  const args = `--mode pr --base main --head feature --id ${id}`;
  const { html } = build(repo, "be", { meta: { title: "BE" }, groups: [{ title: "All", items: [{ path: "src/moved.ts", status: "R" }] }] }, args);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.waitForSelector(".row", { state: "attached" });

  // edited on the disk until git would no longer pair it, and read so
  await openDiff(page, "src/moved.ts");
  write(repo, { "src/moved.ts": moved(2) });
  const shown = await until(async () => ((await model(page, "modified", "src/moved.ts"))?.includes('b2 = "2"') ? true : undefined), 10_000);
  check(S, "(the edit on disk is in the row)", shown === true);
  await page.locator('.row[data-path="src/moved.ts"] input.tick').first().check();
  const stamped = await until(() => {
    const entries = existsSync(join(ROOT, id, "ticks.json")) ? JSON.parse(readFileSync(join(ROOT, id, "ticks.json"), "utf8")) : [];
    // its commit's change and the edit on the disk, each kept with what it was of
    return entries.length === 2 && entries.some((entry) => entry.key === "working:src/moved.ts") && entries.every((entry) => String(entry.sha).startsWith("d1:")) ? true : undefined;
  });
  check(S, "(the moved file read, its tick saying what it is of)", stamped === true);

  // committed: git calls it a new file now, and the review is built again
  sh("git commit -q --amend -am move", repo);
  check(S, "(git no longer pairs it with its old name)", /^A\tsrc\/moved\.ts$/m.test(git("diff -M --name-status main feature")), git("diff -M --name-status main feature"));
  build(repo, "be", { meta: { title: "BE" }, groups: [{ title: "All", items: [{ path: "src/moved.ts", status: "A" }, { path: "old.ts", status: "D" }] }] }, args);
  await sleep(5_000);
  check(S, "a ticked file git stops pairing with its old name, its text the same, stays read", (await tickBoxOf(page, "src/moved.ts")) === "ticked", await tickBoxOf(page, "src/moved.ts"));

  // an edit made after it was read is changed since
  write(repo, { "src/moved.ts": `${moved(2)}export const later = 1;\n` });
  const halved = await until(async () => ((await tickBoxOf(page, "src/moved.ts")) === "half" ? true : undefined), 15_000);
  check(S, "...and an edit made to it after it was read is changed since", halved === true, await tickBoxOf(page, "src/moved.ts"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BF: a stack PR's commit bar - its commit, and what's on top of it ────
   Every PR of a served stack has a commit bar whenever there is anything in
   it, one commit or more: "all" first, where it starts; its commits; then,
   for the PR checked out, what is staged and what is only on the disk - each
   read on its own, so what was edited since the last commit can be read
   alone. HEAD is pointed at there, in the pill of the commit it is at, and
   not in the stack bar */
const scenarioBF = async () => {
  const S = "BF";
  const repo = fresh("repo-bf");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
    return sh("git rev-parse --short HEAD", repo).trim();
  };
  commit({ "README.md": "bf\n" }, "trunk");
  sh("git checkout -qb one", repo);
  const oneSha = commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  const twoSha = commit({ "b.ts": "export const b = 1;\n", "c.ts": "export const c = 1;\n" }, "two: add b, c");

  const dir = fresh("stack-bf");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one")] }));
  const item = (path) => ({ path, status: "A", note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "One", items: [item("a.ts")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "Both", items: [item("b.ts"), item("c.ts")] }] }));
  const html = join(ROOT, "bf.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });

  const steps = async () => (await page.locator(".commit-bar .commit-step").allInnerTexts().catch(() => [])).map((text) => text.replace(/\s+/g, " ").trim());
  const current = async () => (await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).trim();
  const step = (label) => page.locator(".commit-bar .commit-step", { hasText: label }).first();
  const shown = async () => (await rowsOf(page)).sort().join(" ");

  const one = await until(async () => ((await steps()).length === 2 ? true : undefined), 10_000);
  check(S, "a stack PR of one commit has a commit bar: all, and its commit", one === true && (await steps())[0] === "all" && (await steps())[1].includes(twoSha), JSON.stringify(await steps()));
  check(S, "...reading all of it to start with", (await current()) === "all", await current());
  check(S, "HEAD is in the pill of the commit checked out", (await step(twoSha).locator(".head-pointer").count()) === 1, JSON.stringify(await steps()));
  check(S, "...and not in the stack bar", (await page.locator(".stack-bar .head-pointer").count()) === 0, String(await page.locator(".stack-bar .head-pointer").count()));
  check(S, "the stack bar says how many PRs the stack has", (await page.locator(".stack-bar .stack-label").innerText()) === "stack (2 PRs)", await page.locator(".stack-bar .stack-label").innerText());
  await step(twoSha).click();
  await until(async () => ((await current()).includes(twoSha) ? true : undefined), 10_000);
  const fills = await page.evaluate(() => {
    const rgb = (selector) => getComputedStyle(document.querySelector(selector)).backgroundColor.match(/\d+/g).slice(0, 3).map(Number);
    return { commit: rgb(".commit-bar .commit-pill:has(.commit-step.is-current)"), pr: rgb(".stack-pr-pill.is-current") };
  });
  check(S, "the commit bar is blue, apart from the stack bar's purple", fills.commit[2] > fills.commit[0] + 60 && JSON.stringify(fills.commit) !== JSON.stringify(fills.pr), JSON.stringify(fills));
  await step("all").click();
  await until(async () => ((await current()) === "all" ? true : undefined), 10_000);

  // an edit on the disk: on top of the commit, read alone
  write(repo, { "c.ts": "export const c = 2;\n" });
  const working = await until(async () => ((await steps()).at(-1) === "working" ? true : undefined), 10_000);
  check(S, "an edit on the disk puts what's been edited since the commit after it", working === true && (await steps()).length === 3, JSON.stringify(await steps()));
  await step("working").click();
  const alone = await until(async () => ((await shown()) === "c.ts" ? true : undefined), 10_000);
  check(S, "...which reads only what's been edited since the commit", alone === true && (await current()) === "working", `${await shown()} / ${await current()}`);
  await step(twoSha).click();
  const theCommit = await until(async () => ((await shown()) === "b.ts c.ts" ? true : undefined), 10_000);
  check(S, "...and the commit can be read on its own too", theCommit === true && (await current()).includes(twoSha), `${await shown()} / ${await current()}`);

  // staged: a stop of its own, between the commit and the disk
  write(repo, { "b.ts": "export const b = 2;\n" });
  sh("git add b.ts", repo);
  const staged = await until(async () => (JSON.stringify((await steps()).slice(2)) === '["staged","working"]' ? true : undefined), 10_000);
  check(S, "what's staged has a stop of its own, before what's only on the disk", staged === true, JSON.stringify(await steps()));
  await step("staged").click();
  const stagedAlone = await until(async () => ((await shown()) === "b.ts" ? true : undefined), 10_000);
  check(S, "...read on its own", stagedAlone === true, await shown());

  // the PR below, not checked out: its one commit, and no HEAD anywhere
  await page.goto(`http://127.0.0.1:${server.port}/?review=one`);
  await page.waitForSelector(".row", { state: "attached" });
  const below = await until(async () => ((await steps()).length === 2 ? true : undefined), 10_000);
  check(S, "a PR not checked out has a commit bar too, its commit after all", below === true && (await steps())[1].includes(oneSha), JSON.stringify(await steps()));
  check(S, "...with nothing staged or on the disk in it, and no HEAD", (await page.locator(".head-pointer").count()) === 0 && !(await steps()).some((label) => /staged|working/.test(label)), JSON.stringify(await steps()));
  check(S, "...and reads all of it to start with", (await current()) === "all", await current());
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BQ: comments have ids, and links to them ───────────────────────────────
   every thread of notes and every message in one has an id - made on the
   page, by the server or by reply.ts. Copy link copies a link naming one,
   which opens the page at it; a message's id and a GitHub thread's do too.
   findComment.ts finds a comment from its link, through the server, or from
   the page's stores when the server is down */
const scenarioBQ = async () => {
  const S = "BQ";
  const repo = fresh("repo-bq");
  gitInit(repo);
  const lines = (n, changed = () => false) => Array.from({ length: n }, (_, i) => `export const v${i + 1} = ${changed(i + 1) ? (i + 1) * 10 : i + 1};`).join("\n") + "\n";
  const before = Array.from({ length: 14 }, (_, i) => `a${String(i).padStart(2, "0")}.ts`);
  write(repo, Object.fromEntries([...before.map((name) => [name, lines(30)]), ["target.ts", lines(60)]]));
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  write(repo, Object.fromEntries([...before.map((name) => [name, lines(30, (line) => line === 3)]), ["target.ts", lines(60, (line) => [5, 20, 40].includes(line))]]));
  sh("git commit -qam change", repo);
  const id = `bq-${Date.now()}`;
  const items = [...before, "target.ts"].map((path) => ({ path, status: "M" }));
  const { html } = build(repo, "bq", { meta: { title: "BQ" }, groups: [{ title: "All", items }] }, `--mode pr --base main --head feature --id ${id}`);
  mkdirSync(join(ROOT, id), { recursive: true });
  const notesFile = join(ROOT, id, "notes.json");
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify({
    pr: 7, url: "https://example.invalid/pull/7", title: "BQ", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
    threads: [{
      id: "PRRT_bq", replyTo: 1, path: "target.ts", line: 40, side: "RIGHT", outdated: false, resolved: false, url: "https://example.invalid/t/bq",
      comments: [{ author: "someone", body: "is v40 right?", createdAt: "", url: "" }],
    }],
    conversation: [], verdicts: [], checks: [],
  }));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const notes = () => JSON.parse(readFileSync(notesFile, "utf8"))["target.ts"] ?? [];
  const threadId = /^n-[0-9a-z]{10}$/;
  const messageId = /^m-[0-9a-z]{10}$/;

  // a note said on the page
  await openDiff(page, "target.ts");
  await until(() => page.evaluate(() => window.monaco?.editor.getEditors().some((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "").startsWith("inmemory://review/modified/target.ts"))));
  await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "").startsWith("inmemory://review/modified/target.ts"));
    editor.setPosition({ lineNumber: 5, column: 1 });
    editor.focus();
  });
  await page.keyboard.press("Alt+KeyN");
  await until(() => page.evaluate(() => document.activeElement?.closest(".note-zone") != null && document.activeElement.tagName === "TEXTAREA"));
  await page.keyboard.type("why times ten?");
  await page.keyboard.press("ControlOrMeta+Enter");
  const said = await until(() => notes().find((note) => note.line === 5), 10_000);
  check(S, "a note said on the page gets an id, and so does its message", threadId.test(said?.id ?? "") && messageId.test(said?.messages?.[0]?.id ?? ""), JSON.stringify(said));

  // an agent answers it, and starts a thread of its own
  sh(`node ${SKILL}/reply.ts --notes ${notesFile} --path target.ts --line 5 --text 'it is the new scale'`, repo);
  sh(`node ${SKILL}/reply.ts --notes ${notesFile} --path target.ts --line 20 --text 'v20 is renamed in the next PR' --asking`, repo);
  const answered = notes().find((note) => note.line === 5);
  const started = notes().find((note) => note.line === 20);
  check(S, "reply.ts keeps the thread's id, and gives its message one", answered?.id === said?.id && messageId.test(answered?.messages?.[1]?.id ?? "") && answered.messages[1].id !== answered.messages[0].id, JSON.stringify(answered));
  check(S, "...and a thread it starts gets one too", threadId.test(started?.id ?? "") && messageId.test(started?.messages?.[0]?.id ?? ""), JSON.stringify(started));

  // Copy link
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (text) => { window.__copied = text; } });
  });
  const zone = page.locator('.row[data-path="target.ts"] .note-zone', { hasText: "why times ten?" });
  await until(async () => (await zone.locator(".comment-link").count()) === 1, 10_000);
  await zone.locator(".comment-link").click();
  const link = await until(() => page.evaluate(() => window.__copied), 5_000);
  check(S, "Copy link copies a link to the page naming the thread", typeof link === "string" && link.startsWith(`http://127.0.0.1:${server.port}/`) && new URL(link).searchParams.get("comment") === said?.id, String(link));
  const ghZone = page.locator('.row[data-path="target.ts"] .gh-thread', { hasText: "is v40 right?" });
  await ghZone.locator(".comment-link").click().catch(() => undefined);
  const ghLink = await until(() => page.evaluate(() => (window.__copied?.includes("PRRT_bq") ? window.__copied : undefined)), 5_000);
  check(S, "a GitHub thread's Copy link names its id", ghLink !== undefined, String(ghLink));
  await page.close();

  /** a fresh page opened on a link: the thread it names, lit and in view */
  const opened = async (url, zoneOf) => {
    const fresh = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
    const pageErrors = [];
    fresh.on("pageerror", (error) => pageErrors.push(error.message));
    await fresh.goto(url);
    const target = zoneOf(fresh);
    const seen = await until(async () => {
      const box = await target.boundingBox().catch(() => null);
      return box !== null && box.height > 10 && box.y >= 0 && box.y < 900 ? box : undefined;
    }, 20_000);
    return { fresh, seen, pageErrors, target };
  };
  const toLink = (comment) => {
    const url = new URL(link ?? `http://127.0.0.1:${server.port}/`);
    url.searchParams.set("comment", comment);
    return url.toString();
  };

  const one = await opened(link ?? "", (fresh) => fresh.locator('.row[data-path="target.ts"] .note-zone', { hasText: "why times ten?" }));
  check(S, "opening the link goes to the thread: its file's diff open, the thread in view", one.seen !== undefined);
  check(S, "...and lit", (await one.target.evaluate((node) => node.classList.contains("is-gone-to")).catch(() => false)) === true);
  check(S, "...and the url no longer names it, so a reload keeps the reader's place", !one.fresh.url().includes("comment="), one.fresh.url());
  check(S, "...with no page errors", one.pageErrors.length === 0, one.pageErrors.join(" | "));
  await one.fresh.close();

  const two = await opened(toLink(started?.messages?.[0]?.id ?? "none"), (fresh) => fresh.locator('.row[data-path="target.ts"] .note-zone', { hasText: "v20 is renamed" }));
  check(S, "a message's id links to its thread too", two.seen !== undefined);
  await two.fresh.close();

  const three = await opened(toLink("PRRT_bq"), (fresh) => fresh.locator('.row[data-path="target.ts"] .gh-thread', { hasText: "is v40 right?" }));
  check(S, "a GitHub thread's link goes to it", three.seen !== undefined);
  await three.fresh.close();

  const gone = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
  await gone.goto(toLink("n-zzzzzzzzzz"));
  const saysGone = await until(async () => ((await gone.locator(".toast", { hasText: "isn't in this review" }).count()) > 0 ? true : undefined), 25_000);
  check(S, "a link to a comment that isn't there says so", saysGone === true);
  await gone.close();

  // an agent handed a link
  const find = (args) => {
    try {
      return execFileSync(process.execPath, [`${SKILL}/findComment.ts`, ...args], { cwd: repo, encoding: "utf8" });
    } catch (error) {
      return `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
  };
  const byLink = find([link ?? ""]);
  check(S, "findComment.ts finds a note from its link, through the server", byLink.includes("a thread of review notes on target.ts, line 5") && byLink.includes("why times ten?") && byLink.includes("it is the new scale"), byLink);
  check(S, "...saying how to answer on it", byLink.includes(`reply.ts --notes ${notesFile} --path target.ts --line 5`), byLink);
  const byMessage = find([toLink(answered?.messages?.[1]?.id ?? "none")]);
  check(S, "...a message's link, marking which message", byMessage.includes("a message in a thread of review notes") && /→ agent:\n\s+it is the new scale/.test(byMessage), byMessage);
  const byGithub = find([toLink("PRRT_bq")]);
  check(S, "...a GitHub thread's, with where it is on GitHub", byGithub.includes("a GitHub thread on target.ts, line 40 (PR #7)") && byGithub.includes("https://example.invalid/t/bq"), byGithub);
  server.stop();
  await sleep(500);
  const down = find([link ?? ""]);
  check(S, "with the server down, it says to name the page", down.includes("isn't answering") && down.includes("--html"), down);
  const fromStores = find([link ?? "", "--html", html]);
  check(S, "...and named, finds the comment in the stores beside it", fromStores.includes("a thread of review notes on target.ts, line 5"), fromStores);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
};

/* ── BP: a comment on a folded unchanged line shows at the fold ─────────────
   a note, or a GitHub thread, on a line monaco folds away in an unchanged
   stretch is shown all the same, at the fold, before anything is unfolded -
   saying which line it is on, with a way to show that line. Shown, the
   thread is under its line again */
const scenarioBP = async () => {
  const S = "BP";
  const repo = fresh("repo-bp");
  gitInit(repo);
  const lines = (n, changed = () => false) => Array.from({ length: n }, (_, i) => `export const v${i + 1} = ${changed(i + 1) ? (i + 1) * 10 : i + 1};`).join("\n") + "\n";
  write(repo, { "long.ts": lines(120) });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  // changed at lines 3 and 115: lines 7-111 fold away
  write(repo, { "long.ts": lines(120, (line) => line === 3 || line === 115) });
  sh("git commit -qam change", repo);
  const id = `bp-${Date.now()}`;
  const { html } = build(repo, "bp", { meta: { title: "BP" }, groups: [{ title: "All", items: [{ path: "long.ts", status: "M" }] }] }, `--mode pr --base main --head feature --id ${id}`);
  mkdirSync(join(ROOT, id), { recursive: true });
  putNotes(id, { "long.ts": [{ line: 40, messages: [{ from: "agent", text: "this constant is unused", asking: true }] }] });
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify({
    pr: 1, url: "https://example.invalid/pull/1", title: "BP", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
    threads: [{
      id: "t-bp", replyTo: 1, path: "long.ts", line: 90, side: "RIGHT", outdated: false, resolved: false, url: "https://example.invalid/t",
      comments: [{ author: "someone", body: "why keep v90?", createdAt: "", url: "" }],
    }],
    conversation: [], verdicts: [], checks: [],
  }));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await openDiff(page, "long.ts");
  await sleep(1_500);
  const drawnLines = () =>
    page.evaluate(() => {
      const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "").startsWith("inmemory://review/modified/long.ts"));
      return editor?.getVisibleRanges().map((range) => [range.startLineNumber, range.endLineNumber]);
    });
  const folded = (line, ranges) => ranges !== undefined && ranges.length > 0 && !ranges.some(([from, to]) => from <= line && line <= to);
  const shownIn = (locator) =>
    locator.evaluate((node) => {
      const at = node.getBoundingClientRect();
      const editor = node.closest(".monaco-editor")?.getBoundingClientRect();
      return { height: Math.round(at.height), inside: editor !== undefined && at.top >= editor.top - 1 && at.bottom <= editor.bottom + 1 };
    }).catch((error) => ({ error: error.message }));
  const note = page.locator('.row[data-path="long.ts"] .note-zone', { hasText: "this constant is unused" });
  const thread = page.locator('.row[data-path="long.ts"] .gh-thread', { hasText: "why keep v90?" });
  const ranges = await until(async () => {
    const now = await drawnLines();
    return folded(40, now) ? now : undefined;
  }, 10_000);
  check(S, "the unchanged stretch the comments are on is folded", ranges !== undefined && folded(90, ranges), JSON.stringify(ranges ?? (await drawnLines())));
  const noteBox = await shownIn(note);
  check(S, "a note on a folded unchanged line shows at the fold, before anything is unfolded", noteBox.height > 20 && noteBox.inside === true, JSON.stringify(noteBox));
  check(S, "...saying which line it is on", (await note.locator(".note-folded").innerText().catch(() => "")).includes("On line 40"));
  const threadBox = await shownIn(thread);
  check(S, "a GitHub thread on a folded line shows there too, saying so", threadBox.height > 20 && threadBox.inside === true && (await thread.locator(".note-folded").innerText().catch(() => "")).includes("On line 90"), JSON.stringify(threadBox));
  await note.locator(".note-show-line").click();
  const shown = await until(async () => {
    const now = await drawnLines();
    return !folded(40, now) && (await note.locator(".note-folded").count()) === 0 ? now : undefined;
  }, 5_000);
  check(S, "Show the line unfolds it, and the note no longer says it is folded", shown !== undefined, JSON.stringify(await drawnLines()));
  const under = await page.evaluate(() => {
    const editor = window.monaco.editor.getEditors().find((each) => decodeURIComponent(each.getModel()?.uri.toString() ?? "").startsWith("inmemory://review/modified/long.ts"));
    const zone = [...document.querySelectorAll('.row[data-path="long.ts"] .note-zone')].find((node) => node.textContent.includes("this constant is unused"));
    const node = editor?.getDomNode();
    if (editor === undefined || zone === undefined || node === null) return undefined;
    const lineBottom = node.getBoundingClientRect().top + editor.getTopForLineNumber(40) + 18;
    return Math.round(zone.getBoundingClientRect().top - lineBottom);
  });
  check(S, "...and sits under its own line again", under !== undefined && Math.abs(under) <= 4, String(under));

  // each thread in the diff carries the bubble of whose turn it is now
  check(S, "a thread in the diff carries a speech bubble in its state's colour: red, waiting for you", (await note.locator(".note-state.is-for-you").count()) === 1 && (await thread.locator(".note-state.is-for-you").count()) === 1);
  await note.locator("textarea").fill("it is used by the tests");
  await note.locator("button", { hasText: /^Send$/ }).click();
  const answered = await until(async () => ((await note.locator(".note-state.is-from-you").count()) === 1 ? true : undefined), 10_000);
  check(S, "...turning yellow once the reader has answered", answered === true, await note.locator(".note-state").getAttribute("class").catch(() => "none"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BO: the stack's pie ──────────────────────────────────────────────────────
   beside the stack's name, a pie of its PRs: read, part read, unread - in
   the colours of each PR's own, and drawn all read or none */
const scenarioBO = async () => {
  const S = "BO";
  const repo = join(ROOT, "repo-bo");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const dir = fresh("stack-bo");
  writeFileSync(join(dir, "stack.json"), sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  for (const [base, head] of [["main", "auth"], ["auth", "api"], ["api", "ui"]]) {
    const items = sh(`${SKILL}/changedFiles.sh pr ${base} ${head}`, repo).trim().split("\n").map((line) => line.split("\t")).map(([status, path]) => ({ path, status: status.charAt(0) }));
    writeFileSync(join(dir, `${head}.groups.json`), JSON.stringify({ meta: { title: head }, groups: [{ title: head, items }] }));
  }
  const html = join(ROOT, "bo.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const pie = page.locator(".stack-bar .bar-pinned .stack-pie");
  const said = () => pie.getAttribute("aria-label").catch(() => null);
  check(S, "beside the stack's name, a pie of its PRs: none read yet", (await said()) === "3 PRs: 0 read, 0 part read, 3 unread", await said());
  await page.locator(".row input.tick").first().check();
  const part = await until(async () => ((await said()) === "3 PRs: 0 read, 1 part read, 2 unread" ? true : undefined), 10_000);
  check(S, "...a file read: its PR part read", part === true, await said());
  await page.locator(".stack-pr-pill.is-current input[type=checkbox], .stack-step:has(.stack-pr.is-current) .stack-tick-hit input").first().check();
  const read = await until(async () => ((await said()) === "3 PRs: 1 read, 0 part read, 2 unread" ? true : undefined), 10_000);
  check(S, "...every file of it read: one PR read, and the pie still drawn", read === true && (await pie.count()) === 1, await said());
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BN: new page code waits until the page is out of sight ─────────────────
   a reader parked deep in a long diff, touching nothing, the page in view:
   newer page code arriving waits however long they sit still, since a
   reload would rebuild every editor under them. Out of sight, the page
   takes it in - and comes back to the same place in the file, though its
   editors take seconds to build */
const scenarioBN = async () => {
  const S = "BN";
  const repo = fresh("repo-bn");
  gitInit(repo);
  const lines = (name, n, changed = () => false) => Array.from({ length: n }, (_, i) => `export const ${name}${i} = ${changed(i) ? i * 10 : i};`).join("\n") + "\n";
  const names = ["a.ts", "b.ts", "c.ts", "d.ts"];
  write(repo, Object.fromEntries(names.map((name) => [name, lines(name[0], 300)])));
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  // a change every few lines: a tall diff, nothing folded away
  write(repo, Object.fromEntries(names.map((name) => [name, lines(name[0], 300, (i) => i % 6 === 0)])));
  sh("git commit -qam change", repo);
  const { html } = build(
    repo,
    "bn",
    { meta: { title: "BN" }, groups: [{ title: "All", items: names.map((path) => ({ path, status: "M" })) }] },
    `--mode pr --base main --head feature --id bn-${Date.now()}`,
  );
  const server = await serve(repo, html);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.port}/?file=c.ts`);
  await page.waitForSelector('.row[data-path="c.ts"] .monaco-diff-editor');
  await sleep(3_000);
  // deep in c.ts's diff
  const rowTop = () => page.locator('.row[data-path="c.ts"]').evaluate((node) => Math.round(node.getBoundingClientRect().top));
  const height = await page.locator('.row[data-path="c.ts"]').evaluate((node) => Math.round(node.getBoundingClientRect().height));
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: "instant" }), (await rowTop()) + 2_500);
  await sleep(500);
  const parked = await rowTop();
  check(S, "the reader is parked deep in a tall diff", height > 4_000 && parked < -2_000, JSON.stringify({ height, parked }));

  await page.evaluate(() => (window.__oldCode = true));
  writeFileSync(html, readFileSync(html, "utf8").replace('<script type="module">', '<script type="module">/* a newer page */'));
  await sleep(65_000);
  check(S, "newer page code waits while the page is in view, however long the reader sits still", await page.evaluate(() => window.__oldCode === true).catch(() => false));
  check(S, "...and the reader is where they were", (await rowTop()) === parked, `${parked} -> ${await rowTop()}`);

  // out of sight: taken in - with the editors slow to build once it is
  await page.route("**/vs/editor/editor.main.js", async (route) => {
    await sleep(5_000);
    await route.continue();
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const reloaded = await until(async () => ((await page.evaluate(() => window.__oldCode === true).catch(() => true)) ? undefined : true), 20_000);
  check(S, "out of sight, the page takes the new code in", reloaded === true);
  await page.waitForSelector('.row[data-path="c.ts"] .monaco-diff-editor', { timeout: 30_000 }).catch(() => undefined);
  await sleep(4_000);
  const back = await rowTop().catch(() => undefined);
  check(S, "...and comes back to the same place in the file, though its editors were seconds building", back !== undefined && Math.abs(back - parked) <= 4, `${parked} -> ${back}`);
  // any reload, the editors slow to build: the place is held until they are
  await page.reload();
  await page.waitForSelector('.row[data-path="c.ts"] .monaco-diff-editor', { timeout: 30_000 }).catch(() => undefined);
  await sleep(4_000);
  const again = await rowTop().catch(() => undefined);
  check(S, "a reload comes back deep in the file it left, its editors seconds building", again !== undefined && Math.abs(again - parked) <= 4, `${parked} -> ${again}`);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BM: a bubble's comments, listed ─────────────────────────────────────────
   a click on a bubble in the contents lists the comments it counts - by line
   for a file, under their files' names for a chapter - and nothing else: the
   file isn't selected or gone to. A comment clicked in the list is gone to:
   its line on screen, unfolded where an unchanged stretch hid it, the thread
   lit. Clear closes the open ones there, and only those - GitHub's stay, and
   Undo opens them again. A chapter, open or folded, and a folder of the files
   tree carry their files' bubbles; a comment on a file the change no longer
   has is gone to among the stray comments */
const scenarioBM = async () => {
  const S = "BM";
  const repo = fresh("repo-bm");
  gitInit(repo);
  const lines = (name, n) => Array.from({ length: n }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
  write(repo, { "src/long.ts": lines("v", 120), "src/other.ts": "const other = 1;\n", "docs/readme.md": "# readme\n", "src/gone.ts": "a\nb\n" });
  sh("git add . && git commit -qm base && git checkout -qb feature", repo);
  swap(repo, "src/long.ts", "v3 = 3", "v3 = 300");
  swap(repo, "src/long.ts", "v110 = 110", "v110 = 1100");
  swap(repo, "src/other.ts", "other = 1", "other = 2");
  swap(repo, "docs/readme.md", "# readme", "# read me");
  sh("git commit -qam change", repo);
  const id = `bm-${Date.now()}`;
  const { html } = build(
    repo,
    "bm",
    {
      meta: { title: "BM" },
      groups: [
        { title: "Code", items: ["src/long.ts", "src/other.ts"].map((path) => ({ path, status: "M" })) },
        { title: "Docs", items: [{ path: "docs/readme.md", status: "M" }] },
      ],
    },
    `--mode pr --base main --head feature --id ${id}`,
  );
  mkdirSync(join(ROOT, id), { recursive: true });
  const said = (from, text, extra = {}) => ({ from, text, ...extra });
  putNotes(id, {
    // line 61 is deep in an unchanged stretch, folded away
    "src/long.ts": [
      { line: 61, messages: [said("agent", "is this still used?", { asking: true })] },
      { line: 111, messages: [said("reviewer", "why 1100?")] },
    ],
    "src/other.ts": [{ line: 1, messages: [said("reviewer", "rename?"), said("agent", "done")] }],
    "src/gone.ts": [{ line: 2, messages: [said("agent", "this moved out", { asking: true })] }],
  });
  writeFileSync(join(ROOT, id, "github.json"), JSON.stringify({
    pr: 1, url: "https://example.invalid/pull/1", title: "BM", state: "OPEN", fetchedAt: new Date().toISOString(), viewer: "me",
    threads: [{
      id: "t-bm", replyTo: 1, path: "src/long.ts", line: 4, side: "RIGHT", outdated: false, resolved: false, url: "https://example.invalid/t",
      comments: [{ author: "someone", body: "a constant?", createdAt: "", url: "" }],
    }],
    conversation: [], verdicts: [], checks: [],
  }));
  const notesOnDisk = () => JSON.parse(readFileSync(join(ROOT, id, "notes.json"), "utf8"));
  const closedOnDisk = () => Object.entries(notesOnDisk()).flatMap(([path, notes]) => notes.filter((note) => note.closedThrough !== undefined).map((note) => `${path}:${note.line}`)).sort();

  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await sleep(300);
  const menu = page.locator(".comments-menu:popover-open");
  const sideFile = (name) => page.locator(".sidebar .tree-file", { has: page.locator(".tree-base", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });
  const sideChapter = (title) => page.locator(".sidebar .tree-group-head", { hasText: title });
  const items = () => menu.locator(".comments-menu-item").evaluateAll((nodes) => nodes.map((node) => node.innerText.replace(/\s+/g, " ").trim()));
  const fileNames = () => menu.locator(".comments-menu-name").allInnerTexts();
  await until(() => sideFile("long.ts").locator(".note-bubble").count());

  // every level carries what is under it, open or not
  const codeHead = await threadsShown(sideChapter("Code"));
  const codeFiles = await threadsShown(page.locator(".sidebar .tree-group", { hasText: "Code" }).locator(".tree-file"));
  check(S, "an open chapter in the contents carries its files' bubbles", (await sideChapter("Code").locator('.caret[aria-expanded="true"]').count()) === 1 && codeHead.keys.length === 4 && JSON.stringify(codeHead.keys) === JSON.stringify(codeFiles.keys), JSON.stringify([codeHead.keys, codeFiles.keys]));
  check(S, "...as does an open chapter in the reading order", (await threadsShown(page.locator("main .group.is-open .group-head", { hasText: "Code" }))).keys.length === 4);
  check(S, "...and a chapter with no comments, none", (await sideChapter("Docs").locator(".note-bubble").count()) === 0);
  const opacityOf = (locator) => locator.locator(".note-bubbles").first().evaluate((node) => getComputedStyle(node).opacity);
  check(S, "a chapter's bubbles show at half strength, so the files they are on stand out", (await opacityOf(sideChapter("Code"))) === "0.5" && (await opacityOf(page.locator("main .group-head", { hasText: "Code" }))) === "0.5");
  check(S, "...and a file's at full strength", (await opacityOf(sideFile("long.ts"))) === "1", await opacityOf(sideFile("long.ts")));

  // a file's bubble: its comments by line, and nothing else happens
  const scrolled = await page.evaluate(() => window.scrollY);
  const selectedBefore = await page.locator(".sidebar .tree .is-selected").allInnerTexts();
  await sideFile("long.ts").locator(".note-bubble").first().click();
  await menu.waitFor({ timeout: 3_000 }).catch(() => undefined);
  const ofFile = await items();
  check(S, "a click on a file's bubble lists its comments, each by its line", ofFile.length === 3 && ofFile[0].includes("L4") && ofFile[0].includes("someone on GitHub") && ofFile[1].includes("L61") && ofFile[2].includes("L111"), JSON.stringify(ofFile));
  check(S, "...without the file's name, it being the file's own", (await fileNames()).length === 0);
  check(S, "...and the click neither goes to the file nor selects it", (await page.evaluate(() => window.scrollY)) === scrolled && JSON.stringify(await page.locator(".sidebar .tree .is-selected").allInnerTexts()) === JSON.stringify(selectedBefore));
  await sideFile("long.ts").locator(".note-bubble").first().click();
  await sleep(300);
  check(S, "a second click on the bubble closes the list", (await menu.count()) === 0);

  // gone to: the line on screen, unfolded, the thread lit
  await sideFile("long.ts").locator(".note-bubble").first().click();
  await menu.locator(".comments-menu-item", { hasText: "L61" }).click();
  const zone = page.locator('.row[data-path="src/long.ts"] .note-zone', { hasText: "is this still used?" });
  const shown = await until(async () => {
    const box = await zone.evaluate((node) => {
      const at = node.getBoundingClientRect();
      const header = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0;
      return { top: at.top, height: at.height, header, window: window.innerHeight };
    }).catch(() => undefined);
    return box !== undefined && box.height > 0 && box.top > box.header && box.top < box.window - 40 ? box : undefined;
  }, 10_000);
  check(S, "a comment clicked in the list is gone to: its line on screen, unfolded from an unchanged stretch", shown !== undefined, JSON.stringify(shown ?? (await zone.evaluate((node) => node.getBoundingClientRect().toJSON()).catch((error) => error.message))));
  check(S, "...the list closed", (await menu.count()) === 0);
  check(S, "...and the thread lit for a moment, so it's plain which", (await page.locator(".note-zone.is-gone-to", { hasText: "is this still used?" }).count()) === 1);
  check(S, "...its file the one being read", (await page.locator('.row[data-path="src/long.ts"]').evaluate((node) => node.classList.contains("is-active"))) || (await sideFile("long.ts").evaluate((node) => node.classList.contains("is-active"))));

  // a chapter's: under their files' names; Clear closes the open ones
  await sideChapter("Code").locator(".note-bubble").first().click();
  await menu.waitFor({ timeout: 3_000 }).catch(() => undefined);
  check(S, "a chapter's bubble lists its comments under their files' names", JSON.stringify(await fileNames()) === '["long.ts","other.ts"]' && (await items()).length === 4, JSON.stringify([await fileNames(), await items()]));
  check(S, "...offers to clear the open ones, and says GitHub's stay", (await menu.locator(".comments-menu-clear").innerText()).includes("2") && (await menu.locator(".comments-menu-note").count()) === 1, await menu.locator(".comments-menu-foot").innerText().catch(() => "none"));
  await menu.locator(".comments-menu-clear").click();
  const closed = await until(() => {
    const now = closedOnDisk();
    return now.length === 2 ? now : undefined;
  });
  check(S, "Clear closes the chapter's open threads, and only those", JSON.stringify(closed) === '["src/long.ts:111","src/long.ts:61"]', JSON.stringify(closedOnDisk()));
  const greyed = await until(async () => {
    const shownNow = await threadsShown(sideChapter("Code"));
    return shownNow.keys.filter((key) => !key.startsWith("is-resolved")).length === 1 ? shownNow.keys : undefined;
  });
  check(S, "...its bubbles say so - only GitHub's thread still open", greyed !== undefined, JSON.stringify((await threadsShown(sideChapter("Code"))).keys));
  await page.locator(".toast", { hasText: "cleared" }).locator("button", { hasText: "Undo" }).click();
  const reopened = await until(() => closedOnDisk().length === 0);
  check(S, "...and Undo opens them again", reopened === true, JSON.stringify(closedOnDisk()));

  // the contents' root: every comment, to go to any or clear them all
  const root = page.locator(".sidebar-head .sidebar-comments");
  const rootShown = await threadsShown(root);
  check(S, "the contents' root carries every comment there is, the stray ones too", rootShown.keys.length === 5, JSON.stringify(rootShown.keys));
  await root.locator(".note-bubble").first().click();
  await menu.waitFor({ timeout: 3_000 }).catch(() => undefined);
  check(S, "...a click on it lists them all, under their files' names", JSON.stringify(await fileNames()) === '["long.ts","other.ts","gone.ts"]', JSON.stringify(await fileNames()));
  await menu.locator(".comments-menu-clear").click();
  const allClosed = await until(() => {
    const now = closedOnDisk();
    return now.length === 3 ? now : undefined;
  });
  check(S, "...and Clear there closes every open thread", JSON.stringify(allClosed) === '["src/gone.ts:2","src/long.ts:111","src/long.ts:61"]', JSON.stringify(closedOnDisk()));
  await page.locator(".toast", { hasText: "cleared" }).locator("button", { hasText: "Undo" }).click();
  await until(() => closedOnDisk().length === 0);

  // a folder of the files tree carries its files', open
  await page.selectOption('select[aria-label="Contents view"]', "tree");
  await page.waitForSelector(".fs-tree [role=treeitem]").catch(() => undefined);
  const srcHead = page.locator('.sidebar .fs-tree .fs-dir-head[role=treeitem][aria-label="src"]');
  check(S, "an open folder of the files tree carries the bubbles of the files under it", (await srcHead.getAttribute("aria-expanded").catch(() => null)) === "true" && (await threadsShown(srcHead)).keys.length === 4, JSON.stringify((await threadsShown(srcHead)).keys));
  await page.selectOption('select[aria-label="Contents view"]', "guided");
  await sleep(300);

  // a stray comment: to its place at the end
  await page.locator(".stray-comments-link .note-bubble").first().click();
  await menu.waitFor({ timeout: 3_000 }).catch(() => undefined);
  check(S, "the stray comments' bubble lists them under their files", JSON.stringify(await fileNames()) === '["gone.ts"]');
  await menu.locator(".comments-menu-item").first().click();
  const strayShown = await until(async () => {
    const box = await page.locator('.stray-file[data-path="src/gone.ts"]').evaluate((node) => ({ top: node.getBoundingClientRect().top, window: window.innerHeight }));
    return box.top >= 0 && box.top < box.window - 40 ? box : undefined;
  }, 5_000);
  check(S, "...and one clicked is gone to among them", strayShown !== undefined, JSON.stringify(await page.locator('.stray-file[data-path="src/gone.ts"]').evaluate((node) => node.getBoundingClientRect().top)));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BL: a switch is said at once, however long the repo takes to read ───
   Which branch is checked out is one git read. Switching the working copy
   says so at once - HEAD moves, the spinner goes - while every snapshot of
   the repo is slow, as a big stack's is, and one is under way */
const scenarioBL = async () => {
  const S = "BL";
  const repo = join(ROOT, "repo-bl");
  rmSync(repo, { recursive: true, force: true });
  sh(`${SKILL}/fixtures/localStack.sh ${repo}`, ROOT);
  sh("git checkout -q api", repo);
  const stackJson = join(ROOT, "bl-stack.json");
  writeFileSync(stackJson, sh(`node ${SKILL}/resolveStack.ts --stack`, repo));
  const files = sh(`${SKILL}/changedFiles.sh pr auth api`, repo)
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  const { html } = build(
    repo,
    "bl",
    { meta: { title: "api" }, groups: [{ title: "x", items: files.map(([status, path]) => ({ path, status: status.charAt(0) })) }] },
    `--mode pr --base auth --head api --stack ${stackJson} --id bl-${Date.now()}`,
  );
  const slow = 6_000;
  const server = await serve(repo, html, { env: { GR_SLOW_SNAPSHOT_MS: String(slow) } });
  const { page, errors } = await open(server.port);
  const branch = () => sh("git rev-parse --abbrev-ref HEAD", repo).trim();
  const step = (name) => page.locator(".stack-step", { has: page.locator(".stack-number", { hasText: new RegExp(`^${name}$`) }) });
  await until(async () => ((await page.locator(".commit-bar .head-pointer").count()) === 1 ? true : undefined), 30_000);
  // a snapshot under way as the switch is asked for: a branch moved
  sh("git branch -f bl-elsewhere HEAD", repo);
  await sleep(500);

  await step("ui").locator(".stack-pr-more").click();
  const asked = Date.now();
  await step("ui").locator(".stack-pr-menu [role=menuitem]", { hasText: "Switch working copy to here" }).click();
  const switched = await until(() => (branch() === "ui" ? true : undefined), 20_000);
  check(S, "(the working copy is on ui)", switched === true, branch());
  const spinnerGone = await until(async () => ((await step("ui").locator(".working-copy-moving").count()) === 0 ? Date.now() : undefined), 20_000);
  const tookMs = spinnerGone === undefined ? undefined : spinnerGone - asked;
  check(S, "switching the working copy is said at once, not after the repo is read again", tookMs !== undefined && tookMs < slow / 2, `${tookMs}ms, each snapshot ${slow}ms`);
  // api, being read, is checked out no more: HEAD leaves its commit bar
  const headLeft = await until(async () => ((await page.locator(".commit-bar .head-pointer").count()) === 0 ? Date.now() : undefined), 20_000);
  check(S, "...HEAD leaves the commit bar of the PR it left, as soon", headLeft !== undefined && headLeft - asked < slow / 2, `${headLeft === undefined ? "never" : `${headLeft - asked}ms`}`);
  check(S, "...the menu offers no switch to where it is now", await (async () => {
    await step("ui").locator(".stack-pr-more").click();
    const disabled = await step("ui").locator(".stack-pr-menu [role=menuitem]", { hasText: "Switch working copy to here" }).isDisabled();
    await page.keyboard.press("Escape");
    return disabled;
  })());
  // and once the repo is read again, it stays said: a snapshot from before
  // the switch never puts HEAD back where it was
  let back = false;
  const watch = setInterval(() => void page.locator(".commit-bar .head-pointer").count().then((count) => (back ||= count > 0)).catch(() => {}), 100);
  await sleep(slow * 2 + 1_000);
  clearInterval(watch);
  check(S, "...and the snapshots read since don't take it back", !back && branch() === "ui");
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BK: the PR and commit bars keep their nodes and their scroll ─────────
   Picking a PR or a commit changes which pill is current, and nothing else:
   every node of both bars stays the node it was, and each bar stays scrolled
   where it was, so the pill clicked is still under the pointer */
const scenarioBK = async () => {
  const S = "BK";
  const repo = fresh("repo-bk");
  gitInit(repo);
  write(repo, { "README.md": "bk\n" });
  sh("git add -A && git commit -qm trunk", repo);
  const names = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
  let below = "main";
  const dir = fresh("stack-bk");
  for (const name of names) {
    sh(`git checkout -qb ${name}`, repo);
    const count = name === "p1" || name === "p6" ? 7 : 2;
    for (let at = 1; at <= count; at += 1) {
      write(repo, { [`${name}/f${at}.ts`]: `export const ${name}f${at} = ${at};\n` });
      sh(`git add -A && git commit -qm '${name}: a longish subject for commit number ${at}'`, repo);
    }
    writeFileSync(join(dir, `${name}.groups.json`), JSON.stringify({ meta: { title: name }, groups: [{ title: name, items: Array.from({ length: count }, (_, at) => ({ path: `${name}/f${at + 1}.ts`, status: "A" })) }] }));
    below = name;
  }
  sh("git checkout -q main", repo);
  const entry = (key, base) => ({ key, label: key, title: `${key} - a title long enough to make the bar scroll`, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "p1", entries: names.map((name, at) => entry(name, at === 0 ? "main" : names[at - 1])) }));
  const html = join(ROOT, "bk.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const server = await serve(repo, html);
  const page = await browser.newPage({ viewport: { width: 700, height: 800 }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.port}/?review=p1`);
  await page.waitForSelector(".row", { state: "attached" });
  await sleep(1500);

  /** every node of a bar marked, its scroll set: what is kept is checked after */
  const mark = (selector, scrollLeft) =>
    page.evaluate(
      ({ selector, scrollLeft }) => {
        const bar = document.querySelector(selector);
        if (bar === null) return undefined;
        // scrolled as a reader scrolls it: the bar is theirs from then on
        bar.dispatchEvent(new WheelEvent("wheel", { deltaX: 1, bubbles: true }));
        if (scrollLeft !== undefined) bar.scrollLeft = scrollLeft;
        bar.__kept = true;
        for (const node of bar.querySelectorAll("*")) node.__kept = true;
        return { scrollLeft: bar.scrollLeft, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth };
      },
      { selector, scrollLeft },
    );
  /** the bar scrolled so the pill is in view just right of what is pinned at
      its left - neither end of the bar - every node of it marked */
  const reveal = (selector, text) =>
    page.evaluate(
      ({ selector, text }) => {
        const bar = document.querySelector(selector);
        const pill = [...(bar?.querySelectorAll("button") ?? [])].find((node) => node.textContent?.includes(text));
        if (bar === null || pill === undefined) return undefined;
        const pinned = bar.querySelector(".bar-pinned")?.getBoundingClientRect().right ?? bar.getBoundingClientRect().left;
        bar.dispatchEvent(new WheelEvent("wheel", { deltaX: 1, bubbles: true }));
        bar.scrollLeft += pill.getBoundingClientRect().left - pinned - 60;
        bar.__kept = true;
        for (const node of bar.querySelectorAll("*")) node.__kept = true;
        return { scrollLeft: bar.scrollLeft, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth };
      },
      { selector, text },
    );
  /** what is left of what was marked: the bar, the pills, and its scroll */
  const kept = (selector, pills) =>
    page.evaluate(
      ({ selector, pills }) => {
        const bar = document.querySelector(selector);
        if (bar === null) return { bar: false };
        const all = [...bar.querySelectorAll(pills)];
        const made = [...bar.querySelectorAll("*")].filter((node) => node.__kept !== true).map((node) => `${node.tagName.toLowerCase()}.${[...node.classList].join(".")}`);
        return { bar: bar.__kept === true, pills: all.length, keptPills: all.filter((node) => node.__kept === true).length, made, scrollLeft: bar.scrollLeft };
      },
      { selector, pills },
    );
  /** whether a pill is wholly inside its bar's visible width */
  const inView = (selector, text) =>
    page.evaluate(
      ({ selector, text }) => {
        const bar = document.querySelector(selector);
        const pill = [...(bar?.querySelectorAll("button") ?? [])].find((node) => node.textContent?.includes(text));
        if (bar === null || pill === undefined) return false;
        const box = bar.getBoundingClientRect();
        const at = pill.getBoundingClientRect();
        return at.left >= box.left - 1 && at.right <= box.right + 1;
      },
      { selector, text },
    );
  const currentPr = () => page.locator(".stack-bar .stack-pr-pill.is-current .stack-number").innerText().catch(() => "");

  const stackBar = ".stack-bar";
  const stackPills = ".stack-pr-pill";
  const wide = await reveal(stackBar, "p5");
  check(S, "(the stack bar is longer than the window, scrolled part way along)", wide !== undefined && wide.scrollWidth > wide.clientWidth + 100 && wide.scrollLeft > 0 && wide.scrollLeft < wide.scrollWidth - wide.clientWidth, JSON.stringify(wide));
  await page.locator(".stack-bar .stack-pr", { hasText: "p5" }).first().click();
  const onP6 = await until(async () => ((await currentPr()) === "p5" && new URL(page.url()).searchParams.get("review") === "p5" ? true : undefined), 15_000);
  await sleep(1000);
  const afterPr = await kept(stackBar, stackPills);
  check(S, "(on p5)", onP6 === true, `${await currentPr()} ${page.url()}`);
  check(S, "picking a PR makes no node of the stack bar anew - the bar, every pill, all in them", afterPr.bar === true && afterPr.made.length === 0 && afterPr.pills > 0 && afterPr.keptPills === afterPr.pills, JSON.stringify(afterPr));
  check(S, "...and its scroll, the PR picked still in view", afterPr.scrollLeft === wide?.scrollLeft && (await inView(stackBar, "p5")), JSON.stringify({ afterPr, wide }));

  const commitBar = ".commit-bar";
  const commitPills = ".commit-pill";
  const stackNow = await mark(stackBar, 400);
  const along = await reveal(commitBar, "number 5");
  check(S, "(the commit bar is longer than the window, scrolled part way along)", along !== undefined && along.scrollWidth > along.clientWidth + 100 && along.scrollLeft > 0 && along.scrollLeft < along.scrollWidth - along.clientWidth, JSON.stringify(along));
  const last = page.locator(".commit-bar .commit-step", { hasText: "number 5" }).first();
  const sha = (await last.locator(".commit-sha").innerText()).trim();
  await last.click();
  const onCommit = await until(async () => ((await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).includes(sha) ? true : undefined), 15_000);
  await sleep(1000);
  const afterCommit = await kept(commitBar, commitPills);
  check(S, "(on the commit)", onCommit === true);
  check(S, "picking a commit makes no node of the commit bar anew", afterCommit.bar === true && afterCommit.made.length === 0 && afterCommit.pills > 0 && afterCommit.keptPills === afterCommit.pills, JSON.stringify(afterCommit));
  check(S, "...and its scroll, the commit picked still in view", afterCommit.scrollLeft === along?.scrollLeft && (await inView(commitBar, sha)), JSON.stringify({ afterCommit, along }));
  const stackAfterCommit = await kept(stackBar, stackPills);
  check(S, "...and the stack bar's too", stackAfterCommit.bar === true && stackAfterCommit.made.length === 0 && stackAfterCommit.keptPills === stackAfterCommit.pills && stackAfterCommit.scrollLeft === stackNow?.scrollLeft, JSON.stringify({ stackAfterCommit, stackNow }));

  await page.locator(".commit-bar .commit-step", { hasText: "all" }).first().click();
  await until(async () => (new URL(page.url()).searchParams.get("commit") === null ? true : undefined), 15_000);
  await sleep(1000);
  const afterAll = await kept(commitBar, commitPills);
  check(S, "back to all of the PR: the same nodes, the same scroll", afterAll.bar === true && afterAll.made.length === 0 && afterAll.keptPills === afterAll.pills && afterAll.scrollLeft === along?.scrollLeft, JSON.stringify(afterAll));

  // to another PR: the commit bar is the same bar, its pills the PR's
  const stackBefore = await reveal(stackBar, "p3");
  await mark(commitBar, undefined);
  await page.locator(".stack-bar .stack-pr", { hasText: "p3" }).first().click();
  await until(async () => ((await currentPr()) === "p3" ? true : undefined), 15_000);
  await sleep(1000);
  const backPr = await kept(stackBar, stackPills);
  check(S, "picking another PR again: the stack bar's nodes and scroll still the same, the PR picked in view", backPr.bar === true && backPr.made.length === 0 && backPr.keptPills === backPr.pills && backPr.scrollLeft === stackBefore?.scrollLeft && stackBefore.scrollLeft > 0 && (await inView(stackBar, "p3")), JSON.stringify({ backPr, stackBefore }));
  const commitsOfP3 = await kept(commitBar, commitPills);
  check(S, "...and the commit bar is the same bar, showing p3's commits from their start", commitsOfP3.bar === true && commitsOfP3.scrollLeft === 0, JSON.stringify(commitsOfP3));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();

  // a page opened on a PR, and a commit, far along their bars: each bar
  // scrolled to show it - and still, once everything has come in
  const sixth = sh("git log --format=%H -1 --grep='number 6' p6", repo).trim();
  const opened = await browser.newPage({ viewport: { width: 700, height: 800 }, colorScheme: "dark" });
  await opened.goto(`http://127.0.0.1:${server.port}/?review=p6&commit=${sixth}`);
  await opened.waitForSelector(".row", { state: "attached" });
  const shownOn = async (selector, current) =>
    opened.evaluate(
      ({ selector, current }) => {
        const bar = document.querySelector(selector);
        const pill = bar?.querySelector(current);
        if (bar === null || pill === null || pill === undefined) return { shown: false, why: "no bar or pill" };
        const box = bar.getBoundingClientRect();
        const pinned = bar.querySelector(".bar-pinned")?.getBoundingClientRect().right ?? box.left;
        const at = pill.getBoundingClientRect();
        return { shown: at.left >= pinned - 1 && at.right <= box.right + 1, left: Math.round(at.left), right: Math.round(at.right), pinned: Math.round(pinned), barRight: Math.round(box.right), scrollLeft: bar.scrollLeft };
      },
      { selector, current },
    );
  const prShown = await until(async () => ((await shownOn(".stack-bar", ".stack-pr-pill.is-current")).shown ? true : undefined), 10_000);
  const commitShown = await until(async () => ((await shownOn(".commit-bar", ".commit-pill:has(.is-current)")).shown ? true : undefined), 10_000);
  check(S, "a page opened on a PR far along the stack shows its pill in the stack bar", prShown === true, JSON.stringify(await shownOn(".stack-bar", ".stack-pr-pill.is-current")));
  check(S, "...and on a commit far along its PR, that commit's pill in the commit bar", commitShown === true, JSON.stringify(await shownOn(".commit-bar", ".commit-pill:has(.is-current)")));
  await sleep(4_000);
  check(S, "...both still in view once everything has come in", (await shownOn(".stack-bar", ".stack-pr-pill.is-current")).shown && (await shownOn(".commit-bar", ".commit-pill:has(.is-current)")).shown, JSON.stringify([await shownOn(".stack-bar", ".stack-pr-pill.is-current"), await shownOn(".commit-bar", ".commit-pill:has(.is-current)")]));
  await opened.close();
  server.stop();
};

/* ── BI: a file read, then its commit remade ──────────────────────────────
   A PR's file read whole is read as its commit's change. The commit amended
   since, its change grown, the file is half read - and its diff, reading all
   of the PR as in the commit, says what was read and what changed since,
   not that all of it is new */
const scenarioBI = async () => {
  const S = "BI";
  const repo = fresh("repo-bi");
  gitInit(repo);
  const lines = (edits) => Array.from({ length: 30 }, (_, at) => `export const a${at} = ${edits[at] ?? at};\n`).join("");
  write(repo, { "a.ts": lines({}) });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": lines({ 2: 100 }) });
  sh("git commit -qam change", repo);
  const id = `bi-${Date.now()}`;
  const { html } = build(repo, "bi", { meta: { title: "BI" }, groups: [{ title: "All", items: [{ path: "a.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id ${id}`);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.waitForSelector('.row[data-path="a.ts"]', { state: "attached" });
  const state = () => tickBoxOf(page, "a.ts").catch(() => "no row");
  const becomes = async (want) => (await until(async () => ((await state()) === want ? true : undefined), 15_000)) === true;
  const current = async () => (await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).trim();
  const read = async (label) => {
    await page.locator(".commit-bar .commit-step", { hasText: label }).first().click();
    await until(async () => ((await current()).includes(label) ? true : undefined), 10_000);
    await sleep(300);
  };
  const labels = () => page.locator('.row[data-path="a.ts"] .tick-label').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
  const marked = async () => {
    await openDiff(page, "a.ts");
    return until(async () => {
      const said = await labels();
      return said.includes("previously ticked") && said.includes("changes since ticked") ? said : undefined;
    }, 10_000);
  };

  await page.locator('.row[data-path="a.ts"] .row-head input.tick').first().check();
  check(S, "(the file read)", await becomes("ticked"), await state());
  // its commit amended: a second change, far from the first
  write(repo, { "a.ts": lines({ 2: 100, 25: 200 }) });
  sh("git commit -q --amend -am change", repo);
  const amended = sh("git rev-parse --short HEAD", repo).trim();
  check(S, "a file read, its commit amended since with more in it: it is half read", await becomes("half"), await state());
  const all = await marked();
  check(S, "...and reading all of the PR, its diff marks what was read and what changed since", all !== undefined, JSON.stringify(await labels()));
  await until(async () => ((await page.locator(".commit-bar .commit-step", { hasText: amended }).count()) > 0 ? true : undefined), 30_000);
  await read(amended);
  check(S, "...as reading the commit does", (await becomes("half")) && (await marked()) !== undefined, `${await state()} ${JSON.stringify(await labels())}`);
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BJ: what has been read is what was read ──────────────────────────────
   A tick is of a change to a file - its lines taken out and put in - and of
   where it was made, never of the commit it was in. Nothing that leaves a
   change as it was loses its reading: its commit amended with its dates
   kept, reset back, rebased onto an edit of the same file. A file edited
   since is half read, just its new hunk marked; one reworked whole is half,
   not unread; one unticked stays unticked as its commit is remade */
const scenarioBJ = async () => {
  const S = "BJ";
  const repo = fresh("repo-bj");
  gitInit(repo);
  const lines = (edits) => Array.from({ length: 40 }, (_, at) => `export const v${at} = ${edits[at] ?? at};\n`).join("");
  write(repo, { "a.ts": lines({}), "b.ts": lines({}) });
  sh("git add -A && git commit -qm base && git checkout -qb feature", repo);
  write(repo, { "a.ts": lines({ 5: 50, 30: 300 }), "b.ts": lines({ 5: 51 }), "c.ts": "export const c = 1;\nexport const d = 2;\n" });
  sh("git add -A && git commit -qm 'the change'", repo);
  const original = sh("git rev-parse HEAD", repo).trim();
  const id = `bj-${Date.now()}`;
  const items = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, status: path === "c.ts" ? "A" : "M" }));
  const { html } = build(repo, "bj", { meta: { title: "BJ" }, groups: [{ title: "All", items }] }, `--mode pr --base main --head feature --id ${id}`);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.waitForSelector('.row[data-path="c.ts"]', { state: "attached" });
  const state = (path) => tickBoxOf(page, path).catch(() => "no row");
  const states = async () => `a ${await state("a.ts")}, b ${await state("b.ts")}, c ${await state("c.ts")}`;
  const become = async (want) => (await until(async () => ((await states()) === want ? true : undefined), 20_000)) === true;
  // the commit remade as git would, its dates kept: only its hash is new
  const amend = () => sh(`GIT_COMMITTER_DATE="$(git log -1 --format=%cI)" git commit -q --amend --no-edit -a`, repo);
  const labels = (path) => page.locator(`.row[data-path="${path}"] .tick-label`).evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
  // every state a and c's boxes are shown in, from now: a file read must
  // never be shown unread while its commit is remade, even for a moment
  const watch = () =>
    page.evaluate(() => {
      window.clearInterval(window.__boxTimer);
      window.__boxSeen = { "a.ts": [], "c.ts": [] };
      window.__boxTimer = window.setInterval(() => {
        for (const path of ["a.ts", "c.ts"]) {
          const box = document.querySelector(`.row[data-path="${path}"] .row-head input.tick`);
          const shown = box === null ? "no row" : box.checked ? "ticked" : box.indeterminate ? "half" : "unticked";
          if (window.__boxSeen[path].at(-1) !== shown) window.__boxSeen[path].push(shown);
        }
      }, 20);
    });
  const seen = () => page.evaluate(() => window.__boxSeen);
  const neverUnread = async () => {
    const shown = await seen();
    return ["a.ts", "c.ts"].every((path) => shown[path].every((each) => each === "ticked"));
  };

  for (const path of ["a.ts", "b.ts", "c.ts"]) {
    await page.locator(`.row[data-path="${path}"] .row-head input.tick`).first().check();
  }
  check(S, "(all three read)", await become("a ticked, b ticked, c ticked"), await states());

  await watch();
  write(repo, { "b.ts": lines({ 5: 51, 20: 201 }) });
  amend();
  check(S, "a commit amended with its dates kept: the files it left as they were stay read, the one edited is half read", await become("a ticked, b half, c ticked"), await states());
  await sleep(2_000);
  check(S, "...and the files it left as they were are never shown unread meanwhile", await neverUnread(), JSON.stringify(await seen()));
  await openDiff(page, "b.ts");
  const marked = await until(async () => {
    const said = await labels("b.ts");
    return said.includes("previously ticked") && said.includes("changes since ticked") ? said : undefined;
  }, 10_000);
  check(S, "...its diff marking just the new hunk as changed since, the rest as read", JSON.stringify(marked?.slice().sort()) === '["changes since ticked","previously ticked"]', JSON.stringify(await labels("b.ts")));

  await watch();
  sh(`git reset -q --hard ${original}`, repo);
  check(S, "reset back to the commit as it was read: every file read again", await become("a ticked, b ticked, c ticked"), await states());
  await sleep(2_000);
  check(S, "...never shown unread meanwhile", await neverUnread(), JSON.stringify(await seen()));

  sh("git checkout -q main", repo);
  write(repo, { "a.ts": lines({ 15: 150 }) });
  sh("git commit -qam upstream && git checkout -q feature", repo);
  await watch();
  sh("git rebase -q main", repo);
  check(S, "rebased onto an edit of the same file elsewhere in it: still read", await become("a ticked, b ticked, c ticked"), await states());
  await sleep(2_000);
  check(S, "...never shown unread meanwhile", await neverUnread(), JSON.stringify(await seen()));

  // reworded, and a file edited in it: nothing says which commit it was
  // but what it does
  write(repo, { "b.ts": lines({ 5: 51, 33: 333 }) });
  sh(`GIT_COMMITTER_DATE="$(git log -1 --format=%cI)" git commit -q --amend -a -m reworded`, repo);
  check(S, "a commit reworded with a file edited in it: the file is half read, not unread - the rest read", await become("a ticked, b half, c ticked"), await states());
  await page.locator('.row[data-path="b.ts"] .row-head input.tick').first().check();
  check(S, "(b read again)", await become("a ticked, b ticked, c ticked"), await states());

  write(repo, { "b.ts": lines({ 12: 1200 }) });
  amend();
  check(S, "a file reworked whole, its commit remade: half read, not unread", await become("a ticked, b half, c ticked"), await states());

  await page.locator('.row[data-path="a.ts"] .row-head input.tick').first().uncheck();
  check(S, "(a unticked)", await become("a unticked, b half, c ticked"), await states());
  write(repo, { "c.ts": "export const c = 1;\nexport const d = 2;\n" });
  sh(`GIT_COMMITTER_DATE="2030-01-01T00:00:00Z" git commit -q --amend --no-edit`, repo);
  await sleep(3_000);
  check(S, "unticked, a file stays unticked as its commit is remade", (await states()) === "a unticked, b half, c ticked", await states());
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();

  // its commit remade while no server was watching, then served again: what
  // was read is read from the first paint - never shown unread meanwhile
  await sleep(500);
  sh(`GIT_COMMITTER_DATE="2031-01-01T00:00:00Z" git commit -q --amend --no-edit`, repo);
  const again = await serve(repo, html);
  const later = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
  await later.addInitScript(() => {
    window.__boxSeen = [];
    window.setInterval(() => {
      const box = document.querySelector('.row[data-path="c.ts"] .row-head input.tick');
      const shown = box === null ? undefined : box.checked ? "ticked" : box.indeterminate ? "half" : "unticked";
      if (shown !== undefined && window.__boxSeen.at(-1) !== shown) window.__boxSeen.push(shown);
    }, 20);
  });
  await later.goto(`http://127.0.0.1:${again.port}/`);
  await later.waitForSelector('.row[data-path="c.ts"]', { state: "attached" });
  const settled = await until(async () => ((await tickBoxOf(later, "c.ts").catch(() => "")) === "ticked" ? true : undefined), 20_000);
  await sleep(2_000);
  const shownLater = await later.evaluate(() => window.__boxSeen);
  check(S, "its commit remade while no server watched, then served again: a file read is read from the first paint, never shown unread", settled === true && shownLater.every((each) => each === "ticked"), JSON.stringify(shownLater));
  await later.close();
  again.stop();
};

/* ── BG: what has been read is a tree ─────────────────────────────────────
   Only a file's change in one commit (or what is staged, or only on the
   disk) is kept as read. A file read whole is read when each of its
   commits' changes is; ticking it ticks each of them, and unticking one
   leaves it half. A commit is read when its files are, the PR when its
   files are. A change remade - two read commits squashed, read edits
   committed - is still read */
const scenarioBG = async () => {
  const S = "BG";
  const repo = fresh("repo-bg");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
    return sh("git rev-parse --short HEAD", repo).trim();
  };
  commit({ "a.ts": "export const a = 0;\n", "b.ts": "export const b = 0;\n" }, "base");
  sh("git checkout -qb feature", repo);
  const first = commit({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" }, "first");
  const second = commit({ "a.ts": "export const a = 2;\n" }, "second");
  const id = `bg-${Date.now()}`;
  const { html } = build(repo, "bg", { meta: { title: "BG" }, groups: [{ title: "Both", items: [{ path: "a.ts", status: "M" }, { path: "b.ts", status: "M" }] }] }, `--mode pr --base main --head HEAD --id ${id}`);
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  await page.waitForSelector('.row[data-path="a.ts"]', { state: "attached" });

  const steps = async () => (await page.locator(".commit-bar .commit-step").allInnerTexts().catch(() => [])).map((text) => text.replace(/\s+/g, " ").trim());
  const current = async () => (await page.locator(".commit-bar .commit-step.is-current").innerText().catch(() => "")).trim();
  const read = async (label) => {
    await page.locator(".commit-bar .commit-step", { hasText: label }).first().click();
    await until(async () => ((await current()).includes(label) ? true : undefined), 10_000);
    await sleep(300);
  };
  const box = (path) => page.locator(`.row[data-path="${path}"] .row-head input.tick`).first();
  const state = (path) => tickBoxOf(page, path).catch(() => "no row");
  const becomes = async (path, want) => (await until(async () => ((await state(path)) === want ? true : undefined), 8_000)) === true;
  const count = () => page.locator(".meter .count").innerText().then((text) => text.trim()).catch(() => "");
  await until(async () => ((await steps()).length === 3 ? true : undefined), 10_000);

  // down: a file read whole is read in each commit
  await box("a.ts").check();
  await becomes("a.ts", "ticked");
  await read(first);
  check(S, "a file ticked reading all of it is ticked in each commit it changes in", await becomes("a.ts", "ticked"), `${await current()}: a.ts ${await state("a.ts")}`);
  check(S, "...and a file not ticked isn't", (await state("b.ts")) === "unticked", await state("b.ts"));
  await read(second);
  check(S, "...the last commit too", await becomes("a.ts", "ticked"), `${await current()}: a.ts ${await state("a.ts")}`);
  check(S, "what is kept is each commit's change, not the file read whole", ticksOnDisk(id).length === 2 && !ticksOnDisk(id).includes("a.ts") && ticksOnDisk(id).every((key) => key.endsWith(":a.ts")), JSON.stringify(ticksOnDisk(id)));

  // up: unticked in one commit, the file read whole is read in part
  await box("a.ts").uncheck();
  check(S, "unticked in one commit, it is unticked there", await becomes("a.ts", "unticked"), await state("a.ts"));
  await read("all");
  check(S, "...and reading all of it, it is half read", await becomes("a.ts", "half"), await state("a.ts"));
  await read(first);
  check(S, "...still read in the commit it wasn't unticked in", await becomes("a.ts", "ticked"), await state("a.ts"));
  await read(second);
  await box("a.ts").check();
  await read("all");
  check(S, "a file read in every commit it changes in is read whole", await becomes("a.ts", "ticked"), await state("a.ts"));
  check(S, "...and the PR counts it read", (await until(async () => ((await count()) === "1/2" ? true : undefined), 8_000)) === true, await count());

  // ticked whole, the PR is read; each commit with it
  await box("b.ts").check();
  check(S, "every file read, the PR is read", (await until(async () => ((await count()) === "2/2" ? true : undefined), 8_000)) === true, await count());

  // a change remade is still read: the two read commits squashed into one
  sh("git reset -q --soft main && git commit -qm squashed", repo);
  const squashed = sh("git rev-parse --short HEAD", repo).trim();
  await until(async () => ((await steps()).some((label) => label.includes(squashed)) ? true : undefined), 30_000);
  await read(squashed);
  check(S, "two read commits squashed into one: the one is read", (await becomes("a.ts", "ticked")) && (await becomes("b.ts", "ticked")), `a.ts ${await state("a.ts")}, b.ts ${await state("b.ts")}`);
  await read("all");
  check(S, "...and the PR still is", (await until(async () => ((await count()) === "2/2" ? true : undefined), 8_000)) === true && (await state("a.ts")) === "ticked", `${await count()} a.ts ${await state("a.ts")}`);

  // read edits committed: the commit made of them is read
  write(repo, { "a.ts": "export const a = 3;\n" });
  check(S, "an edit on the disk since: the file is half read", await becomes("a.ts", "half"), await state("a.ts"));
  await box("a.ts").check();
  await becomes("a.ts", "ticked");
  sh("git commit -qam edited", repo);
  const edited = sh("git rev-parse --short HEAD", repo).trim();
  await until(async () => ((await steps()).some((label) => label.includes(edited)) ? true : undefined), 30_000);
  await read(edited);
  check(S, "read edits committed: the commit they make is read", await becomes("a.ts", "ticked"), await state("a.ts"));
  await read("all");
  check(S, "...and the file read whole still is", await becomes("a.ts", "ticked"), await state("a.ts"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

/* ── BH: every PR at once is its PRs' reading ─────────────────────────────
   Every PR at once keeps nothing of its own: a file read there is read in
   each PR it changes in - kept by that PR, as each of its commits' changes -
   and a file is read there when each PR has read its part of it */
const scenarioBH = async () => {
  const S = "BH";
  const repo = fresh("repo-bh");
  gitInit(repo);
  const commit = (files, message) => {
    write(repo, files);
    sh(`git add -A && git commit -qm '${message}'`, repo);
    return sh("git rev-parse HEAD", repo).trim();
  };
  commit({ "README.md": "bh\n" }, "trunk");
  sh("git checkout -qb one", repo);
  const oneSha = commit({ "a.ts": "export const a = 1;\n" }, "one: add a");
  sh("git checkout -qb two", repo);
  const twoSha = commit({ "a.ts": "export const a = 2;\n", "b.ts": "export const b = 1;\n" }, "two: change a, add b");

  const dir = fresh("stack-bh");
  const entry = (key, base) => ({ key, label: key, title: key, url: "", base, head: key });
  writeFileSync(join(dir, "stack.json"), JSON.stringify({ current: "two", entries: [entry("one", "main"), entry("two", "one")] }));
  const item = (path, status) => ({ path, status, note: `${path} here` });
  writeFileSync(join(dir, "one.groups.json"), JSON.stringify({ meta: { title: "one" }, groups: [{ title: "One", items: [item("a.ts", "A")] }] }));
  writeFileSync(join(dir, "two.groups.json"), JSON.stringify({ meta: { title: "two" }, groups: [{ title: "Two", items: [item("a.ts", "M"), item("b.ts", "A")] }] }));
  const html = join(ROOT, "bh.html");
  sh(`node ${SKILL}/buildStack.ts --dir ${dir} --out ${html} --repo .`, repo);
  const storeOf = (key) => shellOf(html).find((review) => (key === "all" ? review.aggregate === true : review.key === key))?.reviewId;
  const keysIn = (key) => ticksOnDisk(storeOf(key));
  const server = await serve(repo, html);
  const { page, errors } = await open(server.port);
  const state = (path) => tickBoxOf(page, path).catch(() => "no row");
  const becomes = async (path, want) => (await until(async () => ((await state(path)) === want ? true : undefined), 10_000)) === true;
  const go = async (key) => {
    if (key === "all") {
      await page.locator(".stack-bar .stack-all").click();
    } else {
      await page.goto(`http://127.0.0.1:${server.port}/?review=${key}`);
    }
    await page.waitForSelector(".row", { state: "attached" });
    await sleep(800);
  };
  await page.goto(`http://127.0.0.1:${server.port}/?review=two`);
  await page.waitForSelector(".row", { state: "attached" });
  check(S, "(the stack has every PR at once)", storeOf("all") !== undefined, JSON.stringify(shellOf(html).map((review) => review.key)));

  // down: read in every PR at once, read in each PR it changes in
  await go("all");
  await page.locator('.row[data-path="a.ts"] .row-head input.tick').first().check();
  await becomes("a.ts", "ticked");
  await go("one");
  check(S, "a file ticked reading every PR at once is ticked in each PR it changes in", await becomes("a.ts", "ticked"), await state("a.ts"));
  await go("two");
  check(S, "...the PR above too", await becomes("a.ts", "ticked"), await state("a.ts"));
  check(S, "...kept by each PR, as its commits' changes", JSON.stringify(keysIn("one")) === JSON.stringify([`${oneSha}:a.ts`]) && JSON.stringify(keysIn("two")) === JSON.stringify([`${twoSha}:a.ts`]), `${JSON.stringify(keysIn("one"))} ${JSON.stringify(keysIn("two"))}`);
  check(S, "every PR at once keeps nothing of its own", keysIn("all").length === 0, JSON.stringify(keysIn("all")));

  // up: read in a PR, read in every PR at once
  await page.locator('.row[data-path="b.ts"] .row-head input.tick').first().check();
  await becomes("b.ts", "ticked");
  await go("all");
  check(S, "a file read in the PR it is in is read in every PR at once", await becomes("b.ts", "ticked"), await state("b.ts"));
  // PR one read through, its one chapter folds: cleared from its header
  await go("one");
  await page.getByRole("button", { name: "Clear ticks" }).click();
  await becomes("a.ts", "unticked");
  check(S, "(PR one keeps nothing read)", keysIn("one").length === 0, JSON.stringify(keysIn("one")));
  await go("all");
  check(S, "a file one PR hasn't read is half read in every PR at once", await becomes("a.ts", "half"), await state("a.ts"));
  check(S, "no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  server.stop();
};

const scenarios = { BQ: scenarioBQ, BP: scenarioBP, BO: scenarioBO, BN: scenarioBN, BM: scenarioBM, BL: scenarioBL, BK: scenarioBK, BJ: scenarioBJ, BI: scenarioBI, BH: scenarioBH, BG: scenarioBG, BF: scenarioBF, BE: scenarioBE, AU: scenarioAU, AT: scenarioAT, AS: scenarioAS, AR: scenarioAR, AQ: scenarioAQ, AP: scenarioAP, BD: scenarioBD, BC: scenarioBC, BB: scenarioBB, BA: scenarioBA, AO: scenarioAO, AN: scenarioAN, AM: scenarioAM, AL: scenarioAL, AK: scenarioAK, AJ: scenarioAJ, AI: scenarioAI, AH: scenarioAH, AG: scenarioAG, AF: scenarioAF, AE: scenarioAE, AD: scenarioAD, AC: scenarioAC, AB: scenarioAB, AA: scenarioAA, Z: scenarioZ, Y: scenarioY, X: scenarioX, W: scenarioW, V: scenarioV, U: scenarioU, T: scenarioT, S: scenarioS, R: scenarioR, Q: scenarioQ, P: scenarioP, O: scenarioO, N: scenarioN, M: scenarioM, L: scenarioL, K: scenarioK, J: scenarioJ, I: scenarioI, H: scenarioH, G: scenarioG, A: scenarioA, B: scenarioB, C: scenarioC, D: scenarioD, E: scenarioE, F: scenarioF };
try {
  browser = await chromium.launch();
  readerPage = browser.newPage.bind(browser);
  browser.newPage = async (options) => {
    const page = await readerPage(options);
    await page.addInitScript(() => {
      try {
        localStorage.setItem("guidedReviewAllChapters", "1");
      } catch {
        /* no storage: one chapter at a time */
      }
    });
    return page;
  };
} catch (error) {
  console.error(`couldn't start Chromium - install it once with: pnpm exec playwright install chromium\n${error.message}`);
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(1);
}
for (const [name, run] of Object.entries(scenarios)) {
  if (only.length > 0 && !only.includes(name)) continue;
  try {
    await run();
  } catch (error) {
    // where in this file it stopped: the first of its own lines on the stack
    const at = /e2e\.mjs:(\d+)/.exec(String(error.stack ?? ""))?.[1];
    check(name, "ran to the end", false, `${String(error.message ?? error).split("\n")[0]}${at === undefined ? "" : ` (e2e.mjs:${at})`}`);
  } finally {
    // a scenario that threw never got to stop its server
    for (const proc of servers.splice(0)) proc.kill();
  }
}
await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length === 0) {
  rmSync(ROOT, { recursive: true, force: true });
} else {
  console.log(`the run's repos, pages and review stores are kept in ${ROOT}`);
}
process.exit(failed.length === 0 ? 0 : 1);
