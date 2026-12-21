/* Which files a change touched only mechanically - nothing in them a reader
 * needs to think about - so a review can offer to tick them as read before
 * reading starts. Shared by mechanical.ts, which prints them for the agent to
 * ask about, and build.ts, which marks them in the page.
 *
 * Each hunk of a file's diff is mechanical when it is one of:
 *   - imports: every changed line is an import or re-export
 *   - reformatting: the same tokens once whitespace and the trailing commas
 *     prettier adds and removes are set aside
 *   - a rename: the same tokens but for names swapped one for another, where
 *     the old name is gone from the branch altogether - so a call switched to
 *     some other existing function doesn't pass for one
 *   - moved: code moved here or away verbatim (moveDetection.ts)
 * A file is mechanical only when every hunk of it is. Anything else - a
 * changed literal, a line added or dropped, a rename of something still used
 * elsewhere - leaves the file for reading.
 */

import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";

import { type DiffLine, type DiffLines, importLines, type Move, tokenPattern } from "./moveDetection.ts";

export type Mechanical = Record<string, string>;

const identifier = /^[A-Za-z_$][\w$]*$/;

const tokensOf = (lines: DiffLine[]): string[] => {
  const tokens = lines.flatMap((line) => [...line.text.matchAll(tokenPattern)].map((match) => match[0]));
  return tokens.filter((token, index) => !(token === "," && /^[)\]}>]$/.test(tokens[index + 1] ?? "")));
};

/** whether an identifier still appears anywhere in the branch as it is now */
const stillUsed = (repo: string, name: string, at: string | undefined): boolean => {
  try {
    execFileSync("git", ["grep", "-q", "-w", "-e", name, ...(at === undefined ? [] : [at])], {
      cwd: repo,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * whether what a scope's renames found of the branch at one commit is still
 * so at another - the same diff, on a branch that has moved under it (a PR
 * below amended, and this one rebased onto it). Only the files that differ
 * between the two can have changed the answer: a name that was gone is
 * looked for in them alone, and one still used is asked about again, which
 * a name that is there answers at its first match
 */
export const renameChecksHold = (repo: string, checks: RenameChecks, was: string, now: string): boolean => {
  if (was === now || (checks.used.length === 0 && checks.unused.length === 0)) {
    return true;
  }
  let differ: string[];
  try {
    differ = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", was, now], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 64 * 1_024 * 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter((path) => path !== "");
  } catch {
    return false;
  }
  if (differ.length === 0) {
    return true;
  }
  const stillUsed = stillUsedOf(repo, checks.used, now);
  if (checks.used.some((name) => !stillUsed.has(name))) {
    return false;
  }
  for (let start = 0; start < differ.length && checks.unused.length > 0; start += 500) {
    const paths = differ.slice(start, start + 500);
    let out = "";
    try {
      out = execFileSync(
        "git",
        ["grep", "-l", "-w", "-F", ...checks.unused.flatMap((name) => ["-e", name]), now, "--", ...paths.map((path) => `:(literal)${path}`)],
        { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1_024 * 1_024, stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch (error) {
      const failure = error as { status?: number; stdout?: string };
      // exit 1 is no match anywhere; anything else, and nothing can be said
      if (failure.status !== 1) {
        return false;
      }
      out = failure.stdout ?? "";
    }
    if (out.trim() !== "") {
      return false;
    }
  }
  return true;
};

/** which of these identifiers still appear anywhere in the branch: the same
    git grep for each as stillUsed, but run side by side under one xargs -
    one name absent from the branch is a whole scan of it, and a stack's
    worth of them one after another is most of a build */
const stillUsedOf = (repo: string, names: string[], at: string | undefined): Set<string> => {
  if (names.length === 0) {
    return new Set();
  }
  const script = `if git grep -q -w -e "$1" ${at === undefined ? "" : '"$GR_AT"'}; then printf '%s\\n' "$1"; fi`;
  try {
    const out = execFileSync(
      "xargs",
      ["-0", "-n", "1", "-P", String(Math.max(2, availableParallelism())), "sh", "-c", script, "stillUsed"],
      {
        cwd: repo,
        input: `${names.join("\0")}\0`,
        encoding: "utf8",
        env: { ...process.env, ...(at === undefined ? {} : { GR_AT: at }) },
        maxBuffer: 64 * 1_024 * 1_024,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    return new Set(out.split("\n").filter((name) => name !== ""));
  } catch {
    return new Set(names.filter((name) => stillUsed(repo, name, at)));
  }
};

/**
 * each mechanical file of a scope's diff, by the path the review lists it
 * under, with what made it so. `at` is the ref the branch is read at - its
 * head - or undefined for the working tree
 */
/** the names a scope's renames were checked for, and what the branch said:
    still used somewhere, or gone */
export type RenameChecks = { used: string[]; unused: string[] };

export const findMechanical = (
  repo: string,
  { removed, added }: DiffLines,
  moves: Move[],
  at: string | undefined,
  /** filled in with what was asked of the branch, for a later build to
      check still holds (renameChecksHold) rather than ask it all again */
  checks?: RenameChecks,
): Mechanical => {
  // lines a verbatim move accounts for, edits aside
  const movedLines = new Set<string>();
  for (const move of moves) {
    const editedFrom = new Set(move.residual.flatMap((edit) => edit.removed.map((line) => line.line)));
    const editedTo = new Set(move.residual.flatMap((edit) => edit.added.map((line) => line.line)));
    for (let line = move.from.start; line <= move.from.end; line++) {
      if (!editedFrom.has(line)) movedLines.add(`-${move.from.path}:${line}`);
    }
    for (let line = move.to.start; line <= move.to.end; line++) {
      if (!editedTo.has(line)) movedLines.add(`+${move.to.path}:${line}`);
    }
  }
  const removedImports = importLines(removed);
  const addedImports = importLines(added);

  // the hunks, each its removed and added lines, under the file's row
  // keyed by file as well: a whole untracked file is in no hunk of the diff
  const hunks = new Map<string, { row: string; removed: DiffLine[]; added: DiffLine[] }>();
  for (const [lines, side] of [
    [removed, "removed"],
    [added, "added"],
  ] as const) {
    for (const line of lines) {
      const key = `${line.row}\u0000${line.hunk}`;
      const hunk = hunks.get(key) ?? { row: line.row, removed: [], added: [] };
      hunk[side].push(line);
      hunks.set(key, hunk);
    }
  }

  // why each hunk is mechanical, or false; renames are checked once at the end
  const renames = new Map<string, string>();
  const verdicts = new Map<string, (string | false)[]>();
  for (const hunk of hunks.values()) {
    const said = (line: DiffLine): boolean => line.key !== "";
    const gone = hunk.removed.filter(said);
    const come = hunk.added.filter(said);
    let verdict: string | false = false;
    if ([...gone, ...come].every((line) => removedImports.has(line) || addedImports.has(line))) {
      verdict = "imports";
    } else if (
      gone.every((line) => movedLines.has(`-${line.path}:${line.line}`)) &&
      come.every((line) => movedLines.has(`+${line.path}:${line.line}`))
    ) {
      verdict = "moved";
    } else {
      // the imports a hunk also changes don't stop the rest being mechanical
      const before = tokensOf(gone.filter((line) => !removedImports.has(line)));
      const after = tokensOf(come.filter((line) => !addedImports.has(line)));
      if (before.join(" ") === after.join(" ")) {
        verdict = "reformatted";
      } else if (before.length === after.length) {
        const swaps = before
          .map((token, index) => [token, after[index] ?? ""] as const)
          .filter(([was, now]) => was !== now);
        if (swaps.every(([was, now]) => identifier.test(was) && identifier.test(now))) {
          for (const [was, now] of swaps) {
            renames.set(was, renames.get(was) === undefined || renames.get(was) === now ? now : "\u0000");
          }
          verdict = `rename ${swaps.map(([was, now]) => `${was}→${now}`).join(" ")}`;
        }
      }
    }
    verdicts.set(hunk.row, [...(verdicts.get(hunk.row) ?? []), verdict]);
  }

  // a rename is one when the old name went everywhere, consistently
  const genuine = new Map<string, boolean>();
  const asked = [...renames].flatMap(([was, now]) => (now === "\u0000" ? [] : [was]));
  const used = stillUsedOf(repo, asked, at);
  if (checks !== undefined) {
    checks.used.push(...asked.filter((name) => used.has(name)));
    checks.unused.push(...asked.filter((name) => !used.has(name)));
  }
  for (const [was, now] of renames) {
    genuine.set(was, now !== "\u0000" && !used.has(was));
  }

  const mechanical: Mechanical = {};
  for (const [row, said] of verdicts) {
    const reasons = new Set<string>();
    let ok = true;
    for (const verdict of said) {
      if (verdict === false) {
        ok = false;
        break;
      }
      if (verdict.startsWith("rename ")) {
        const pairs = verdict.slice("rename ".length).split(" ");
        if (!pairs.every((pair) => genuine.get(pair.split("→")[0] ?? "") === true)) {
          ok = false;
          break;
        }
        for (const pair of pairs) reasons.add(`rename ${pair.replace("→", " → ")}`);
      } else {
        reasons.add(verdict);
      }
    }
    if (ok && reasons.size > 0) {
      mechanical[row] = [...reasons].join("; ");
    }
  }
  return mechanical;
};
