#!/usr/bin/env node
/* What a PR's CI said, read off GitHub Actions for the page to show at the
 * top of the PR - whatever the repo being reviewed asks for, in its
 * `.guidedReview/config.json`:
 *
 *   {
 *     "actionOutputs": [
 *       {
 *         "title": "true site size",
 *         "workflow": "true site size",
 *         "job": "size",
 *         "from": "log",
 *         "start": "<!-- true-site-size -->",
 *         "end": "[true-site-size]"
 *       }
 *     ]
 *   }
 *
 * `workflow` is a workflow's name or its file (true-site-size.yml); `job` a
 * job of it by name (a matrix job's name up to its " (" will do), else the
 * first job that has the output. Each output comes from the newest finished
 * run of that workflow on the PR's head branch, and from one of:
 *
 *   log       (the default) the job's log, from the last line that starts
 *             with `start` up to the first after it that starts with `end` -
 *             or, without one, to the end of the step. What an action prints
 *             is all a log has: GitHub keeps a job's step summary
 *             (GITHUB_STEP_SUMMARY) where no api reaches, so an action that
 *             writes its report there and nowhere else needs one of the others
 *   check     the job's check run's output - title, summary and text - for an
 *             action that reports through the checks api
 *   artifact  a file (`file`) in an artifact (`artifact`) the run uploaded -
 *             a step that copies its summary into one makes any summary
 *             readable
 *
 * `open: false` starts an output folded; the reader's own folding is
 * remembered by the page either way.
 *
 * The config lives in the repo, so each PR's comes from its own branch:
 * committed there, it applies to that PR wherever the served checkout is
 * (readConfig has the order - the working tree first for the PR checked
 * out, so an edit shows within a round).
 *
 * serve.ts reads these itself, every minute, for every PR the page carries
 * that has a head branch - nothing to run beside it. Run this file directly
 * to see what a config finds for a branch, without a page:
 *
 *   node actionOutputs.ts --branch <branch> [--repo .]
 *
 * Everything shells out to `gh`, signed in as the reader, as the PR modes
 * already do. A finished job's output never changes, so each is read once.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

import { type ActionOutput, type ActionOutputs, type ActionRun } from "./src/actionTypes.ts";

const execFileAsync = promisify(execFile);

/** where in a repo its config is */
export const configPath = ".guidedReview/config.json";

export const configFileOf = (repo: string): string => join(repo, configPath);

export type ActionOutputConfig = {
  title?: string;
  workflow: string;
  job?: string;
  from?: "log" | "check" | "artifact";
  start?: string;
  end?: string;
  artifact?: string;
  file?: string;
  open?: boolean;
};

/** what is wrong with an entry of the config, if anything - said in its fold,
    so a mistake shows where the output would have */
const faultOf = (entry: ActionOutputConfig): string | undefined => {
  if (typeof entry.workflow !== "string" || entry.workflow === "") {
    return "names no workflow - give its name, or its file (eg ci.yml)";
  }
  const from = entry.from ?? "log";
  if (!["log", "check", "artifact"].includes(from)) {
    return `reads from "${String(from)}" - log, check or artifact`;
  }
  if (from === "log" && (typeof entry.start !== "string" || entry.start === "")) {
    return 'reads the log, but says no "start" - the text the line it starts at begins with';
  }
  if (from === "artifact" && (typeof entry.artifact !== "string" || typeof entry.file !== "string")) {
    return 'reads an artifact, but says no "artifact" name and "file" in it';
  }
  return undefined;
};

/** the config as a commit has it - undefined where that commit hasn't one,
    or the ref doesn't exist here. Never blocking: the server reads this for
    every PR, every round, while it answers the page */
const committedConfig = async (repo: string, ref: string): Promise<string | undefined> =>
  execFileAsync("git", ["show", `${ref}:${configPath}`], { cwd: repo, encoding: "utf8" })
    .then(({ stdout }) => stdout)
    .catch(() => undefined);

/**
 * the config for a PR, where there is one - undefined when there is none
 * anywhere, which is every repo that never asked for any of this. It lives
 * in the repo, so a PR's own branch is where its config is: committed
 * there, it applies to that PR wherever the served checkout is. In order:
 *
 *   - the working tree, first for the PR checked out there (its branch, as
 *     edited - so an edit to the config shows within a round)
 *   - the PR's head branch, as committed
 *   - the working tree, for any other PR - whatever the checkout has
 *   - the repo's default branch (origin/HEAD, else origin/main, else main)
 */
export const readConfig = async (
  repo: string,
  branch?: string,
  checkedOut = false,
): Promise<{ entries: ActionOutputConfig[]; from: string; error?: string } | undefined> => {
  const onDisk = (): { text: string; from: string } | undefined => {
    const file = configFileOf(repo);
    return existsSync(file) ? { text: readFileSync(file, "utf8"), from: configPath } : undefined;
  };
  const inCommit = async (ref: string | undefined): Promise<{ text: string; from: string } | undefined> => {
    if (ref === undefined) {
      return undefined;
    }
    const text = await committedConfig(repo, ref);
    return text === undefined ? undefined : { text, from: `${ref}:${configPath}` };
  };
  const found =
    (checkedOut ? onDisk() : undefined) ??
    (await inCommit(branch)) ??
    (checkedOut ? undefined : onDisk()) ??
    (await inCommit("origin/HEAD")) ??
    (await inCommit("origin/main")) ??
    (await inCommit("main"));
  if (found === undefined) {
    return undefined;
  }
  try {
    const config = JSON.parse(found.text) as { actionOutputs?: unknown };
    if (config.actionOutputs === undefined) {
      return { entries: [], from: found.from };
    }
    if (!Array.isArray(config.actionOutputs)) {
      return { entries: [], from: found.from, error: `${found.from}: "actionOutputs" should be a list` };
    }
    return { entries: config.actionOutputs as ActionOutputConfig[], from: found.from };
  } catch (error) {
    return { entries: [], from: found.from, error: `${found.from} can't be read: ${(error as Error).message}` };
  }
};

/** what `gh` said when it failed - its own words, not node's wrapping */
const saidBy = (error: unknown): string => {
  const failure = error as { stderr?: string; message?: string };
  const said = (failure.stderr ?? "").trim().split("\n")[0] ?? "";
  return said === "" ? (failure.message ?? "gh failed").split("\n")[0] ?? "gh failed" : said;
};

const gh = async (repo: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync("gh", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1_024 * 1_024,
  });
  return stdout;
};

/** a GitHub api read - {owner}/{repo} are the checkout's, as gh fills them in */
const api = async <T>(repo: string, endpoint: string): Promise<T> => JSON.parse(await gh(repo, ["api", endpoint])) as T;

/** a job's log as lines, without the timestamp GitHub puts on each, or the
    colours an action printed in */
export const linesOfLog = (raw: string): string[] =>
  raw
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z ?/, "")
        // eslint-disable-next-line no-control-regex
        .replace(/\u001B\[[0-9;]*[A-Za-z]/g, ""),
    );

/**
 * the part of a log an output is: from the last line starting with `start`
 * (the last, so a report printed again after a retry is read as it ended) up
 * to the first after it starting with `end`, or with "##[" - GitHub's own
 * marker of a step ending, which no output runs past either way
 */
export const cutFromLog = (lines: string[], start: string, end: string | undefined): string | undefined => {
  const from = lines.findLastIndex((line) => line.trimStart().startsWith(start));
  if (from === -1) {
    return undefined;
  }
  const after = lines.slice(from + 1).findIndex((line) => {
    const trimmed = line.trimStart();
    return (end !== undefined && end !== "" && trimmed.startsWith(end)) || trimmed.startsWith("##[");
  });
  return lines
    .slice(from, after === -1 ? lines.length : from + 1 + after)
    .join("\n")
    .trim();
};

type RawRun = {
  id: number;
  run_number: number;
  html_url: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  event: string;
  updated_at: string;
  created_at: string;
};

type RawJob = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
};

type Workflow = { id: number; name: string; path: string };

const runOf = (raw: RawRun): ActionRun => ({
  id: raw.id,
  number: raw.run_number,
  url: raw.html_url,
  sha: raw.head_sha,
  status: raw.status,
  conclusion: raw.conclusion,
  event: raw.event,
  at: raw.updated_at,
});

/** the longest an output is kept to - a page is no place for a whole log */
const maxOutput = 512 * 1_024;

/**
 * Reads the outputs a repo's config asks for, branch by branch. One per
 * served checkout: it keeps the workflows (an hour) and every finished job's
 * output (for good - it never changes) between rounds.
 */
export class ActionOutputReader {
  readonly repo: string;
  #workflows: { at: number; list: Workflow[] } | undefined;
  /** a finished job's output, by the job and what was asked of it */
  #done = new Map<string, { markdown?: string; error?: string }>();

  constructor(repo: string) {
    this.repo = repo;
  }

  async #workflowNamed(name: string): Promise<Workflow | undefined> {
    if (this.#workflows === undefined || Date.now() - this.#workflows.at > 3_600_000) {
      const listed = await api<{ workflows: Workflow[] }>(this.repo, "repos/{owner}/{repo}/actions/workflows?per_page=100");
      this.#workflows = { at: Date.now(), list: listed.workflows };
    }
    const wanted = name.toLowerCase();
    return this.#workflows.list.find(
      (workflow) =>
        workflow.name.toLowerCase() === wanted || workflow.path === name || basename(workflow.path) === name,
    );
  }

  /** what one job says, by the config entry's source */
  async #outputOf(entry: ActionOutputConfig, run: RawRun, job: RawJob): Promise<{ markdown?: string; error?: string }> {
    const key = `${job.id}|${JSON.stringify(entry)}`;
    const done = this.#done.get(key);
    if (done !== undefined) {
      return done;
    }
    let found: { markdown?: string; error?: string };
    try {
      found = await this.#read(entry, run, job);
    } catch (error) {
      // a failure to reach GitHub is worth trying again; only what a finished
      // job did or didn't say is kept
      return { error: saidBy(error) };
    }
    if (found.markdown !== undefined && found.markdown.length > maxOutput) {
      found = { markdown: `${found.markdown.slice(0, maxOutput)}\n\n*… cut short here - the rest is on GitHub*` };
    }
    this.#done.set(key, found);
    return found;
  }

  async #read(entry: ActionOutputConfig, run: RawRun, job: RawJob): Promise<{ markdown?: string; error?: string }> {
    const from = entry.from ?? "log";
    if (from === "check") {
      const check = await api<{ output?: { title?: string | null; summary?: string | null; text?: string | null } }>(
        this.repo,
        `repos/{owner}/{repo}/check-runs/${job.id}`,
      );
      const parts = [
        check.output?.title === undefined || check.output.title === null || check.output.title === "" ? "" : `### ${check.output.title}`,
        check.output?.summary ?? "",
        check.output?.text ?? "",
      ].filter((part) => part.trim() !== "");
      return parts.length === 0 ? { error: `job "${job.name}" reported no check output` } : { markdown: parts.join("\n\n") };
    }
    if (from === "artifact") {
      return this.#fromArtifact(run, entry.artifact ?? "", entry.file ?? "");
    }
    if (job.conclusion === "skipped") {
      return { error: `job "${job.name}" was skipped in this run` };
    }
    const endpoint = `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`;
    let raw: string;
    try {
      // gh refuses to print a log's colours to anything without the flag;
      // a gh from before the flag prints them regardless
      raw = await gh(this.repo, ["api", "--allow-escape-sequences", endpoint]);
    } catch (error) {
      if (!/unknown flag/i.test(saidBy(error))) {
        throw error;
      }
      raw = await gh(this.repo, ["api", endpoint]);
    }
    const cut = cutFromLog(linesOfLog(raw), entry.start ?? "", entry.end);
    return cut === undefined ?
        { error: `job "${job.name}" printed no line starting with ${JSON.stringify(entry.start)}` }
      : { markdown: cut };
  }

  async #fromArtifact(run: RawRun, name: string, file: string): Promise<{ markdown?: string; error?: string }> {
    const dir = mkdtempSync(join(tmpdir(), "guided-review-artifact-"));
    try {
      try {
        await gh(this.repo, ["run", "download", String(run.id), "-n", name, "-D", dir]);
      } catch (error) {
        return { error: `the run's artifact "${name}" can't be had: ${saidBy(error)}` };
      }
      const target = resolve(dir, file);
      if (relative(dir, target).startsWith("..") || !existsSync(target)) {
        return { error: `the artifact "${name}" has no ${file} - it has ${readdirSync(dir).join(", ") || "nothing"}` };
      }
      return { markdown: readFileSync(target, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** every output the config asks for, on one branch - undefined where the
      repo has no config at all. `checkedOut`: the branch is the one the
      served checkout has, whose working tree is its config first */
  async read(branch: string, headSha?: string, checkedOut = false): Promise<ActionOutputs | undefined> {
    const config = await readConfig(this.repo, branch, checkedOut);
    if (config === undefined) {
      return undefined;
    }
    // a round reads each workflow's runs, and each run's jobs, once
    const runsOf = new Map<number, Promise<RawRun[]>>();
    const jobsOf = new Map<number, Promise<RawJob[]>>();
    const outputs: ActionOutput[] = [];

    for (const [index, entry] of config.entries.entries()) {
      const title =
        typeof entry.title === "string" && entry.title !== "" ? entry.title
        : entry.job === undefined ? String(entry.workflow)
        : `${String(entry.workflow)} · ${entry.job}`;
      const output: ActionOutput = {
        key: `${title}#${index}`,
        title,
        workflow: String(entry.workflow),
        ...(entry.job === undefined ? {} : { job: entry.job }),
        open: entry.open !== false,
      };
      outputs.push(output);
      const fault = faultOf(entry);
      if (fault !== undefined) {
        output.error = `${config.from}: this output ${fault}`;
        continue;
      }
      try {
        const workflow = await this.#workflowNamed(entry.workflow);
        if (workflow === undefined) {
          output.error = `the repo has no workflow named ${JSON.stringify(entry.workflow)}`;
          continue;
        }
        let runs = runsOf.get(workflow.id);
        if (runs === undefined) {
          runs = api<{ workflow_runs: RawRun[] }>(
            this.repo,
            `repos/{owner}/{repo}/actions/workflows/${workflow.id}/runs?branch=${encodeURIComponent(branch)}&per_page=20`,
          ).then((listed) => listed.workflow_runs);
          runsOf.set(workflow.id, runs);
        }
        const listed = await runs;
        const finished = listed.find((run) => run.status === "completed");
        const [newest] = listed;
        if (newest !== undefined && newest !== finished && newest.status !== "completed") {
          output.newer = runOf(newest);
        }
        if (finished === undefined) {
          output.error =
            newest === undefined ?
              `${workflow.name} hasn't run on ${branch}`
            : `${workflow.name} hasn't finished a run on ${branch} yet`;
          continue;
        }
        output.run = runOf(finished);
        let jobs = jobsOf.get(finished.id);
        if (jobs === undefined) {
          jobs = api<{ jobs: RawJob[] }>(this.repo, `repos/{owner}/{repo}/actions/runs/${finished.id}/jobs?per_page=100`).then(
            (read) => read.jobs,
          );
          jobsOf.set(finished.id, jobs);
        }
        const all = await jobs;
        const candidates =
          entry.job === undefined ? all : (
            all.filter((job) => job.name === entry.job || job.name.startsWith(`${entry.job ?? ""} (`))
          );
        if (candidates.length === 0) {
          output.error = `run #${finished.run_number} has no job named ${JSON.stringify(entry.job)} - it has ${
            all.map((job) => JSON.stringify(job.name)).join(", ") || "none"
          }`;
          continue;
        }
        // the first job that has the output; failing that, what the first said
        let first: { markdown?: string; error?: string } | undefined;
        for (const job of candidates) {
          const found = await this.#outputOf(entry, finished, job);
          first ??= found;
          if (found.markdown !== undefined) {
            output.jobUrl = job.html_url;
            output.markdown = found.markdown;
            break;
          }
        }
        if (output.markdown === undefined) {
          output.jobUrl = candidates[0]?.html_url;
          output.error = first?.error ?? "nothing found";
        }
      } catch (error) {
        output.error = `couldn't read it from GitHub: ${saidBy(error)}`;
      }
    }

    return {
      fetchedAt: new Date().toISOString(),
      configFile: config.from,
      branch,
      ...(headSha === undefined ? {} : { headSha }),
      outputs,
      ...(config.error === undefined ? {} : { error: config.error }),
    };
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { repo: { type: "string" }, branch: { type: "string" } } });
  if (values.branch === undefined) {
    console.log("actionOutputs.ts --branch <branch> [--repo .]");
    process.exit(1);
  }
  const repo = resolve(values.repo ?? process.cwd());
  const read = await new ActionOutputReader(repo).read(values.branch);
  if (read === undefined) {
    console.log(`no ${configPath} in ${repo}, on ${values.branch} or the default branch - nothing is asked for`);
    process.exit(1);
  }
  if (read.error !== undefined) {
    console.log(read.error);
  }
  for (const output of read.outputs) {
    console.log(`\n── ${output.title}${output.run === undefined ? "" : `  (run #${output.run.number} of ${output.run.sha.slice(0, 7)}, ${output.run.conclusion ?? output.run.status})`}`);
    if (output.newer !== undefined) {
      console.log(`   a newer run, #${output.newer.number}, is ${output.newer.status}`);
    }
    console.log(output.markdown ?? `   ✗ ${output.error ?? "nothing"}`);
  }
}
