#!/usr/bin/env bash
# List the files in a review's scope as `STATUS<TAB>PATH`, binaries excluded -
# except raster images (png/jpg/gif/webp/avif), which build.ts can diff
# visually and so stay in the list.
#
#   changedFiles.sh worktree
#   changedFiles.sh commit <sha>
#   changedFiles.sh pr <base-ref> <head-ref>      # eg origin/main origin/my-branch
#   changedFiles.sh conflict [<merge-commit>]     # a paused merge/rebase/cherry-pick/revert,
#                                                 # or a finished merge commit
#
# STATUS is git's own: A (added/untracked) M D R###. Feed the output straight
# into the groups json you author for build.ts.
set -euo pipefail

mode="${1:?usage: changedFiles.sh worktree|commit <sha>|pr <base> <head>|conflict [<merge>]}"

binary_extensions='\.(ico|icns|woff2?|ttf|otf|eot|mp3|opus|ogg|wav|m4a|mp4|webm|mov|pdf|zip|gz|br|bin|wasm)$'

case "$mode" in
  worktree)
    # porcelain: XY<space>path; ?? is untracked, which reads as an addition
    git status --porcelain |
      sed -E 's/^\?\?/A /' |
      # a file can be both staged and modified (eg "MM", "AM"); the reading
      # order only cares which kind of change it is, so keep the first letter
      awk '{ status = substr($0, 1, 2); path = substr($0, 4); gsub(/ /, "", status); print substr(status, 1, 1) "\t" path }'
    ;;
  commit)
    sha="${2:?commit mode needs a sha}"
    git show "$sha" --name-status --format=""
    ;;
  pr)
    base="${2:?pr mode needs a base ref}"
    head="${3:?pr mode needs a head ref}"
    # from the merge base, matching github's own view - or, where the base is
    # a branch here rewritten under the head (the PR below amended, this one
    # not rebased onto it yet), from the base's old head it still sits on,
    # so the old commits below don't count as its own (see forkPoint.ts)
    from=$(git merge-base "$base" "$head")
    if ! git merge-base --is-ancestor "$base" "$head" &&
      git show-ref --verify --quiet "refs/heads/$base"; then
      from=$(git merge-base --fork-point "$base" "$head" 2>/dev/null || printf '%s' "$from")
    fi
    git diff --name-status "$from" "$head"
    ;;
  conflict)
    # the files git couldn't merge, then any the resolver changed beyond
    # git's own merge - see conflict.ts
    node "$(dirname "$0")/conflictFiles.ts" ${2:+--ref "$2"}
    ;;
  *)
    echo "unknown mode: $mode" >&2
    exit 64
    ;;
esac | grep -Ev "$binary_extensions" || true
