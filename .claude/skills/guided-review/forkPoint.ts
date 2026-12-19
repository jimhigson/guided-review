/* where a PR's own commits start, when the branch it is based on has been
 * rewritten under it.
 *
 * A PR's diff is measured from where it left its base - the merge base, as
 * the forge's three-dot diff is. That is wrong in one case a stack makes
 * common: the PR below was amended, or rebased, and this PR hasn't been
 * rebased onto it yet. The merge base is then wherever the old and new
 * versions of the PR below part, and everything of the PR below from there
 * on - its old commits - would read as this PR's own. git keeps the answer in
 * the base branch's reflog: the newest head it had that this PR still sits
 * on (`merge-base --fork-point`, which `git rebase` uses for the same
 * reason). Only a local branch is asked: it is what a stack's layers are
 * based on, and a remote's copy of the trunk is measured the forge's way.
 */

import { execFileSync } from "node:child_process";

const quietly = (repo: string, args: string[]): { ok: boolean; out: string } => {
  try {
    return {
      ok: true,
      out: execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
    };
  } catch {
    return { ok: false, out: "" };
  }
};

/** the commit a head's own changes are measured from, over `base` */
export const forkBaseOf = (repo: string, base: string, head: string): string => {
  const merged = quietly(repo, ["merge-base", base, head]).out;
  // the base as it is now is in the head's history: nothing was rewritten
  // under it, and the merge base is the base itself
  if (
    quietly(repo, ["merge-base", "--is-ancestor", base, head]).ok ||
    !quietly(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${base}`]).ok
  ) {
    return merged;
  }
  const fork = quietly(repo, ["merge-base", "--fork-point", base, head]);
  return fork.ok && fork.out !== "" ? fork.out : merged;
};
