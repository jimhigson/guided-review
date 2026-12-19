#!/usr/bin/env bash
# Resolve a pull request to refs this machine can diff, whichever repo it is in.
#
#   resolvePr.sh 34
#   resolvePr.sh my-branch
#   resolvePr.sh https://github.com/owner/repo/pull/34
#
# Prints json: { number, title, url, base, head, local } where base/head are
# local refs ready for `changedFiles.sh pr <base> <head>` and
# `build.ts --base/--head`.
#
# The head is the PR's branch here, when this checkout has it: the PR as the
# reader has it, pushed or not (`local: true` - the page labels it "unpushed"
# when it is ahead of its remote). Otherwise it is fetched from
# refs/pull/<n>/head, so a PR checked out nowhere here - or from a fork -
# works the same as any other. The base is whichever of the base branch and
# its remote copy the head forks from nearer its head, so the range holds
# only the PR's own commits whichever of them is behind.
set -euo pipefail

target="${1:?usage: resolvePr.sh <number|branch|url>}"

pr=$(gh pr view "$target" --json number,title,url,baseRefName,headRefName,isCrossRepository)
field() { printf '%s' "$pr" | python3 -c "import json,sys; print(json.load(sys.stdin)[\"$1\"])"; }
number=$(field number)
base_ref=$(field baseRefName)
head_ref=$(field headRefName)
cross=$(field isCrossRepository)

git fetch --quiet origin "${base_ref}:refs/remotes/origin/${base_ref}" 2>/dev/null ||
  git fetch --quiet origin "${base_ref}" 2>/dev/null ||
  true

if [[ "$cross" != "True" ]] && git show-ref --verify --quiet "refs/heads/${head_ref}"; then
  head="$head_ref"
  local_head=true
else
  head="refs/review/pr${number}"
  local_head=false
  git fetch --quiet --force origin "refs/pull/${number}/head:${head}"
fi

# of the candidates, the one whose merge base with the head is nearest it
nearest_base() {
  local best="" best_at="" ref at
  for ref in "$@"; do
    git rev-parse --verify --quiet "$ref" >/dev/null || continue
    at=$(git merge-base "$ref" "$head" 2>/dev/null) || continue
    if [[ -z "$best" ]] || { [[ "$at" != "$best_at" ]] && git merge-base --is-ancestor "$best_at" "$at"; }; then
      best="$ref"
      best_at="$at"
    fi
  done
  printf '%s' "${best:-origin/${base_ref}}"
}
base=$(nearest_base "origin/${base_ref}" "${base_ref}")

printf '%s' "$pr" | BASE="$base" HEAD_REF="$head" LOCAL="$local_head" python3 -c '
import json, os, sys
pr = json.load(sys.stdin)
pr["base"] = os.environ["BASE"]
pr["head"] = os.environ["HEAD_REF"]
pr["local"] = os.environ["LOCAL"] == "true"
print(json.dumps(pr, indent=2))
'
