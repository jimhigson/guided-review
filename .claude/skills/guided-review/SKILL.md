---
name: guided-review
description: Build an ordered, locally-served HTML reading order for a large commit, PR (by number, branch or github url - the repo need not be checked out here), working tree or conflict resolution, grouped by theme, with each file's diff inline in an editable Monaco editor (2-way, or 3-way current | resolution | incoming for a conflict), per-line review notes, and a pan/zoom compare viewer for changed images. Use when a commit/PR is too large to read file-by-file in git-log order and the user wants a guided path through it; to review changed Playwright screenshot baselines / any image diffs visually (the scripted snapshots-only mode needs no authoring at all); and offer it, unasked, straight after you (or another agent) resolve non-trivial merge, rebase, cherry-pick or revert conflicts - before the operation is continued or committed - so the user can check the resolution against both sides.
---

# Guided review

Produces a single HTML page, **served locally**: a reading order over every
file in a commit/PR/working tree, grouped by theme (not a strict
topological sort — group similar work together even where that means bending
dependency order), with a short note per file, that file's **diff embedded
inline** — an editable Monaco editor for text, a pan/zoom compare viewer for
images — and a checkbox whose state persists — to the review's own file when
served, so you can read it too. The page is the whole review: nothing has to be
opened elsewhere to read the change.

Serve it (step 8) rather than publishing it. A served page can be edited and
saved back to the working tree and can keep its notes in a file; a published
artifact is sealed behind a CSP that blocks it from reaching any endpoint,
including localhost, so it can only ever be read. Publish only when there is
no way to open a local port — a sandbox, or someone else's machine.

Use when a change is large enough (dozens of files) that reading it in
diff/alphabetical order would lose the thread.

**Almost all of this is scripted.** The only part needing judgement is the one
in the middle:

| file | does |
| --- | --- |
| `resolvePr.sh` | a PR number/branch/url → the local refs to diff, fetched (forks included) |
| `remotePr.ts` | a pr url (or `owner/name#n`) → the same, cloning the repo bare and blobless when this machine hasn't got it |
| `resolveStack.ts` | nothing (or `--stack`) for the local `gh stack`, pushed or not, or a PR target, which resolves through the local stack when one holds it → the whole stack, for the page's stack bar |
| `buildStack.ts` | every authored review of a stack (one groups json per PR, from however many agents) → ONE page with an in-place review switcher |
| `changedFiles.sh` | the scope's file list as `STATUS<TAB>PATH`, binaries dropped — except raster images, which get compare viewers |
| `mechanical.ts` | the scope's purely mechanical files (imports only, reformatting, a rename whose old name is gone, code moved verbatim), for offering to pre-tick them |
| `mechanicalChanges.ts` | the judging behind `mechanical.ts`, which `build.ts` also runs to mark those files in the page |
| `moveDetection.ts` | the matching behind `moves.ts`, which `build.ts` also runs to box moved code in the page |
| `moves.ts` | the scope's moved code: blocks of removed lines that reappear elsewhere, verbatim or with the few lines edited on the way, and how much of each file is moved rather than written |
| *(you)* | author a groups json: the grouping, the order, the per-file notes |
| `snapshotGroups.ts` | *or*, for a snapshots-only review, generates that json mechanically — no authoring step at all |
| `build.ts` | collects every diff *and* each file's whole before/after, strips/truncates/escapes, captures every version of each changed image, computes GitHub anchors, inlines the font and the built ui, writes the finished HTML |
| `src/` | the page itself — a preact app in tsx: palette, layout, contents sidebar, diff rendering, the image compare viewer, notes, checkboxes |
| `buildPage.ts` | bundles `src/` to the one script and one stylesheet `build.ts` inlines |
| `serve.ts` | serves the built page — how a review is normally delivered; its editors become editable and save back to the working tree |
| `repoRead.ts` | everything the server reads from git about the checkout and its reviews: which review it is, held edits, pushes, scope, commit stops, what changed since it was ticked |
| `readTree.ts` | what has been read, as a tree: each file's change in each commit is all that is kept, and a file read whole, a commit, a PR and every PR at once are worked out from those (see "What has been read is a tree") |
| `repoWorker.ts`, `repoSnapshots.ts` | `repoRead.ts` run off the server's main thread: a snapshot of the checkout, worked out again only where what it reads from moved, that the server answers the page from (see "How the page loads") |
| `test/e2e.mjs` | end-to-end checks of a served review in headless Chromium, against throwaway repos (`pnpm test:e2e`). Run it before committing any change to the skill |
| `fixtures/commitStack.sh` | a throwaway stack of 2 PRs × 5 commits, for trying a per-commit review |
| `prComments.ts` | a served page → its PRs' comments and checks from GitHub, written beside each review for the page to show |
| `installed.ts` | whether the skill's own dependencies are installed - the build, the server and `awaitNotes.ts` stop, saying what to run, where they aren't |
| `actionOutputs.ts` | what each PR's CI said - the GitHub Actions outputs the reviewed repo's `.guidedReview/config.json` asks for. `serve.ts` reads them itself; run it directly to try a config (`--branch <b>`) |
| `awaitNotes.ts` | tells you each reviewer note as it's written - streaming, or `--once` per note, however your host can best be woken (see "Keeping the notes channel open") - so you act on it while they are still reading |
| `ackNote.ts` | confirms you've seen a note, before you have an answer for it - turns "sent, waiting for an agent" into "the agent is on it" honestly |
| `reply.ts` | answers a note in its own thread — what you did, or the one question you need answered |
| `findComment.ts` | a link to a comment (or its id), as the reviewer pastes one → where it is, the whole thread, and how to answer it (`commentLookup.ts` does the finding) |
| `agents.ts` | several agents on one review (`--as <name>` on the three above): who is listening, and which agent each thread is for - see "Several agents on one review" |
| `stackEdit.ts` | held edits, committing or amending them, and restacking the PRs above - git plumbing only, no checkout |
| `editPlace.ts` | where an edit for a note landed (disk, or which PR's review edits), for `reply.ts --edited`'s links |
| `restack.ts` | for an agent asked to resolve a conflict the page hit: `status`, `resolve` (sets it up in a scratch worktree), `resolved` (records the fix) |

Read the scripts' own `--help`/header comments rather than re-deriving what
they do. Don't hand-assemble HTML or paste diff text; if the page needs a
change, change `src/` so the next review gets it too.

Everything runs on node, against **this directory's own** `package.json` — not
the reviewed repo's, which may have no node in it at all. The install also
brings `monaco-editor`, which `serve.ts` serves to the page and will not start
without. A fresh install needs it, and so does **every update through the
skills CLI**, which replaces the skill's directory, `node_modules` and all -
new dependencies or not. A build or server started without them stops,
naming what is missing (`installed.ts`):

```bash
cd .claude/skills/guided-review && pnpm install --ignore-workspace
```

`--ignore-workspace` and the local `pnpm-workspace.yaml` both stop pnpm from
walking up and treating the skill as a package of whatever repo it is sitting
in. `node_modules/` is build state and is gitignored.

## 1. Pick the scope: commit, PR, or working tree

Nothing here is specific to one repo — run it in whichever repo is the working
directory. "Guided review of PR 34", "guided review #23", a PR url, a SHA, "my
branch" and "what I've got uncommitted" are all normal ways to be asked.

Four supported entry points — decide which the user means before doing
anything else, since it changes every git command downstream:

- **A single commit.** You have a SHA (or the user said "commit
  \<sha\>"). The diff is exactly `git show <sha>`.
- **A PR on GitHub, with or without the repo here.** A url - or "help me
  review <url>" - is enough. `remotePr.ts` resolves it: in a checkout of that
  repo it fetches the PR's refs into it, as `resolvePr.sh` does; anywhere else
  (another repo, a home directory, `/tmp`) it clones the repo **bare and
  blobless** into a cache and reads from that - no working tree, nothing
  checked out, and only the file versions the review opens are ever fetched. A
  repo that is hundreds of megabytes checked out costs a few hundred kilobytes
  this way, and the second review of it is a fetch rather than a clone.

  ```bash
  node .claude/skills/guided-review/remotePr.ts https://github.com/owner/name/pull/34
  ```

  It prints `{number, title, url, base, head, repo}`. Pass that `repo` to
  every later command as `--repo`, including `serve.ts`. Served from a cache
  clone the review is read-only - there is no checkout to save edits into -
  but notes, ticks, the diffs and the PR's own comments all work. Use this
  whenever the user names a PR you have no checkout for; do not ask them to
  clone it first.

- **A whole PR.** You have a PR number, a branch name, or the user just
  said "review this PR"/"review my branch". A PR is usually several
  commits — the diff is everything since it diverged from its base, which
  is what GitHub's "Files changed" tab shows and what a reviewer actually
  needs, not any one commit on it (even if the PR happens to currently be
  a single commit, treat it as this mode so the workflow doesn't silently
  drop commits if more land before you finish).
- **Uncommitted work.** The branch has no commits of its own yet (common
  when reviewing your own in-progress work): `git log origin/main..HEAD` is
  empty and everything lives in `git status`. The diff is
  `git diff <base>` for tracked files plus the whole content of each
  untracked file. There is no GitHub page to link to — see step 3.
- **A conflict resolution.** A merge, rebase, cherry-pick or revert is paused
  with its conflicts resolved (staged or not), or the user names a finished
  merge commit. Build with `--mode conflict` (plus `--ref <merge>` for a
  finished one). See "Conflict reviews" below. It works out current, incoming
  and ancestor for you, from `MERGE_HEAD`/`REBASE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD`
  or the merge's parents.

**A branch with uncommitted work on top** is still a whole PR: build it
with `--mode pr --base <base> --head <branch name>` and serve it from the
checkout. The served page's right side *is* the working directory: every
uncommitted edit shows as it's made, files that exist only on disk arrive
in the page's live chapter, and the review follows every commit and
rebase.

> **NEVER make a commit to review.** No `git commit-tree`, `git stash
> create`, WIP commit, or "working tree snapshot" to fold uncommitted work
> into a range, and never pass such a commit (or any SHA no branch points
> at) as `--head`. A review built on a copy of the working directory is
> frozen at the moment the copy was taken. It is not the reader's code, so
> the server can't connect it to the checkout: the editors are read-only,
> the reader's edits never appear, and it never follows the branch. To the reader it
> looks like the review has broken. Always pass the **branch name** as
> `--head` (`HEAD` is fine too: the build records the branch it names).
> `build.ts` refuses a head that is on no branch.

Identify which, and resolve it to concrete refs:

```bash
# whole-PR mode - takes a number, a branch, or a pr url; fetches what it needs
.claude/skills/guided-review/resolvePr.sh 34

git log -1 <sha> --format="%H%n%s%n%b"                 # single-commit mode
git status -sb && git log --oneline origin/main..HEAD  # to detect working-tree mode
```

`resolvePr.sh` prints `{number, title, url, base, head, local}`. The head is
the PR's branch in this checkout when there is one (`local: true`): the PR as
it is here, pushed or not. Otherwise it comes from `refs/pull/<n>/head`, so a
PR from a fork resolves exactly like one from a branch on the origin. Pass its `base`/`head` to everything downstream, and its
`number` to `build.ts --pr` so the per-file links land on the right page.

For whole-PR mode, every following step's "the diff" means the three-dot
range `<base>...<head>` (merge-base diff — matches what GitHub shows), never
a single commit's SHA even if you found one via `git log`.

Starting from a SHA, it is worth checking whether a PR covers it
(`gh pr list --search "<sha or distinctive title words>" --state all --json number,title,url`):
if one does, review the PR rather than the commit, since that is what a
reviewer is being asked about.

### Conflict reviews

**Offer one after resolving conflicts.** When you (or an agent you ran) have
just resolved merge/rebase/cherry-pick/revert conflicts, and the resolution
was non-trivial, offer a conflict review *before* `--continue` or committing.
Offer, don't impose: one line, eg "the resolution touched 4 files; want a
3-way review before I continue the rebase?". Non-trivial means anything past:
whitespace-only conflicts, a regenerated lockfile, or taking one side
wholesale where that was clearly the intent. The moment matters: while the
operation is paused, git still holds every side, and the review can still
change the resolution. A rebase stops once per conflicting commit, and each
stop is its own review.

What goes in it comes from git, not from you:

```bash
.claude/skills/guided-review/changedFiles.sh conflict          # paused operation
.claude/skills/guided-review/changedFiles.sh conflict <merge>  # finished merge commit
```

It re-runs git's merge with `git merge-tree` (git 2.40+) and lists every file
the resolution differs from git's own attempt at: first the files git could
not merge (**conflicted**), then any the resolver changed although git merged
them cleanly (**edited past merge**, eg a call site fixed up after a rename,
or a new file the resolver created, staged or not).
Files git merged cleanly and nobody touched are left out. They were never a
resolver's decision. Which kind each file is goes to stderr and onto the page
as a chip on the row. Staging the resolution doesn't lose any of this.

The page then offers a **3-way** view beside inline and side-by-side, and
opens in it: current | resolution | incoming, lined up. The resolution pane is
the editable one, and notes live there. The ancestor never gets a pane of its
own, but it drives the colours, which carry the review:

- resolution lines **from current** (teal) or **from incoming** (blue);
- the **resolver's own** lines, in neither side (amber) - read every one;
- side lines left out of the resolution: **dropped** (red) where they were
  that side's own change - lost work unless it was meant - or faint where
  they were ancestor lines the other side removed anyway.

A file moved on one side is followed: each side's pane shows that side's copy
from wherever it lived there, found with git's rename detection. The pane's
heading names the old path, and the row reads as renamed rather than added.
The ancestor's copy comes from whichever side kept the old path, since after
the edits git may no longer see the ancestor's copy as a rename of the
resolution's.

The 2-way views diff current → resolution. In the notes, say which side each
decision favoured and why, and flag anything the resolver invented.

To try the whole flow without a real conflict to hand,
`fixtures/conflictRepo.sh <new dir> [merge|rebase]` builds a throwaway repo
paused mid-merge (or mid-rebase) with a resolution already written. Its header
comment lists what the resolution does to each file, so you know what the page
should show.

### Stacks, on the forge or only local

Also check whether the change sits in a **stack**: a chain of branches, each
based on the one below it. A stack does **not** have to be on a forge to be
reviewed, and **the local stack comes first**: a review is of the branches as
they are in this checkout, pushed or not, and never of the forge's copy when
there is a local one.

```bash
node .claude/skills/guided-review/resolveStack.ts          > stack.json  # the gh stack this checkout is on
node .claude/skills/guided-review/resolveStack.ts 34       > stack.json  # a PR: its local stack if one holds it
```

- **No argument, or `--stack`**: the `gh stack` this checkout is on.
- **A PR** (a number, branch or url): if the local `gh stack` holds it (by
  branch, or by its PR number), it resolves as that stack, without asking
  the forge. Otherwise it walks the chain of open PRs, each based on the head
  branch of the one below.
- **Either way, each layer is read from its branch here** whenever this
  checkout has that branch, and from `refs/pull/<n>/head` only when it
  doesn't (a PR checked out nowhere here, or from a fork). A PR whose branch
  has commits its remote doesn't is labelled **unpushed** in the stack bar,
  since the forge shows less than the page does. `resolvePr.sh` does the same
  for a single PR: its head is the local branch when there is one
  (`"local": true`), and its base is whichever of the base branch and its
  remote copy the head forks from nearer the head.
- **A served stack page keeps up with those branches.** A commit, amend or
  rebase on any of them is followed: nothing is built again, and only the
  files whose diff the move changed are read again, into open pages as
  they are. An amend low in the stack, and the rebase of everything above
  it, reads that PR and "all" again and leaves the rest untouched. The
  moved PR's pill pulses meanwhile, and nothing else says so. Never push, and never rebuild by hand, just
  to show the reviewer a change. A PR left on an old head of the PR below is
  labelled **not rebased** until "Rebase N upstack" (or `gh stack rebase`)
  moves it.
- **The gh stack** reads `gh stack view --json` for the branches of this
  checkout's stack, **pushed or not**. Use it whenever the repo uses
  `gh stack`, and always for a stack whose layers have no PRs yet - reviewing
  a stack *before* submitting it is much of the point of building it in
  layers, and waiting for PRs would mean reviewing it after the fact. A
  half-submitted stack resolves in one piece: layers that do have PRs keep
  their numbers and links.

It prints `{current, entries}` in stack order (trunk end first) and says on
stderr whether a stack was found. Each entry carries a **`key`** - its PR
number, or its branch as a slug where it has no PR - and that key names its
files in the stack directory, identifies it in the page's url, and labels it
in the stack bar. Read keys out of `stack.json` rather than guessing them.
One entry → forget it, nothing changes. Two or more → the page can carry the
stack, in either of two shapes:

- **Reviewing just your PR**: `build.ts --stack stack.json` as normal. The
  page grows a bar along the top: the whole chain, this PR highlighted. The
  siblings are in the page too, each in path order with no notes, as the
  build found them (this page follows only its own PR). (The diff range needs no
  special handling — a mid-stack PR's base *is* the stack-parent's head, so
  `resolvePr.sh` already diffs exactly what GitHub shows.)
- **The whole stack in one page**: make a **stack directory** and build with
  `buildStack.ts`. The directory is the coordination point between however
  many agents contribute, one file per PR so nobody ever writes over anyone:

  ```
  <stackDir>/stack.json              resolveStack.ts output
  <stackDir>/<key>.groups.json       that layer's authored groups, one author each
  <stackDir>/<key>.instructions.md   optional: a request for another agent to
                                     author the groups json above
  node .claude/skills/guided-review/buildStack.ts --dir <stackDir> --out review.html [--current <key|pr|branch>]
  ```

  Put the directory somewhere every contributing agent can find from any
  worktree of the repo — the convention is
  `$(git rev-parse --path-format=absolute --git-common-dir)/guided-review/stack-<trunk-most pr>`.
  `buildStack.ts` reads each layer from its branch in the checkout (the
  stack as it is here, pushed or not), fetches from `refs/pull/<n>/head` only
  a PR with no branch here, diffs each layer against the one below it, and writes ONE page:
  every layer switchable from the bar. A layer with no groups json - one
  nobody has written a reading order for yet, or one that just joined the
  stack - is in the page anyway: its files in path order, one chapter per
  directory, no notes, and its pill says **!generated notes** (*awaiting review*
  when an instructions file exists). It gets its own reading order as soon
  as someone writes its groups json and rebuilds, and an open page drops
  the label then, whether it is reading that PR or another: each PR's
  entry is taken as the server has it, and nothing it no longer says stays. The page opens (with no
  `?review=` in its url) on the trunk-most PR that has a reading order, so
  a PR in path order is never where a review starts. A local stack needs no
  remote at all: with no `origin` the trunk is the local branch and nothing
  is fetched.
  **Contributing is: write your PR's groups json into the directory and
  re-run the build** — the serving process re-reads the html and creates the
  new review's store without restarting, and an open page takes the new
  review in where the reader is.

  **The stack is followed while it is served.** `resolveStack.ts` records how
  it resolved the stack (`resolvedWith` in `stack.json`), and the server
  resolves it again the same way when it may have changed: a branch comes
  or goes here (`gh stack add`, a first push), or GitHub says a PR the page
  is reading was pushed, merged or closed - and every 5 minutes whatever
  happens, for what nothing says. Never on a short timer: either way it is
  asked of the forge, and a `gh stack` read is a GraphQL query per PR in
  it, against the account's hourly budget. A PR joining it, leaving it or
  moving in it rewrites `stack.json` and builds the page again for it; open
  pages take it in where the reader is (the stack, in the server's state: a
  PR's pill comes or goes) - and the server's output names a PR that
  joined with no review yet - offer to author it, or leave instructions for
  its agent, as above. A `stack.json` from before `resolvedWith` isn't
  followed; resolve it again to start.

**Never send the reader to the forge for a PR the page could show.** A PR
with no review notes is still shown in the page: its files in path order, with
no annotations. That is less than a guided review, but it is the PR as it is
here. The forge may have an older copy of it, or none at all. The only PR the
stack bar links away is one whose commits can't be had in this checkout
(a fetch that failed).

**Admit what you have not read.** The agent starting a stack review has
usually only studied its own PR. Say so, and offer the two ways to fill the
rest in: dispatch reading agents to author a sibling's groups json now, or
write `<pr>.instructions.md` (scope, refs, where to put the json, how to
rebuild) for the agent that owns that PR — its author will write better notes
than a cold reader. Never silently author a shallow review of a PR you
haven't read.

**Every layer at once.** With two or more layers, `buildStack.ts`
also builds an **all** review, offered as a button at the end of the stack
bar. It is the stack read as the single change it will land as: measured from
the trunk to the top layer, so each file's diff is its whole
cumulative change, not one layer's slice of it. Each file appears **once**,
under the first PR that touches it, and its row says which PRs changed it -
the answer to "who did this?" for a file only one of them touched. Where more
than one wrote a note about a file, the row carries all of them, each behind
its own label. The page says **"PR 2/3"** (the second PR of a stack of three,
whether or not every PR has a review) rather than a branch name or the
word "layer" - where a change sits in the stack is what a reader needs, and it
reads the same whether the stack has been pushed or not; the branch or PR
number is the tooltip. It has its own ticks and notes, separate
from the layers' (it is its own review), so reading the stack whole and
reading it layer by layer don't overwrite each other's progress.

For a local stack the bar shows branch names in place of PR numbers, and a
layer with no PR is plain text rather than a link to a page that doesn't
exist. `fixtures/localStack.sh <new dir>` builds a three-layer local stack to
try it on.

**Every PR of a served page is editable; one of them saves to disk.** The
review whose head branch the served `--repo` checkout has on disk (a commit or
working-tree review names no branch, so it is that by definition) saves its
whole-PR rows, and its uncommitted/working stops, to the files on disk, as
always. Every other row of every PR - another branch's, or any commit's -
saves into that PR's **review edits** (see "Editing any PR" under step 9): a
real commit named `review edits` right after the commit being edited, which
the served checkout moves onto - detached - so the edit lands in its files,
committed or amended into the PR from the commit bar when the reader is
happy. Staged changes, and the every-PR review read whole, stay
read-only. Notes, replies and ticks work in every review — each has its own
`notes.json`/`ticks.json` under its own id (the every-PR review's ticks are
its PRs', kept in theirs), so `awaitNotes.ts`/`reply.ts`
point at whichever review's store the note belongs to. Each PR's pill ends
in a **…** menu (a popover, for actions on the PR itself rather than on
reading it) whose **Switch working copy to here** runs `gh stack checkout <branch>` in the served checkout.
While it runs, a spinner sits in that PR's pill; once there, it goes, and
HEAD is in that PR's commit bar. If it couldn't move - git refusing, uncommitted
changes in the way say - a red **!** is left there instead, which says why
on hover, until the next move or the checkout gets there some other way. No
toast says either. The menu's **View on GitHub** opens the PR there - or, for a layer with no
PR, its branch; greyed, saying why, for a branch never pushed. Each commit
of the commit bar has a **…** too, with **View on GitHub** for the commit -
greyed for one this checkout hasn't pushed yet. Both follow from the
repo's own GitHub page, which the build reads off the origin remote
(`ReviewShell.forge`) - nothing is asked of GitHub, and a repo on any other
forge has no such item.
A switch made anywhere else - a terminal, an agent's detached checkout to
make an edit - is noticed too, the moment git writes it: the server
watches `.git` (`gitWatch.ts`: HEAD, the index, refs, packed-refs) and its
state says which branch is checked out (not while git is mid-rebase or
merge, whose detached steps are no switch). The page's own switch saves
whatever is typed first, then goes over its socket (`switch`), and its
checkout comes back the same way. **A switch is taken in where the reader
is, never by loading the page again** (`checkoutSync.ts`): which review
saves to disk changes, a review that stops saving to disk reads its
branch's content again (as its build has it) and saves into the PR's held
edits, one that starts follows the disk, and editors take their new save
target in place (`retarget`). The folds, the scroll, the note being typed,
an edit not saved yet all stay: it saves where its row saves now, merged.

## 2. Get the exact file list and status

```bash
.claude/skills/guided-review/changedFiles.sh worktree
.claude/skills/guided-review/changedFiles.sh commit <sha>
.claude/skills/guided-review/changedFiles.sh pr origin/<base> origin/<head>
.claude/skills/guided-review/changedFiles.sh conflict [<merge commit>]
```

It prints `STATUS<TAB>PATH`, uses the three-dot range for PR mode (diffing
against the merge base, matching GitHub's view — two-dot would drag in
unrelated commits that landed on the base branch since the fork), maps
untracked `??` to `A`, and drops binaries with no reviewable diff (fonts,
audio, archives). Raster images (png/jpg/gif/webp/avif) stay in the list:
`build.ts` gives each one a compare viewer instead of a text diff.

Keep the status column per file — it drives the New/Modified/Deleted/Renamed
badge, and tells `build.ts` which files need diffing against `/dev/null`.

### Find the code that moved rather than changed

Run this on every review with more than a handful of files. It is cheap (well
under a second for a few hundred files) and nothing else in the review spots
extractions:

```bash
node .claude/skills/guided-review/moves.ts commit <sha>
node .claude/skills/guided-review/moves.ts pr <base> <head>
node .claude/skills/guided-review/moves.ts worktree
```

A refactor that splits a file or lifts code into new modules shows in git as
hundreds of deleted lines and hundreds of new ones. A reader who is not told
it is the same code will read it all again. `moves.ts` pairs them up and
prints each moved block as `old path:lines → new path:lines`. It compares
tokens, not lines, so re-indenting, prettier re-wrapping a call, and the
trailing comma prettier adds or removes all leave a move intact.
Each block is either **verbatim** or comes with its **edits**: the few lines
that changed on the way, old above new. The edits are usually the declaration
that changed shape (`bubbles: render(` becoming
`export const bubblesAppearance = render(`) or a call rewritten for its new
home, and they are the only part of a moved block that needs reading. An
edited line can still be partly moved: `this.addFloatingText(pickup, room,
["+2", "LIVES"])` replacing a 4-line `addItemToRoom({ … loadFloatingText(["+2",
"LIVES"]) })` is an edit whose array came along. The page shades that part. It also
gives a per-file summary of how much of each file moved out or in. For a file
that is mostly moved code it lists what else is new, imports aside, or says
"nothing else new but imports". An edit in place (the removed and added
lines in the same hunk of the same file) is never a move. `--json` gives the
same data as structured output.

Use the output in the steps that follow:

- **Reading (step 5):** give each reading agent the `moves.ts` output for its
  chunk, and tell it that moved blocks are already accounted for: it should
  read their edits and whatever else is new, not re-read the bodies.
- **Grouping (step 6):** put each moved block's source and destination in the
  same group, deleted-then-new, so the extraction reads as one thing.
- **Notes (step 7):** say it was moved and where from, then name the edits.
  For example: "`bubblesAppearance` lifted out of `appearanceForItem.ts`'s
  table unchanged apart from becoming a named export". Or: "the body of
  `handleItemTouchingSlidingItem.ts`, now `onTouchedBy`. Only the solidity
  check changed, `!isSolid(x)` → `x[itemBehaviourKey].isNonSolid(x)`". The
  reader can then skim the body and look closely at only the lines you named.
  When many files moved the same way (a table split into one file per
  entry), one group blurb covers them and the per-file notes can be a line
  each.

How it works: the removed code is indexed as one token stream, by every
4-token window with at least 2 names or literals in it, and by any comment or
string of 20+ characters on its own. Each window of the added code is looked
up, and each hit is extended both ways as far as the tokens agree. Longest
matches are taken first, with no token used twice.

A match counts on its own when its code occurred **once** in what was
removed and it has at least 24 characters across at least 3 names or
literals (`--min-chars`, `--min-words`). Since it was unique there, it has
nowhere else to have come from, so a single line is enough. Common code
(`false,`, `return;`) counts only inside a block anchored by such a match,
unless it is long enough (120 characters, `--min-chars-common`) to be no
coincidence. Matches no more than 4 lines apart, in order, between the same
two files, form one block (`--max-gap`). Imports never take part.

"Once in what was removed" is checked against the removed lines only, not
every file at the old revision. Code also left unchanged elsewhere is a copy
rather than a move, and isn't looked for. `build.ts` runs the same detection
itself, so the page boxes moved code and labels where it came from whether
or not you run this. Running it is for your notes.
Code that was moved *and* had its names changed throughout won't match. That
is safe, because it is then reviewed as new code, the same as without this
step.

### Offer to pre-tick the mechanical changes

Run this with `moves.ts`, before reading starts:

```bash
node .claude/skills/guided-review/mechanical.ts pr <base> <head>   # or commit <sha> / worktree
```

It lists the files the change touched **only mechanically**, with why:
- **imports:** every changed line is an import;
- **reformatted:** the same code once whitespace and trailing commas are set aside;
- **rename `old → new`:** the same tokens but for one name swapped for another, where the old name is gone from the branch;
- **moved:** code moved there verbatim.

A file counts only if every change in it is one of these.

**If there are any, ask the reader** (with your question tool) whether to
tick them as read from the start. Quote the count and what they are, e.g.
"54 of 258 files only change import paths (and one also has code moved in
verbatim). Pre-tick them as read?". If they agree, set
`"preTickMechanical": true` in the groups json's `meta`.

The page marks every mechanical file with a "Mechanical" chip, whose tooltip
gives the reason, either way. With pre-ticking on, a review nothing has been
ticked in yet starts with those files ticked. They're still in the reading
order, folded, and if one changes later it is marked changed since ticked,
like any other read file.
Don't spend reading agents on them: give each a one-line note saying what
the mechanical change is.

## 3. Per-file links to the forge

`build.ts` derives these from the `origin` remote, so there is normally
nothing to do: with `--pr <n>` it links each file into that PR's Files-changed
tab, otherwise `commit/<sha>` or `compare/<base>...<head>`, anchored with
`#diff-<sha256hex(path)>` — GitHub's own scheme (the path exactly as git
prints it, no `a/`/`b/` prefix; renames use the new path, deletions the old).
It prints the base url it settled on.

- `--github <url>` overrides the derivation; `--github none` links nothing.
- A repo with no `origin` remote gets no links, rather than a failed build.
- Non-GitHub remotes get no links: every forge anchors diffs differently, and
  the page carries the diffs anyway, so no link beats a wrong one.
- Working-tree mode has nothing to link to at all; there the path is a
  copy-to-clipboard button and the page should say so.

The link is a secondary affordance — a small "GitHub ↗" beside the path, for
leaving a review comment — since the diff itself is in the page.

## 4. Diff capture is `build.ts`'s job

It runs the right command per file for the mode (`git show`, three-dot
`git diff`, or `--no-index /dev/null` for untracked files) to count `+`/`−`
and to warn on any file whose diff came back empty (usually a stale path in
your groups json), and prints the file count, line totals and the finished
size — a couple of MB is normal with images; if it balloons, something
belongs in `--max-side-lines`/`--max-images` territory.

What the page renders from is each file's **whole before and after**
(`git show <rev>:<path>` either side, the working copy for the "after" in
working-tree mode) — Monaco computes and folds the diff itself rather than
being handed a patch. Files longer than `--max-side-lines` (default 2000)
are not embedded, so the page stays small enough to open. A served page's row
offers **Show anyway**, which asks the server to read that row whole into
the review's state (the `show-whole` action): the review's range, or the
commit or stop being read. The server keeps it whole from then on, through a
change on disk or a build that leaves it out again. Unserved, the row says to
serve the review to see it.

**Image files get versions, not sides.** For each raster image in the groups,
`build.ts` captures its bytes at every ref worth comparing — always
**production** (the latest release tag), then per mode: a pr's **base** and
**branch**, a commit's **parent** and **commit**, or a working tree's
**head/stage/working** — dedupes byte-identical versions, and embeds them as
one inert json block per image (so the payload itself never carries image
data). The page's viewer can then compare any pair, not just the pair the
review was built around. `--max-images` (default 100) caps how many images are
embedded; rows past it still appear, marked as left out. All comparison
happens in the page — there is no image tooling dependency here.

Generated files and lockfiles are worth leaving out of the groups json
entirely, or giving a row and a note without reading their body.

## 5. Read the diff — delegate to parallel background agents

For anything beyond a handful of files, reading the full diff yourself
burns context that's better spent on synthesis. Split the file list into
2-4 coherent chunks (e.g. "the core algorithm/data-structure files" vs
"everything that consumes it" — split along the same lines you'd use to
group the reading order, not arbitrarily) and dispatch one background
`Agent` (general-purpose, `run_in_background: true`) per chunk, in a single
message so they run concurrently.

**Leave image files out of every agent's chunk.** Reading pixels is expensive
for an agent and worthless to the reviewer, who sees the diff at a glance in
the viewer; the page also computes each image's %-of-pixels-changed line
itself. Give an image a row (grouped where it belongs) and at most a note on
*why* it changed, never a description of what it looks like.

Skip this step when you already have the change in context — eg you wrote
it in this session. Re-deriving what you already know costs more than it
returns.

Each agent prompt must be self-contained (the agent has no memory of this
conversation) and include:
- the repo path; in single-commit mode the commit SHA and its one-line
  message; in whole-PR mode the PR number/title and the exact
  `origin/<base>...origin/<head>` range; in working-tree mode that the
  change is uncommitted and how to diff it; either way, that this is
  read-only analysis — no edits
- enough architectural background (quote relevant CLAUDE.md sections) that
  the agent doesn't have to rediscover the system from scratch
- the exact file list for its chunk, with the read command matching the
  mode from step 1, and an instruction to also `Read` the current full
  content of the 3-5 meatiest files if the diff hunks alone are confusing
- what to report back: (a) a short paragraph on the overall shift in its
  chunk, (b) a 2-4 sentence note per file covering what changed, why, and
  which other files (in-chunk or in the other agent's chunk, named
  explicitly) it depends on, (c) its own recommended reading order for its
  chunk, grouped into named clusters with a sentence on why each cluster is
  positioned where it is - each test file in the cluster of the code it
  tests, right after it, never a cluster of tests of its own
- that chunk's `moves.ts` output, with the instruction to treat moved
  blocks as read except for their edits, and to report a moved file as
  "moved from X, plus Y" rather than describing its body afresh
- an explicit instruction not to compress away the per-file notes — the
  report is consumed by you for synthesis, not shown to the user directly,
  so completeness beats brevity

## 6. Synthesize one macro reading order

Once both/all agents report back, merge their per-chunk orders into a
single sequence. Don't just concatenate chunks — decide where each chunk's
material actually belongs relative to the others (e.g. shared low-level
primitives first, then the core mechanism, then the integration point that
wires it into the rest of the system, then the periphery). Group by theme
over strict dependency order where a strict topo-sort would fragment
clearly-related work across the document.

**Tests go alongside what they test, never in a chapter of their own.** A
test reads as evidence for the code beside it - what it is meant to do, and
the case that broke - and a "Tests" chapter at the end strands it from
that, so by the time the reader gets there the code it checks is chapters
behind them. Put each test file in the chapter of the code it covers, right
after that code. A test that covers several chapters goes with the one it
checks most directly; test helpers and fixtures go with the tests that use
them.

Within a group, order files start-to-finish the way a reader should
actually open them: deleted-then-new pairs read together for contrast,
foundational types before the code that consumes them, each test straight
after the code it tests, trivial import-path-only renames batched and
skimmed rather than given equal weight to substantive logic changes.

## 7. Author the groups json and build

Write one json file — the whole of your output:

```json
{
  "meta": {
    "title": "the one-line thesis of the change",
    "headerTitle": "short name for the sticky header",
    "eyebrow": "reading order",
    "lede": "a paragraph on what the change is and why this order; html allowed",
    "facts": ["branch <code>x</code> vs <code>origin/main</code>", "…"],
    "footer": "html; eg where the ticks live, what was left out"
  },
  "groups": [
    {
      "title": "group name",
      "blurb": "one sentence on why this group sits here",
      "items": [{ "path": "src/…", "status": "M", "note": "2-4 sentences" }]
      // blurb and note both take html too - <code> especially
    }
  ]
}
```

### A file new to the PR goes in its chapter

Whenever a file is added to a PR after the reading order was written, place
it in the groups json at once. That covers a new file committed or left in
the working tree, a file newly changed, a rename, and the server printing
`new in scope: <path> - not in the reading order`.

- **Put it in the chapter it belongs to**, at the point in that chapter
  where it reads best, with a note like every other item.
- **If no chapter fits, create one** with a title and a blurb, at the point
  in the reading order where it belongs. Don't just add it at the end.
- **Never leave it in "CATCH ALL".** That
  chapter is only a holding place until you place the file.
- **A file left out on purpose** (a lockfile, generated code) goes in
  `leftOut`, not in a chapter.

Saving the groups json is enough: the server follows it, and open pages
move the row to where you put it, with no build needed.

### Author a PR commit by commit

A PR is a chain of commits the way a stack is a chain of PRs, and the commits
are how the change was written: each one a step, with its own reason. Where a
PR has more than one commit worth reading apart, author it per commit instead
of as one lump - replace `groups` with `commits`:

```json
{
  "meta": { "title": "…" },
  "commits": [
    { "ref": "<sha>", "groups": [ { "title": "…", "items": [ { "path": "…", "status": "M", "note": "…" } ] } ] },
    { "ref": "<sha>", "groups": [ … ] }
  ]
}
```

- `ref` is anything git resolves; the build reads its short sha and subject.
- **Each commit's chapters read that commit alone**: a file's diff there is
  `git show <sha> -- <path>`, not the PR's whole range. The same file changed
  in three commits is read three times, each time as that commit changed it -
  which is the point. Write its note for *that* commit: what this step did and
  why, not a summary of the file.
- `groups` and `commits` are alternatives. The build refuses both.
- **`"ref": "uncommitted"`** is the one ref that isn't a commit: what the
  working tree has that is not committed at all, read against `HEAD` (and
  against nothing for a file git has never seen). Put it last - it is where
  the branch has got to since its last commit. Its rows are the files on disk,
  so unlike a commit's they stay **editable** and keep in step with disk;
  everything else in the bar is history.

The page then grows a **commit bar** under the stack bar: every commit of the
PR, plus **all**, which is where it starts - the PR as a whole is still the
thing being reviewed. Reading them all, each commit's chapters sit under a
heading naming it; with the every-PR review on too, the PRs are the top
heading and the commits sit under them.

**A tick is against a file of a commit**, not just a file. Reading every
commit at once, ticking a file marks it in every commit it appears in (and in
the every-PR review, across the PRs too), so the reading order still empties
as you go; reading one commit, the tick is that commit's alone. A PR read
whole keeps its reading the same way, by its commits' files: see "What has
been read is a tree". A commit's
rows don't save to disk - nothing on disk is that file as that commit had it -
but they are editable: an edit is held against that commit, to be committed
or amended into it from the commit bar (see "Editing any PR"), and what was
read in a commit is still read in what that is remade as. Notes stay keyed by file and line,
and are shared by every commit that touches the file.

`fixtures/commitStack.sh <new dir>` builds a two-PR stack of five commits to
try it on.

Each changed file goes in exactly one group — even one that bears on two
themes sits in the one where it's best read, and the other group's blurb or
notes can point to it. `build.ts` refuses a groups json that lists a path
twice, naming the groups it appears in.

The file and line counts are computed — don't put them in `facts`. Then:

```bash
node .claude/skills/guided-review/build.ts \
  --groups <scratchpad>/review.json \
  --out <scratchpad>/review.html \
  --mode worktree
  # a commit:  --mode commit --ref <sha>
  # a pr:      --mode pr --base <base> --head <head> --pr <n>   (refs from resolvePr.sh)
  # a conflict resolution:  --mode conflict   (--ref <merge> for a finished merge)
```

### Snapshots-only reviews are fully scripted

When the ask is "review the changed screenshot baselines" rather than a whole
change, skip authoring entirely — `snapshotGroups.ts` writes the groups json
itself (groups = snapshot directories, alphabetical, no notes: the page
computes each image's %-changed line):

```bash
node .claude/skills/guided-review/snapshotGroups.ts --mode worktree --out <scratchpad>/groups.json
# or --mode pr --base <base> --head <head>, --mode commit --ref <sha>
# --glob 'e2e/*-snapshots' bounds what counts as a baseline (that is its default)
node .claude/skills/guided-review/build.ts --groups <scratchpad>/groups.json \
  --out <scratchpad>/snapshots.html --mode <same mode and refs>
```

Then serve as normal. This is the drop-in for "regenerated the baselines — are
the diffs right?", including reading on a phone.

Then serve it (step 8) and hand over that URL. Rebuild and refresh to iterate;
`build.ts` overwrites in place, so the server keeps serving the newest build
without restarting.

### Writing the notes

The per-file notes and group blurbs are for **one reader, reading this change
now** — unlike a code comment, which has to make sense to someone who has
never seen the previous version and will read it years from now. So the
opposite rule applies here: a review note *may* be a historian. "This used to
load the room a second time", "was a bare pair of refs", "the fix that follows
in group 4" are all exactly right in a review and would all be wrong in the
source. Say what changed and why, not just what the code now does — the code
is on screen next to the note, and repeating it wastes the reader's attention.

Image rows mostly need **no authored note at all**: the page adds a mechanical
`WxH — N% of pixels differ` line under each one, and the viewer shows the
change better than words can. Write a note only when the *reason* for the
change isn't obvious from the surrounding groups.

## 8. Deliver it — serve when reachable, send a file when not

**First decide which mode you are in, using your own judgement about where
you are running** — there is no environment variable for this, so reason it
out from what you know about the session:

- **The reviewer can reach a `127.0.0.1` port you open** — an ordinary local
  terminal session, an SSH session onto their own machine, anything where
  "open a browser to localhost:&lt;port&gt;" is something they can actually
  do. **Serve**, exactly as this section describes: it is the richest form —
  editable diffs that save back to the working tree, and a live notes channel
  you act on as they are written.
- **They can't** — a cloud sandbox, a CI job, a remote box with no port
  forwarded to the reviewer's browser (a served URL there is dead on
  arrival). Do **not** serve. Switch to **non-reachable mode** below: the
  built `review.html` is already a single file that reads
  `window.__reviewServer` and behaves accordingly, so hand it over as-is.

If genuinely unsure which one you are, ask the reviewer rather than guessing:
serving somewhere unreachable hands them a dead link, and sending a file when
you could have served loses the editable diffs and live notes for nothing.

Everything from here to "Publishing" is the **reachable** path. Skip it in
non-reachable mode and jump to "### Non-reachable mode".

```bash
# reachable mode only:
node .claude/skills/guided-review/serve.ts --html <scratchpad>/review.html --repo . --open
```

`--repo` must be a checkout **of the reviewed head** — in pr mode, the branch's
own worktree, not wherever you happen to be running from. It is where saves
and notes-driven edits land, and the live-file poll compares open editors
against its disk. In a stack page, whichever carried review's head branch the
checkout has is the editable one; the server works this out itself and the
others degrade safely to read-only-with-notes.

**The review follows the branch, not a pair of commits.**
- **Editing:** `build.ts` records the head as a branch name even when given
  `HEAD` or a SHA, and the server matches the checkout by that name. Editing
  therefore survives new commits, rebases and amends. A head that is still a
  bare SHA, because no single branch points at it, matches a checkout that
  contains it.
- **Followed when the branch moves, never rebuilt:** a commit, a rebase,
  an amend, or merging the base in moves the head or the fork point. The
  server notices within a second, waiting while a rebase or merge is still
  under way (`#followMoves` in `liveReviews.ts`). It matches the commits
  that were remade to what they became, so ticks and the groups json
  follow them, and reads the review at the new fork point and head from
  then on. Then it compares the range's files before and after, blob by
  blob (`git diff --raw`), and reads again only the files whose diff
  changed. Each goes to open pages as its row: an open diff takes the new
  text in place. A PR rebased onto a moved base, its own diff as it was,
  reads nothing again. Notes, ticks, open diffs, scroll position and
  unsaved edits stay, and nothing is said: a PR's pill pulses while it is
  read again, and that is all. The html on disk stays as it was built, and
  a page opened later is sent the review as it is now. A per-commit review
  follows only its commits being remade, since its rows are history.
- **The reading order is followed too.** The server watches the groups
  json the review was built from (`groupsFile` in the payload, an absolute
  path). Writing it again, or running the build again with a new one at the
  same commit, changes the chapters in every open page within a second or
  so, with no reload: a regrouped, retitled or re-noted chapter is redrawn,
  the others are left as they are, and a file moved to another chapter keeps
  its tick. A stack layer's is `<dir>/<key>.groups.json`, followed even
  before it is written. A file the reading order names that the review has
  no row for yet waits for the next build.
- **The file list:** the server compares the scope as it is now with the
  reading order. A file that came into scope since the build (new,
  newly changed, or renamed) gets a row in a last chapter, "CATCH ALL",
  with no chapter number, and a live diff. The server prints `new in
  scope: <path> - not in the reading order` for each one. When you see that,
  place the file in its chapter, or a new one if none fits (see "A file new
  to the PR goes in its chapter" in section 7): open pages move its row
  there from the last chapter, no build needed. Files that were
  in scope at build time but left out of the reading order (lockfiles,
  generated code) are recorded as `leftOut` and never offered. A listed file
  the change no longer covers (reverted, deleted after being added, renamed
  away) drops out of view, and comes back to its place if the change returns.
  The server prints that too. Every listed file reads with the status it has
  now, so a modification since deleted shows D. Rows are keyed by path, not
  position, so rows leaving and rejoining never move open diffs or folds.
- **The commit bar follows the branch too.** Every served review of a
  branch against a base - a PR alone, with its stack, or a stack's every
  layer, rebuilt as it moves or not - has a commit bar whenever there is
  anything in it, even one commit: "all" (the review as written, where it
  starts), each commit of the branch since its base, then
  **staged** (`HEAD` → index) and **working** (index → disk), each shown
  only while it has something in it. They are the review's `stops` in the
  server's state, set whenever git or the files change, so a `git add`, an
  edit or a commit shows at once (`stopSync.ts`). A stop rewritten under the
  reader - amended, rebased, its review edits committed - goes on being
  read as what it became, the same rows and editors (`rewrites.ts`).
  A stop reads as the reading order filtered to the files it changes, plus
  a "Not in the reading order" chapter for the rest. Its sides are fetched
  read by the server into the review's state the first time it is read
  (the `read-stop` action), and kept as they are from then on. Working rows are editable and save to disk.
  Staged rows are read-only and say where to edit instead. A commit's rows
  hold their edits against it (see "Editing any PR"). A reload on a stop
  comes back to it. A review authored commit by commit keeps its own bar
  instead.
- **What has been read is what was read.** A tick keeps a *reading*: the
  change one file made where it was read, as it was then. That is its id
  (`sha` in `ticks.json`, below) and its place: its key, the review, and
  the commit's subject. Nothing kept is moved, rewritten or remapped when
  commits are. Everything the page shows a tick box for is judged afresh,
  in every snapshot, against the readings of its file in every review of
  the page (`judge` in `readByContent.ts`):
  - **read**: a reading of the same id, or every one of its hunks read
    across readings, one or a run of them (`readRuns` in `readTree.ts`)
  - **half**: some of its hunks read, the diff marking the rest; or read in
    the same place (the same key, or the same commit subject and path) and
    changed since
  - **unread**: neither. A new file is judged by its lines against readings
    of a new file; an image by its place

  So a rebase, an amend, a squash, a reword, a commit remade with its dates
  kept, a fixup folded in, read edits committed, a server restarted after a
  rewrite it never saw: all read as they were from the first paint, never
  unread meanwhile. A file edited a little after it was ticked is mostly
  read. Unticking takes out the readings that make it read (`unreadBy`), so
  it stays unticked. A review of a branch judges the branch's commits as
  they are now as well as its own rows, so a commit remade under the page
  is judged before the review follows it (`unitsFor` in `repoWorker.ts`).
- **What has been read is a tree.** What is judged is a *leaf*: one file's
  change in one stop - a commit (`<sha>:<path>`), what is staged
  (`staged:<path>`), what is only on the disk (`working:<path>`), review
  edits (`held:...`). Everything above a leaf is worked out from the leaves
  under it, never kept (`readTree.ts`, in every snapshot):
  - a file read whole - its row in "all" - is read when each of its
    changes is, unread when none is ticked, else **half**: read in part, or
    read and changed since. A file renamed in one commit is the same file
    in the commits before it, under its old name
  - a commit is read when its files are, a PR when its rows are
  - every PR at once keeps nothing of its own: a file there is read when
    each PR has read its part of it
  Ticking anything ticks every leaf under it, in the store of the PR whose
  commit it is; unticking a leaf leaves the file it is of half. A half
  file's diff marks what of it hasn't been read: the server keeps, as the
  half row's mark, the file as the leaves read from the start leave it
  (`sinceOfRow`). Only a review of a branch against a base, read whole,
  keeps its reading this way - one with no base, or read commit by commit,
  has its rows for leaves already.
- **Read, then changed:** a tick is of a *change*, not of a file. Its id
  (`sha` in `ticks.json`) is a hash of the diff's hunks: the lines each hunk
  takes out and puts in, in order. It leaves out where they sit and the
  unchanged lines around them (`changeSignature` in `sinceTicked.ts`). So a
  rebase onto an upstream edit in lines the PR never touched keeps the tick,
  even an import rewritten two lines from the PR's own edit. So does a file
  rewritten byte for byte, or a commit remade with a new hash. Only a change
  to what the diff does marks a file. A ticked
  file whose change does change (an edit on disk, a conflict redone in a
  rebase) **stays ticked**. It unfolds, its chapter too, with a "Changed
  since ticked" chip whose **Mark read** takes the change as read. Its diff
  marks each hunk: one the ticked diff had too is "previously ticked" (grey
  tab and gutter bar), and any other is "changes since ticked" (accent). In
  a new file, which is one hunk, the new lines are marked instead. The server
  keeps what each tick was of, both sides, under `<review>/ticked/`, which is
  how the page knows which hunks were read. Whether a tick is half is the
  server's call, never the page's: it judges every tick against the row as
  it is now, by the same test the page marks hunks with, so a half tick
  always has something marked. The same text paired another way - a moved
  file git no longer sees as moved, now new from nothing - is still read.
  Undoing the change clears the mark, and a change made while no
  page was open is half from the page's first paint. A tick from before ids
  were of the change alone (`<hashOf before>:<sha256 after>`, both sides
  whole, nothing kept) whose diff has moved on is found again in git: the
  versions of its path any ref or reflog has had are matched to its hashes,
  kept under `ticked/`, and the tick takes the id of what it was of
  (`ticksFromHistory` in `repoRead.ts`). So it shows what changed since, like
  any other. One found nowhere - text never committed - stays half with
  nothing to show. Line counts follow every change, whether or not the diff
  is open.
- **Not followed:** moved-code boxes and mechanical marks are worked out by
  the build. A file whose diff a move or an edit changed loses its moved-code
  boxes rather than show stale ones, and images keep the build's. A commit
  review, or a per-commit review, is history: its commit list and rows are
  fixed.
- **What an editor saves into:** the hint under it says - the disk, the PR's
  review edits ("edits go into the PR's review edits commit…"), or why it is read-only
  (staged changes, the every-PR review read whole).

It prints a `http://127.0.0.1:<port>/` — hand that over as the review. Run it
in the background so the session isn't blocked, and say which port it's on.
Serving buys three things a file (or a published page) can't have:

- **Editable diffs.** The modified side of each Monaco editor becomes writable
  and grows Save and Revert. A save is never refused for the file having
  changed since the page had it: it carries the sha256 of what the editor
  was editing and that text itself (`base`), and a file changed since is
  merged with (`git merge-file`), the editor taking the merged text in. Only
  where both changed the same lines does the reader pick (**Keep mine** /
  **Use theirs**), never a silent clobber. An editor has one save out at a
  time, the next going from what that one's answer leaves; and a save whose
  answer was lost (a restart) is known as its own when it's found there
  later, so the reader is never asked to pick between their own two edits.
  Localhost only, token-gated, paths
  confined to the repo; a page open across a server restart takes the new
  token from its socket (`token` in the server's state, `src/tokenRefresh.ts`)
  and sends the write again. Revert restores the content the review was built from *in the
  editor only*, leaving it dirty — nothing reaches disk without a deliberate
  Save, so a mis-click costs nothing.
- **Notes that persist.** `alt-N` (or the editor's context menu) opens a note
  on the current line; served, notes go to `<store>/notes.json` and a markdown
  twin `<store>/notes.md`, so they survive a rebuild. "Copy notes" lifts them
  out for a PR comment. "Close conversation" on a thread is kept with the
  note too (`closedThrough`, the count of messages it had when closed): the
  thread folds to a "reopen" line, counts as resolved, and says "(closed by
  the reviewer)" in `notes.md` - nothing more is wanted on it. A message
  after the close opens it again, being news.
- **Every comment has an id.** Each thread in `notes.json` has an `id`
  (`n-` and ten letters or digits), and so does each message in it (`m-…`).
  Whoever says it first makes it: the page, the server, or `reply.ts`
  (`src/commentIds.ts`). GitHub threads keep GitHub's. **Copy link** on a
  thread copies a link to the page that names it,
  `http://127.0.0.1:<port>/?review=<key>&comment=<id>`. Opened, the page
  goes to the thread once it is in, the way the comments menu does, and
  drops `comment` from the url (`src/commentLink.ts`). A message's id links
  to its thread. A comment that isn't there any more gets a toast saying so
  (scenario BQ). Notes written before ids have none, and no Copy link, until
  they're given ids. That's a one-off script, not something the server
  does.
- **Ticks that are a file, not a browser.** What has been read goes to
  `<store>/ticks.json` — so it survives a rebuild into a different scratchpad
  or onto a different port, two tabs on one review agree, and **you can read
  how far the reading has got** (`cat <store>/ticks.json`) rather than having
  to ask. A PR's holds its commits' files (`<sha>:<path>`, `working:<path>`),
  not files read whole - see "What has been read is a tree". Write it
  yourself, plain keys (`["a.ts"]`), and the page takes them up at once: a
  file read whole is ticked as each of its commits' changes. Unserved, ticks
  fall back to localStorage keyed by review id.

`<store>` is `<the html's directory>/<review id>/`, and holds all four of
`ticks.json`, `notes.json`, `notes.md` and `token`. `serve.ts` prints it at
startup, and `build.ts` prints the id it derived. The id comes from the repo
and *what* is being reviewed (the commit, the pr number, the branch for a
working tree) rather than from where the html was written, so the same review
rebuilt tomorrow resumes; `--id` overrides it when two reviews of one scope
need to stay apart.

### Comments already on the PR

A PR being reviewed here usually has comments on GitHub too - a colleague's,
or an automated reviewer's. Bring them into the page:

```bash
node .claude/skills/guided-review/prComments.ts --html <scratchpad>/review.html --repo . --watch 300
```

Each carried review finds its own PR (its number when it is a stacked PR,
else whatever PR its head branch has) and its comments are written to
`<store>/github.json`, which the server watches and sends the page as it is
written. `--watch` keeps reading, so comments left while the review is open
appear in it; run it in the background beside `serve.ts`. A review with no PR
behind it - a commit, a working tree, a stack layer nobody has pushed - is
skipped, and the page shows none of this.

**GitHub tells the server, where it can.** Every read is a GraphQL query, and
the account's budget (5000 an hour) is shared with everything else signed in
as it, so nothing here polls quickly. Where `gh` has `gh event listen` (gh
2.108 on, a preview on github.com), the server listens to the PR each open
page is reading - its output says `#<n>: GitHub tells this server when the
PR changes`. It reads that PR as the stream attaches, and again only when
GitHub says something happened: a review or a comment, a push, a merge or a
close, a check suite finishing (its CI outputs are read again then too). What
no event says - a thread resolved, a comment edited - is caught by a read
every 10 minutes. While it listens, `github.live` sits beside the PR's
`github.json`, and `prComments.ts` leaves that PR alone; where it can't
(older gh, an account not let in, not github.com, or as many subscriptions
as the account may hold), its output says why and `prComments.ts --watch`
reads the PR as before. A stream is let go of 5 minutes after no page
reads its PR.

In the page:

- **An inline review thread sits on its line**, in the diff, marked *GitHub*
  and carrying each comment with its author and age, and a link to the thread
  on the forge. Every comment - inline, on the PR, a review's verdict - is
  **rendered as GitHub renders it**: tables, task lists, `<details>` folds,
  mermaid charts (see *Markdown in the page* below).
- **A thread with nowhere to sit** - one about a line the change removes, or
  left behind when the branch moved on (the forge calls that *outdated*) -
  goes under the file's row instead, flagged with why.
- **A resolved thread folds to one line**, and opens again on a click. It is
  not hidden: replying to a thread can resolve it on the forge (GitHub does
  this to its own reviewer's threads), and a thread that vanished the instant
  you answered it would look like the reply had gone nowhere. A thread you
  reply to here stays open for the rest of the session.
- **The row's path carries a count** of the file's unresolved threads, in the
  `--pr` colour, beside the count of local notes.
- **The PR's own conversation and each review's verdict** sit in a collapsible
  strip above the reading order.
- **The strip counts the PR's checks** on its head commit, as the forge has
  them: required checks passed (green) and failed (red), then the checks no
  branch rule requires, failed in dimmed red and passed in dimmed green, then
  any still running. A count says which checks it counts when hovered, and
  only counts that aren't nothing show. Opened, the strip lists every check,
  failing first, each a link to its run. "Required" is the base branch's
  protection, asked per PR (`isRequired(pullRequestNumber:)`); a check
  skipped or neutral is in the list but in no count. The checks are read with
  the comments, so `prComments.ts --watch` keeps them current; a
  `github.json` from before this has none, and the strip shows no counts
  until it is read again.

**Replying posts to GitHub**, as whoever `gh` is signed in as - from the box
in a thread, or from the strip for the PR itself. It only ever happens on a
deliberate click in the page, and the thread shows the reply straight away
because the server re-reads the PR as it posts. Nothing is posted by the
watch or by opening the page, and nothing by the agent unless the reviewer
said yes to it (see the next section).

Tell the reviewer the difference between the two kinds of comment in the page:
a **note** is for you, the agent, and stays local; a **GitHub reply** goes to
the PR, where the rest of the team will see it.

### What the PR's CI said, at the top of it

A repo can ask for outputs of its GitHub Actions runs - a size report, a
coverage summary, a benchmark - to sit at the top of each PR's review, in
**`.guidedReview/config.json`** at the top of the repo being reviewed. It
lives in the repo, so **each PR's config is its own branch's**: committed
into a PR, it applies to that PR wherever the served checkout is. For the
PR checked out, the working tree's copy comes first, so an edit to it shows
within a minute; for any other, its branch's committed copy, then the
working tree's. Failing all of those, the default branch's (`origin/HEAD`,
`origin/main`, `main`). An untracked config in the checkout of a PR comes
into that PR's view as a new file - commit it, or list `.guidedReview/` in
`.git/info/exclude`.

```json
{
  "actionOutputs": [
    {
      "title": "true site size",
      "workflow": "true site size",
      "job": "size",
      "from": "log",
      "start": "<!-- true-site-size -->",
      "end": "[true-site-size]"
    }
  ]
}
```

- `workflow` - a workflow's `name:`, or its file (`true-site-size.yml`).
- `job` - one of its jobs, by name; a matrix job's name up to its ` (`
  does. Without one, the first job that has the output.
- `from` - where the output is:
  - `log` (the default): the job's log, from the **last** line starting with
    `start` up to the first after it starting with `end` (or, without one, to
    the end of the step). GitHub's timestamps and an action's colours are
    taken off first. This is the one to use for an action that prints its
    report, as true-site-size does.
  - `check`: the job's check run's output (title, summary, text), for an
    action that reports through the checks api.
  - `artifact`: a `file` in an `artifact` the run uploaded.
- `title` - what the fold is headed; `open: false` starts it folded.

**A job's step summary - what an action writes to `$GITHUB_STEP_SUMMARY`,
shown on the run's Summary page - can't be read.** GitHub keeps it where no
api reaches (only a signed-in browser session does). An action that writes
its report there and nowhere else needs a step that prints it into the log
(`cat "$GITHUB_STEP_SUMMARY"` won't do, it is per step - print the report
itself) or uploads it as an artifact. Say so when someone asks for "the
summary" of a run.

`serve.ts` does the reading, through `gh`, as whoever it is signed in as:
every `--actions-every` seconds (60), for every carried PR with a head
branch, from **the newest finished run** of that workflow on the branch. A
finished job's output never changes, so each is fetched once; a round
otherwise costs one api call per workflow per PR. A repo with no config
costs nothing. To see what a config finds without a page, run
`node actionOutputs.ts --branch <branch> --repo <checkout>`.

In the page, each output is a fold above the PR's conversation strip (the
`ActionOutputs` component), open until the reader folds it. A fold, open or
closed, is remembered across reloads and across the PRs of a stack.
Its head says which run and whether it passed, links to the job on GitHub,
says when the run was of an **earlier commit** than the branch's head here,
and when **a newer run is still going**. A ↻ reads it again now. A
config mistake, or a workflow with no finished run yet, is said in that
output's fold rather than leaving it out. The body is GitHub markdown, as
everywhere in the page (below). A poll that brings the same output again
leaves it alone - its drawn charts, and any `<details>` the reader opened
inside it.

### Markdown in the page

Everything the page shows that someone else wrote is **GitHub-flavoured
markdown, rendered as GitHub renders it**: an agent's messages in a note,
every GitHub comment and verdict, what a workflow printed. That is tables,
task lists (their boxes shown, not the reader's to tick), strikethrough,
autolinks, raw html - `<details>` to fold, `<sub>`, `<br>` - and **mermaid**
charts, which mermaid draws in place (`/mermaid/` is served from this
install, loaded only by a page that has one; unserved, a chart stays its
code). It is **sanitised** (DOMPurify) before it touches the page, since
none of it is the reader's own words: no scripts, no handlers, no forms. A
link is a link only to the web, mail, a place in the page or a relative path
(`javascript:` and the like show as text), and opens in a tab of its own -
except a link to a file of this page, which reads it in place. Images only
from http(s) or `data:image`. The reviewer's own words show exactly as
typed. So an agent can answer a note with a table or a folded detail, and
it reads as it would on the PR.

### Review feedback: offer to put it on the PR

When you review the code - your own findings, or what the reading agents
turned up: a bug, a risk, a question for the author - don't leave the
feedback only in the chat, where it dies with the session. **Offer, in one
line, to put it on the PR as comments**, each where it is about. Wait for a
yes before posting anything: a comment on the PR is seen by the whole team
and notifies people, and the reviewer may want to drop or reword some
first. Say how many comments, on which PRs.

Where each one goes:

- **A finding about a line** is an inline comment on that file and line.
  Use the new side (`"side": "RIGHT"`) for a line the change adds or keeps,
  and the old side (`"LEFT"`) for one it removes. GitHub only takes a
  comment on a line inside the diff's hunks, so put a finding about a line
  outside them in the review body, naming `path:line`.
- **In a stack, on the PR whose own change it is about**: the layer whose
  diff has that line, not the top PR or the one being read when you noticed
  it. A layer reads only its own diff, so a comment on its PR is in front of
  whoever reviews that PR.
- **A finding about one commit's change**, in a PR read commit by commit,
  is anchored on that commit (the review's `commit_id`), so it reads against
  what that commit did. GitHub marks it outdated if a later commit of the PR
  rewrote the line, which is what happened.
- **A finding about the PR as a whole**, or one no line carries, goes in
  the review's body.

Post **one review per PR** (one per commit, for commit-anchored findings),
with `event: "COMMENT"`, so the team gets one notification per PR, not one
per comment. Use `REQUEST_CHANGES` or `APPROVE` only when the reviewer asks:
a verdict is theirs to give.

```bash
gh api repos/{owner}/{repo}/pulls/<number>/reviews --method POST --input - <<'JSON'
{
  "commit_id": "<the PR's head, or the commit the findings are about>",
  "event": "COMMENT",
  "body": "<anything not about a line, or empty>",
  "comments": [
    { "path": "src/parse/block.ts", "line": 42, "side": "RIGHT", "body": "<markdown>" }
  ]
}
JSON
```

Keep each comment to what you would say to the author: the problem, why it
matters, and a fix if there is an obvious one. A PR nobody has pushed has
nowhere on the forge for comments yet. Say which findings are for it, and
offer again once it is pushed. With `prComments.ts --watch` running, the
comments appear in the page as GitHub threads on their lines at its next
read.

### Act on notes as they are written

A note is a request, not an archive entry. Do not wait to be asked, and do not
batch them up to the end of the review — the reviewer is sitting there, and a
note acted on while they are still on that file is worth ten acted on an hour
later.

**Acknowledge it before you've worked out what to do about it:**

```bash
node .claude/skills/guided-review/ackNote.ts --notes <store>/notes.json \
  --path src/ui/useStableValue.ts --line 7
```

The page's "sent, waiting for an agent" turns into "the agent is on it" the
moment this lands - a truthful signal instead of an animation that runs the
same whether anything is listening or not. Skip this only when you are about
to answer outright with `reply.ts` in the same breath: a real reply already
implies it, and acking first would just be a wasted round trip.

When a note arrives, one of two things happens:

- **The ask is clear** ("move this into src/util/preact", "this should be a
  const", "drop this file from the change") — *make the edit now*, **where
  the reviewer's own edit from that row would go**, then say so in the
  thread. A note remembers what the reviewer was reading when they wrote it;
  from the PR the served checkout has checked out, read whole, their edit
  goes to disk, and from anywhere else - another PR, or any commit - into
  that PR's **review edits** commit, for them to commit or amend. Yours goes
  the same way, so it lands where they will look for it and they still
  choose what becomes a commit.

  **Edit with your usual tools, in the served checkout** - no special tool.
  `awaitNotes.ts` prints, under each note, how to put the checkout where the
  edit belongs: usually `git checkout --detach <the commit the note was
  reading>` (for a PR read whole and not checked out, `--detach <branch>`).
  Detached at a PR's commit, the server folds whatever changes in the
  checkout - edits, new files, deletions, renames - into that PR's `review
  edits` commit within a second or two, moving HEAD onto it; checked out at
  a commit that already has review edits after it, the server puts the
  checkout onto them first. Don't commit, amend, or check anything else out
  yourself, and leave the checkout where it is when you're done: committing
  the review edits is the reviewer's call, made from the commit bar. One
  place per PR: with review edits after another of its commits, the
  checkout isn't folded - ask in the thread for those to be committed or
  amended first. Then reply,
  **naming every file you edited** with `--edited` (once per file) - the
  reply ends in a list of them, each a link that reads that file in the
  page, where the edit landed (on disk, or on the review edits' stop):

  ```bash
  node .claude/skills/guided-review/reply.ts --notes <store>/notes.json \
    --path src/ui/useStableValue.ts --line 7 \
    --html <review.html> --repo <checkout> \
    --edited src/util/preact/useStableValue.ts --edited src/ui/Panel.tsx \
    --text "moved to \`src/util/preact\`, import sites updated"
  ```

  `--text` is **GitHub markdown**: `code`, **bold**, lists, links, fenced
  blocks, tables, `<details>` folds, mermaid charts. Use it where it helps -
  name the symbol in backticks, show the two-line snippet in a fence, fold a
  long listing into `<details>` - and keep it short; it reads inside the
  diff. Pass
  multi-line text with `$'...'` or a heredoc.

  The page notices within a couple of seconds: the file's diff reloads from
  disk, its `+N −M` updates, a toast says what happened, and your message
  appears in the reviewer's own note box. Don't ask permission for something
  already asked for, and don't wait for the end of the review to do it.

- **It needs discussion** — ask *in the thread*, with `--asking`, and keep it
  to the one question that unblocks you. The reviewer types their answer into
  the same box and it comes back to you through `awaitNotes.ts`. Only after
  that do you edit. Don't stop the review to ask in the terminal: they are
  reading the page, not the chat.

Reply in whichever medium the note arrived in, and only that one. A note came
in through the page, not the chat — answer it with `reply.ts`, in its thread,
and leave the chat conversation alone. Saying the same thing twice, once in
the thread and again in chat, isn't thorough, it's just confusing.

Say what you did in one line, not a paragraph — the note box is small and they
are mid-review.

Notes reach you three ways:

- **A watch on `notes.json`**: `awaitNotes.ts`, run the way your host
  supports best. See "Keeping the notes channel open" below. This is the one
  that matters, because it's the only way notes reach you mid-review.
- Every note also prints live in the server's own output:
  `note <path>:<line> <text>`.
- "Send notes to agent" in the header prints the lot between
  `=== N review note(s) handed off ===` markers and rewrites
  `<store>/notes.md`. That's the reviewer's "I'm done, over to you" signal.
  Tell them it's there.

If a note is ambiguous, ask about that one note rather than stopping the
review; the page keeps working while you talk.

### A conflict the page hit: offer to resolve it

Committing held edits replays the PR's later commits, and **Rebase upstack**
replays the PRs above. When a replay conflicts, nothing moves and the page puts
it to you as a note, on the first conflicting file, in the review of the PR it
happened in: which commit, onto what, in which files. Offer to resolve it in
your reply, and when the reader agrees (or asked you to just handle such
things):

```bash
node .claude/skills/guided-review/restack.ts resolve  --html <review.html> --repo <dir> --dir <scratch>
# fix the conflict markers in the files it lists, in <scratch> - each side is labelled
node .claude/skills/guided-review/restack.ts resolved --html <review.html> --repo <dir> --dir <scratch>
```

`resolved` records your fix for exactly that commit onto exactly that parent
(a ref, so it lasts) and removes the worktree; it touches no branch. Tell the
reader in the thread, and that pressing the same button again will now go
through. `restack.ts status` says what is held, what is stale and what the last
conflict was.

### Commenting on a PR yourself

A thread doesn't have to start with the reviewer. To point something out in
a PR - a line that needs their eye, a question before you go on, something
you found reading it - run `reply.ts` on a line with no thread yet. It
starts one, with your message first. The page shows it in that file's diff,
and counts it on the PR's pill as the reviewer's turn.

```bash
node .claude/skills/guided-review/reply.ts --notes <store>/notes.json --as <name> \
  --path src/model/campaign.ts --line 42 --asking \
  --text 'this drops a campaign with no `formatVersion` without a word - intended?'
```

- **Which PR's `<store>`:** in a stack every PR has its own, and
  `serve.ts` prints each at startup (`#1251  <dir>/<review id>/notes.md`).
  A comment on #1251 goes in #1251's `notes.json`, and shows when #1251 is
  read.
- **`--line`** is the line as the PR has it now, the diff's right-hand side.
  `--line 0` is the file as a whole, where an image's notes go too. A
  thread is the file's, shared by every commit that touches it.
- **`--as <name>`** makes the thread yours: what the reviewer says on it
  comes to you through `awaitNotes.ts --as <name>`. Without it, the next
  word goes to whichever agent is listening.
- Markdown, and short, as for a reply; `--asking` marks a question.
- **This stays local.** Nothing goes to GitHub. A comment on the forge PR
  itself (`gh pr comment`, or `gh api` for one on a line) is public, so
  post one only when the reviewer asks for it. With `prComments.ts --watch`
  running, it then shows in the page with the PR's other comments.

### A link to a comment

The reviewer may paste a link to one comment into your conversation, copied
with a thread's **Copy link**, like
`http://127.0.0.1:60462/?review=p6&comment=n-k3j9x0a2qz`. Look it up:

```bash
node .claude/skills/guided-review/findComment.ts '<the link>'
```

It prints the file and line, the review, the whole thread (marking the
message, if the link named one), whose turn it is, and the `reply.ts`
command that answers on it. Then read the code at that line and act on it
as on any note. A GitHub thread's link prints that thread, with its url on
GitHub.

- **How it finds it:** it asks the server the link points at
  (`GET /comment?id=`), which knows every review it serves. When that
  server isn't running, it says so: pass `--html <the review's page>`, and
  it searches the stores beside the page (`commentLookup.ts`). A bare id
  works too, with `--html`.
- **`--json`** prints what was found as it is stored, with the store's path.

### Keeping the notes channel open

A note nobody reads is worse than no note: the reviewer thinks they've been
heard. The watch has to bring you back each time a note is written, for the
whole review. How to arrange that depends on what your host can do, and
hosts differ a lot. `awaitNotes.ts` has two modes to cover them:

```bash
# streams each new note as it's written, and never exits on its own
node .claude/skills/guided-review/awaitNotes.ts --notes <store>/notes.json
# waits for new notes, prints them and exits - re-run it after every one
node .claude/skills/guided-review/awaitNotes.ts --notes <store>/notes.json --once [--timeout <seconds>]
```

`--once` loses nothing between runs. What has been reported is kept in
`<store>/awaited.json`, so a note written while you were busy is still new
to the next `--once`, which returns it straight away. Relaunching is always
safe. Don't delete or hand-edit that file mid-review, or the next wait will
treat everything already there as seen.

**Work out which category your host is in, and use the most reliable one it
supports.** The hosts named below come from their docs and changelogs as of
September 2026. That will date quickly: these tools gain features every few
weeks. **If your host now has a more reliable way to be woken than the
category listed for it here** (a streaming watch where only exit
notifications used to exist, exit notifications where there were none, a
built-in file watch, a push channel), **use that instead.** Equally, if the
listed way doesn't work in your session (the tool is missing or disabled, or
a wake never arrives), drop to the next category down rather than trusting
the list.

**1. A streaming watch that wakes you on each line.** Claude Code's
interactive CLI, with its Monitor tool. Run the streaming mode under Monitor
right after `serve.ts`, and act on each note as its event arrives. A Monitor
watch can end at a deadline. When it does, start it again at once: nothing is
missed, because the restart picks up from `awaited.json`. Monitor isn't
available everywhere (for example with some providers, or with nonessential
traffic disabled). Without it, use category 2.

**2. A background command whose exit wakes you.** Claude Code
(`run_in_background`), Cursor (the IDE agent and `cursor-agent`), GitHub
Copilot CLI, GitHub Copilot's agent mode in VS Code (background-terminal
notifications, on by default since VS Code 1.116), opencode v2 (a
`background: true` shell call), and Gemini CLI, but only with
`tools.shell.backgroundCompletionBehavior` set to `"inject"` (its default,
`silent`, wakes nothing).

- Run `--once` as a background command. It returns when a note arrives, and
  that exit is what brings you back. Handle the note (`ackNote.ts`, then the
  edit and `reply.ts`), then **relaunch the background `--once` straight
  away**.
- These wakes aren't perfectly reliable: some hosts occasionally drop or
  delay one. VS Code's may only land on your next turn rather than starting
  one when the chat is idle. So also check at the end of every response that
  a `--once` is still waiting, and relaunch it if not. That costs nothing,
  thanks to `awaited.json`.
- The streaming mode is no use here. It never exits, so it never wakes you.

**3. Only blocking commands.** OpenAI Codex (CLI, IDE extension and app),
Zed's agent, Goose, Cline, Windsurf/Cascade, Amp, and Gemini CLI on its
default settings. Nothing wakes you between turns. You only see output from a
command you are waiting on.

- Run `--once --timeout <seconds>` in the foreground, with the timeout under
  whatever your host kills commands at. Some limits: Gemini CLI kills a
  command after 300 s *without output* (and `--once` prints nothing while it
  waits), so use `--timeout 240` or less there. opencode v1 defaults to 2
  minutes. Codex polls a running command for at most 5 minutes at a time.
  Where the limit isn't known, 240 is a safe choice.
- On "no new notes", run it again. On notes, handle them and run it again.
  This holds your turn open for the length of the review, so you can't
  chat meanwhile. Say so up front, and stop when the reviewer says they're
  done, or when they interrupt you to talk.
- **Start the next wait as the last thing you do in every response**,
  including replies to chat that has nothing to do with the notes. A
  response that ends without one is where the review gets lost.
- Codex can instead run the wait from a Stop hook that blocks with the notes
  as its reason, which continues the session when notes arrive. Only set this
  up if the reviewer wants it, since it changes their Codex config.

**4. Nothing between turns.** Cloud agents (GitHub Copilot's coding agent,
Codex cloud) and Aider, which runs no commands on its own. A cloud agent
can't serve to the reviewer's machine anyway: use non-reachable mode
(below). Otherwise the notes arrive only when the reviewer hands them over,
with "Send notes to agent" and a chat message, or by pasting `notes.md`. Say
that plainly at the start, so they don't wait on a reply that isn't coming.

Whatever the category:

- **Run `serve.ts` in a background terminal of its own**, never the one you
  wait in, so a wait can't block it or be killed along with it.
- **Tell the reviewer, in one line, how their notes reach you**: live, between
  turns, or only when handed over. If a note seems to go unanswered, typing
  anything in the chat brings you back to it.
- When the review is done, stop the watch (a streaming watch, or a background
  `--once` still waiting) and the server.

#### Several agents on one review

More than one agent can listen on a review. Each names itself with
`--as <name>` (letters, digits, `.`, `_` and `-`) on `awaitNotes.ts`, and
uses the same name on `ackNote.ts` and `reply.ts`:

```bash
node .claude/skills/guided-review/awaitNotes.ts --notes <store>/notes.json --as ed
node .claude/skills/guided-review/reply.ts --notes <store>/notes.json --as ed --path <file> --line <n> --text '...'
```

- **The reviewer chooses who gets each note.** Each note's box has a picker
  that lists every named agent: listening, **busy** (between two `--once`
  waits, or stopped lately) or **away** (not seen for half an hour). An
  `@name` in the note does the same as picking that agent. The picker is
  there whenever the page is served, with **any agent** and **no agent**.
- **A note sent to any agent goes to whichever agent claims it first.** Each
  claim is a file in `<store>/claims/`, linked into place whole, so exactly
  one agent gets the note.
- **A note sent to no agent is the reviewer's own.** Its `to` is
  `(no agent)` (`noAgent`, `src/ReviewPayload.ts`): kept in `notes.json`
  with the rest, but left out of `notes.md`, a hand-off, Copy notes, the log
  and every agent's wait, and counted as nobody's turn. Sending a later word
  in it to an agent hands the thread over.
- **A thread stays with whoever has it.** The reviewer's later messages in
  it go to the same agent, until they pick another. A thread an agent
  starts with `reply.ts --as` is that agent's.
- **Each agent only hears its own threads.** It keeps what it has been told
  in `awaited-<name>.json`. The thread says who it went to, and whether
  they're listening, so a note sent to an agent that has gone says so.
- **An agent without `--as` counts as one more agent.** It claims notes sent
  to no one, first come first served, but it isn't offered in the picker or
  named on the page. A review with one unnamed agent works as it always has.

Both are Monaco-only, and **Monaco comes from `serve.ts` itself** — it serves
its own `monaco-editor` install at `/vs` and refuses to start without it, so a
served review works fully offline (the page shows an *offline — notes queue
locally* chip and note threads say an agent will pick them up later, but
nothing stops working). Any static server will serve the page for reading,
but only `serve.ts` answers `/vs` and `/save`, and has the socket notes go over.

### Non-reachable mode (sandbox): send the file as-is

When the reviewer can't reach a served port, the built `review.html` is
already a **single self-contained file** (font and ui runtime inlined, every
before/after and image embedded) that **branches at runtime** on
`window.__reviewServer`: only `serve.ts` injects that, so opened directly the
page is cleanly read-only — the per-line note-authoring UI never wires up (no
gutter `+` glyph, no `alt-N`/context-menu action, no view zones), and
Save/Revert/"Send notes to agent" stay hidden. **Code rows have no diffs
without a server**: Monaco is a dependency served only by `serve.ts`, and an
unserved code row states that plainly rather than degrading. Everything else
works: reading order, groups, blurbs, the contents sidebar and its draggable
split, per-file notes *text*, status chips, path/GitHub links, the image
compare viewers and their %-changed lines, and the ticks, per-file folding +
progress bar. There is nothing to strip and **no second build** — `build.ts`
in step 7 already bundled the page and wrote the finished HTML, and this mode
delivers exactly that file.

Deliver `<scratchpad>/review.html` to the reviewer:

- **`SendUserFile`** (`display: "render"`) is the default — they open it
  locally and tick through read-only (images in full; code rows say to serve
  for diffs). If they want to leave you feedback they paste it into the chat.
- **`Artifact`** instead when they want a **shareable link** for a teammate
  (see Publishing) — a hosted page rather than a file.

### Publishing, only when a port isn't an option

Reach for `Artifact` **only** where a local port can't be opened or reached —
a cloud sandbox, or a reviewer on another machine. Then publish
`review.html` directly (it is already read-only without a server behind it)
with a topic-fitting favicon and a one-sentence `description`; re-publishing
the same path keeps the URL.

Know what is given up: the artifact host's CSP allows same-origin connections
only, so a published page cannot reach `127.0.0.1` (nor any tunnel — the block
is `connect-src`, not the scheme, and Chrome's private-network rules would
refuse it besides). It is read-only by construction: no saving, notes fall
back to that browser's localStorage, and code rows have no diffs (Monaco only
comes from `serve.ts`) — a published review is for its prose, groups and
images.

## 9. Changing the page itself

Only when the page needs to look or behave differently — otherwise skip this
section entirely.

**Test before you commit:** `pnpm check:type` and `pnpm test:e2e`, from the
skill's directory. The repo's `CLAUDE.md` says how the suite works and how to
add to it. Most of what the page does only shows in a browser, and most bugs
here have been regressions in earlier behaviour, so run all of it. Edit `src/` so every future review inherits the change. Load
the `artifact-design` skill before doing so. This is a utilitarian reference
tool, not an editorial page — polished typographic hierarchy and a real (small)
palette, no hero, no flourish.

### What changes under the page changes only what it changes

The server's state streams to the page as it changes, and the branch, its
base or the checkout move under the reader all the time. Each change has to land the way
a reconciling render does: the parts that changed change, and the reader's
place - the note half typed and its focus, the folds in the sidebar and the
reading order, the scroll, the open diffs - stays exactly where it was. A
reload, or anything rebuilt that didn't need to be, is a bug: worst of all
when a box being typed into loses the focus, and the next Space ticks the
file being read. So:

- **Keys are what a thing is, never where it sits.** Rows are keyed by file
  id, chapters by `groupKeys` (`payload.ts`: the commit they read and their
  title, or that they're the live one) - in the reading order, in the
  sidebar's folder ids, and in which chapters are folded. A chapter that
  empties or arrives leaves the others' folds alone.
- **Note zones are reconciled, not rebuilt** (`drawNotes` in
  `createDiffEditor.tsx`): each zone is kept by what it is of (`note:<line>`,
  `thread:<id>`), drawn again into its own dom with preact, and only taken
  down when it is gone.
- **Only what changed draws again.** `Row` and `Group` are memoized: a row
  takes booleans and `state.actions` (one object for the page's life), a
  chapter compares only its own files' read, folded, open and active state
  (`sameChapter`). A component reading a store reads its own part of it -
  `useStore(store, select, equal)` draws again only when the selection
  changes - so a note on one file, a tick or a poll doesn't draw every row.
  New props for a row are booleans or stable; a fresh function or object
  per render undoes the memo.
- **Nothing preact can't reconcile.** No subtree's root element changes with
  state: `Layout` is always the same `PanelGroup`, the contents closed or
  overlaid being its panel collapsed and the sidebar `hidden`, never
  unmounted. Keys don't change for a row in use. An editor isn't built
  again for what is an option of it: editability is `setEditable`
  (`readOnly`), a status change is `restatus`, which builds a new surface
  over the same models only when the kind (plain, diff, 3-way) changes.
- **Text from outside lands as edits** (`applyText.ts`): an agent's edit on
  disk, a move's before side, a merge after a save, Revert and "Use
  theirs" change only the lines that differ, as one undo step, so the
  cursor, selection and note boxes elsewhere stay put. Never `setValue`.
- **The file gone to stays the one read until the reader moves**
  (`rowNodes.ts`): clicked in the contents or landed on from a url, it is
  held - the scroll-spy reports nothing, and the row is kept under the
  header as what is above it settles - until a wheel, a touch, a scrolling
  key or a drag of the scrollbar. The scroll-spy's observer is made once;
  the sidebar follows the file being read, but not while the pointer or
  the focus is in it, and only ever scrolls its own list.
- **Space after typing is typing.** For a moment after a key typed into a
  field, Space ticks nothing, wherever the focus has gone (`justTyped` in
  `App.tsx`) - a safety net under the rule above, not a reason to break it.
- **The page never tells the reader to reload, and never reloads for
  anything it does.** Committing, amending, discarding and restacking save
  whatever was typed first, then go over the socket; what they moved is in
  the server's state before it says they are done, and the page takes it in
  where the reader is, the stop being read carried on to what it became
  (`rewrites.ts`). A checkout switch (an unsaved edit and all: it saves
  where its row saves now, merged), a branch move, a scope change and a stack
  that gained or lost PRs (`stack` in the server's state, `followStack` in
  `checkoutSync.ts`: pills follow, without a word, and a PR being read that
  left stays in view, saying so) are all taken in place - what moves the
  page (a build, the reading order, the scope, the stack, the checkout, the
  commit bar, review edits) once the reader pauses (`readerBusy.ts`: 3 s
  after any input, 10 s while typing), unless the reader moved it
  themselves; a row's text at once, as edits. A page whose own code is older than what the server
  serves now (the skill updated, the page built again; `client`, a hash of
  its script, in the bootstrap and each poll) takes the new code in itself
  (`selfUpdate.ts`), but only out of sight: the tab hidden, no box holding
  anything half typed, and every editor's edits saved. Until then it waits.
  **It never reloads while the page is in view**, however long since the
  last input. A reader reading a long diff touches nothing for minutes, and
  a reload rebuilds every editor they are looking at. An idle-minute rule
  did exactly that after every update of the skill (scenario BN).
- **A reload comes back where the reader was** (`readingPlace.ts`): as the
  page goes, its folds, open diffs, file being read and the row at the top
  of the screen are kept in the tab's sessionStorage, and the first mount of
  the same review and commit takes them back and scrolls to that row again.
  A file new since takes its usual starting state, and one read since folds.
  The place is held until the page has stood still there for 2 s, or the
  reader moves it, for up to 30 s from the first frame drawn (a tab
  reloaded hidden draws none until shown). The place is often deep inside
  one tall diff, and a big page takes seconds to build its editors. Until
  then the row is short and the scroll can't reach the place, so a hold
  that stopped after 1.5 s left the reader near the top of the file
  (scenario BN delays monaco to check this).
- **An edit is never dropped with its editor.** A row unmounting with an
  edit not yet saved (a commit switch, a branch move, a layout change) sends it
  as it goes and keeps it until it lands (`leftUnsaved` in
  `createDiffEditor.tsx`); an editor made again for the row starts from it.
  A save the server didn't answer is tried again every few seconds.
- **The first paint is right.** The page waits for its review's ticks,
  half marks and notes to come over the socket, and for the server to
  judge its ticks again just then (the `judge` action), before drawing (a
  few seconds at most), so a file read and changed since is half read from
  the start, never shown read and then corrected. Loading writes no ticks.
- **A review's own state is the server's, over the one socket.** Its ticks
  (`ticks`, key to true), the ticks of a diff changed since (`marks`, key to
  the id it was ticked as), its notes, PR comments (`github`) and CI outputs
  (`actions`, null where there are none) are parts of the review's state in
  `liveHub.ts`, set again whenever what they are read from changes: the
  store's files (watched, so an agent's `reply.ts` shows at once), a
  snapshot judging the ticks again (`readByContent` in `repoWorker.ts`), the CI
  read again. The page asks for none of them over http. What the reader
  does goes up as actions (`tick`, `note-say`, `note-close`, `handoff`,
  `ticked-sides`, `github-reply`, `actions-refresh`), and shows at once,
  laid over the server's state until the action's answer, by which time
  the state has it (`ticks.ts`, `notes.ts`). **Half is judged in one
  place**, the server's `rowSides` (`repoRead.ts`): what a row shows now,
  from the build, the disk, git and every PR's kept edits - review-edit
  rows, commit-bar stops and files come into the scope since included. The
  page works out no half tick of its own, nor a row's state from its
  leaves: the snapshot rolls them up (`readByContent` in `repoWorker.ts`)
  and sends the review's `ticks` and `marks` from that, and a `tick` is
  answered once that has gone out (`tickUnits` in `serve.ts`).
  The reader's own save of a file they had read moves its tick on
  (`restampOwnSave`), or - a file read whole, and the save its first edit
  on the disk - ticks its new working leaf: their edit is no news to them.

### How the page loads, and what waits on what

The server is local and nearly everything the page shows is on this
machine, so the page should never feel slow - and when it did, it was the
loading, never the work. What holds:

- **The server's main thread never runs git for a poll.** What git says
  about the checkout - which review it is, its scope, commit stops, held
  edits, pushes, what changed since it was ticked - is a snapshot
  (`repoSnapshots.ts`), worked out in a worker thread (`repoWorker.ts`,
  reading through `repoRead.ts`). Each part is kept by what it is worked out
  from, and worked out again only when that moves - never because some other
  ref did. A PR's base and head are kept by the refs they're read from; its
  files, commits, leaves and reading by its base and head, plus the disk
  (`git status` and the changed files' mtimes) when it is the one checked
  out. Its push state is kept by its branch and the remotes, and its held
  edits by their refs. Whether one commit is on another is a fact about the
  two shas, kept for good. A checkout moves only what HEAD decides: which
  review is on the disk, so the PR left and the PR checked out, and every
  PR at once. A PR amended moves that PR and the PRs it moves. A snapshot
  that takes over two seconds is logged with where the time went.
  `GR_SLOW_SNAPSHOT_MS` makes every snapshot at least that slow, for the
  e2e checks (scenario BL). `GET /`
  and the state the socket sends wait for a snapshot at most a second or so old;
  every write the server makes (a save, a commit, a restack, a switch,
  ticks) invalidates it, so the next answer is from after the write. Notes,
  ticks, a payload and the like never wait on git at all. A write that has
  to read the checkout as it is that instant (`/save`, `held/*`, `switch`)
  still reads it then, on the main thread.
- **The branches, the checkout and the review edits are the server's
  state** (`syncRepo` in `serve.ts`): `checkout`, `holds` (every PR's kept
  edits, keyed by where the commit bar reads them, with their files'
  content), `stale`, `unpushed`, `pushes`, `stack` (the PRs, by key, in
  order), `prs` (each PR's pill), `rewrites` (commits remade, old to new)
  and `token`, and each watched review's `stops`. They are set again
  whenever git says anything moved (`gitWatch.ts`), a page comes or reads
  another PR, an action moves them, and every second while a page is open
  (the floor under the watch, and what follows the working tree), and go to
  the page as diffs over its one socket (`liveHub.ts`), only where they
  changed. The page takes them in in one place (`repoSync.ts`), in order:
  rewrites first, so the stop being read, its rows and its editors carry on
  as what they became. An action that moves them (`held/commit`,
  `held/discard`, `restack`) has them set before it is answered `done`, so
  its busy button comes back over what it did. A `switch` is said at once:
  the server sets `checkout` as soon as git has switched (one git read) and
  answers, and the rows on the disk follow with the next snapshot. A
  snapshot begun before the switch never sets `checkout` back
  (`RepoSnapshots.headStill`), and none holds the switch up.
- **Served, the page carries one review.** A stack's page whole holds every
  PR's payload and images - tens of megabytes for a big one - and `GET /`
  sends only the review it opens on (the url's, else the first PR with a
  reading order, as `payload.ts` chooses), with its images. Switching to
  another watches it on the socket too, and takes it from its state once it
  is all there: `built` (its shell entry, the payload but for its chapters
  and rows, its image blocks), `chapters` and `rows` - see
  `followReview.ts` `loadReview`. A page opened as a file still has them
  all, and counts its PRs from them (`stackProgress.ts`).
- **A switch shows the PR as soon as its rows can be drawn:** its payload,
  rows and chapters, and its ticks, marks and notes in over the socket
  (watched beside the PR in view until then), all before the page switches. The
  pill being switched to spins meanwhile, and a second click wins. Its
  GitHub comments and CI outputs (`loading.ts`) fill in after, under a
  placeholder that only shows if they're slow; each loader drops an answer
  for a review no longer in view.
- **The other PRs ask for nothing.** Their pills' counts, half ticks and
  bubbles are `prs` in the server's state - the server counts each PR's rows
  (`rowsOf` in `repoRead.ts`, the page's own rule), and cuts its forge
  threads to what a bubble says.
- **Big things come only when they changed.** The PR's comments and CI
  outputs come over the socket, as a diff, only when they are something
  else. A file's hash is worked out again only when its stat changes.

### It is a preact app, built by vite

`src/` is a normal preact + tsx app on preact 11, bundled by `buildPage.ts`
(vite, library mode, `write: false`) into **one es module and one stylesheet as
strings**, which `build.ts` inlines into the page along with the font and the
payload json. Nothing is fetched at runtime but monaco, which comes only from
`serve.ts`'s own install at `/vs` — no cdn, no fallback renderer: a missing
monaco is reported as the failure it is, and an unserved page's code rows say
to serve the review.

- `pnpm exec tsc --noEmit` in the skill directory typechecks it; the whole
  app is typed, including a hand-written description of the parts of monaco's
  api the page uses (`src/monacoApi.ts`), since monaco arrives as a script
  global rather than a bundled import.
- The page is assembled in `build.ts`'s `page()`: charset, `<style>`, `#app`,
  the `<!--REVIEW_SERVER-->` marker, the payload, the module script. Every `<`
  in the payload is escaped to `\u003c` — a valid json escape the parser undoes
  for free — so a reviewed file quoting that marker, or a closing script tag,
  cannot break out of the block it is sitting in.
- `src/page.css` carries the whole stylesheet, with `FONT_B64` the one
  placeholder `build.ts` fills in.

Two shapes carry state between the parts:

- **`App` owns the reading state** — `ticked`, `collapsed`, `closedGroups`,
  `openDiffs`, `activeId` — and hands one `state` object down to the header,
  the sidebar and the groups. That single object is why a tick in the sidebar
  and a tick on a row are the same tick; don't add a second copy anywhere.
- **`makeStore`/`useStore`** for the things the *imperative* side owns — notes
  (written from monaco view zones and the server's state over the socket), ticks, toasts, and the
  inline/side-by-side choice (read by every monaco editor, mounted or not).
  Anything rendered from `notesStore` re-renders when a note lands, which is
  how the note counts appear in both the sidebar and the row heads.
  `useStore` subscribes in an effect, after the paint, so it checks the
  store once more as it subscribes: a change in between (a server answer
  arriving just as a row comes up) would otherwise leave the component drawn
  from the old value until the next change. BG's "a file read in every
  commit it changes in is read whole" failed on exactly that.

Monaco stays imperative — it owns its dom. `createDiffEditor` builds one
editor and reports back through the setters `MonacoDiff` passes it, and note
zones are preact trees `render`ed into the zone's dom node.

### Palette: VS Code's own default theme

This is a code review tool; it borrows its palette from the tool developers
already read diffs in all day, rather than inventing one. Every colour
traces to a key in VS Code's own default theme - 2026 Dark / 2026 Light,
shipped as default since 1.113 - read straight from
`extensions/theme-defaults/themes/2026-{dark,light}.json` in
microsoft/vscode:

| token | source key | use in the review page |
| --- | --- | --- |
| `--paper` | `editor.background` | page ground |
| `--card` | `sideBar.background` | chapter cards, header, toasts |
| `--control-bg` | `checkbox.background` | neutral button/checkbox fill |
| `--rule` | `panel.border` / `sideBar.border` | dividers |
| `--ink` / `--ink-soft` / `--ink-faint` | `editor.foreground` / `descriptionForeground` / `disabledForeground` | text hierarchy |
| `--accent` / `--accent-hover` | `button.background` / `button.hoverBackground` | links, primary actions |
| `--accent-ink` | `button.foreground` | text on a solid `--accent` fill |
| `--new` / `--del` | `editorGutter.addedBackground` / `deletedBackground` | New/Deleted chip text, diff stats |
| `--mod` | `notificationsWarningIcon.foreground` | Modified chip text |
| `--pr` / `--pr-bg` / `--pr-edge` / `--pr-ink` | `charts.purple` | **which PR of a stack**: the stack bar, the "all" switch, the chips on a row, the labels on gathered notes. Used for nothing else, so a PR reference is recognisable wherever it appears - keep it that way |
| `--commit` / `--commit-bg` / `--commit-edge` / `--commit-ink` | a blue of its own (not `--accent`) | **which commit of a PR**: the commit bar and the commit headings reading every commit, so the bar of commits reads apart from the bar of PRs above it |
| `--new-bg` / `--mod-bg` / `--del-bg` | `diffEditor.insertedTextBackground` / gauge/warning tint / `removedTextBackground` | chip and callout fills, all translucent - VS Code's own colours lean on alpha throughout, so this palette does too |

`page.css`'s own `:root` block carries the full, current set of tokens as
comments alongside each value - read that over this table if they disagree,
the table is a summary. Borders are back (VS Code's own UI uses them
throughout); the page's own monaco diff theme (`monacoLoader.ts`) pulls the
same values for `editor.background`/`diffEditor.*`/`editorLineNumber.foreground`,
so a diff on this page looks like a diff in VS Code itself.

There is no custom webfont: `--display` and `--body` are both the plain
system stack (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`),
matching VS Code's own workbench, which doesn't have a separate display face
either - headings are told apart by size and weight, not typeface. Paths and
diffs stay in `ui-monospace`.

### What the page already does — preserve it if you edit

- Sticky header: live progress bar and checked/total count,
  open-everything, close-everything, clear-ticks, and a **Diffs select**
  (side by side, which is the default, / inline, plus 3-way on a conflict
  review only).
- **The contents is opened from the edge it lives on**, not from the header: a
  vertical *Contents* tab fixed to the left of the viewport, shown only while
  the contents is closed. Closing it is a chevron inside the sidebar's own
  head. A toggle at the far end of the toolbar was too far from the thing it
  opened - closed, the sidebar leaves nothing else behind to say it exists.
- **What the PR's CI said, at the top of it** (`ActionOutputs.tsx`): one
  fold per output the repo's config asks for, its body GitHub markdown
  (`richMarkdown.ts`), its mermaid charts drawn once the fold is open.
- **One markdown renderer for the whole page** (`richMarkdown.ts`, marked
  with GFM, then DOMPurify; `Markdown.tsx` for agents' messages and GitHub
  comments). `fillWithMarkdown` puts the sanitised html in an element and
  finishes it: links the page won't follow become `md-link-refused` text
  (marked's renderer does it for markdown links, and the fill does it again
  for raw html's, whose href sanitising took), a link to a file of the page
  becomes `md-file-link` with no new tab, and one click handler on the box
  reads it in place through `goToPlace`. The html is **set by hand in a
  `useLayoutEffect` keyed only on the html**, never through JSX: a redraw
  with the same text - every poll brings one - must leave a `<details>` the
  reader opened, and a drawn chart, as they are. The PR's checks are in the
  same GraphQL read as its comments (`github.ts`), classed pass, fail,
  pending or skipped (skipped takes in neutral), with `checksTotal` where
  the head commit has more than the 100 read.
- **A stack bar above the header row**, only when the shell knows a 2+-entry
  stack, headed **stack (N PRs)** with a pie of its PRs beside it
  (`StackPie`): read in blue, part read in a paler blue, unread grey,
  always drawn. It uses no yellow, since yellow in a PR's own pie means read
  and changed since. Hovering it gives the counts, and how many PRs aren't
  rebased, aren't pushed or have review edits. Then every PR of the chain in
  order, each named by its number and its
  **branch** (`src/prName.ts`) - not its title, which is usually one of its
  commits' messages, and for a layer nobody has pushed is its newest
  commit's subject; the forge's PR title is on hover. A PR read in path
  order is titled by its branch too. The active review is highlighted, and -
  when the build made one - an **all** button at the end, which reads every
  PR at once (see "Stacks, on the forge or only local"). It is not a step of
  the chain and sits outside its arrows, and it is a button rather than a
  checkbox: every checkbox along this bar means "every file of this one is
  read", and this means "show me all of them" - the same control saying two
  different things is worse than two shapes. Clicking any PR goes back to
  reading that one. Everything in the bar is drawn in `--pr`, the colour kept
  for which-PR references. A
  sibling the page carries is a button that **switches the whole page to that
  review in place** — `selectReview` reparses its inert payload block and the
  App remounts keyed by review, reloading that review's own notes and ticks
  and restarting the image sweep; a switch away from unsaved editor changes
  asks first. The header — the stack bar, the commit bar, the title and its
  controls — is not part of that remount: `main.tsx` renders it beside the
  keyed App, once for the page's life, and App hands it what it does to the
  review in view through `pageActions.ts`. So picking a PR or a commit makes
  no node of either bar anew, and each stays scrolled where it was: the pill
  clicked is still under the pointer (`barScroll.ts`). Until the reader
  touches a bar (a click, a wheel, a drag, a key in it), it keeps its
  current pill centred through everything a page does as it loads: the
  review and then the commit the url asks for, pills growing as their
  counts come in, the fonts. Once they have touched it, it moves only for a
  new selection, and only as far as that takes, so a bar scrolled away from
  the current pill stays where they put it when it redraws. A bar showing
  another PR's commits counts as untouched again. Scenario BK checks both
  bars keep their nodes and scroll across clicks, and that a page opened on
  a PR and commit far along shows both.
  A sibling nobody has written a reading order for is carried
  in path order (`unordered` in its shell entry) and its pill says
  **!generated notes**, or *awaiting review* when an instructions file was left for
  its agent. Only a sibling whose commits can't be had here at all is greyed
  with a forge ↗ link.
  What is true of a PR's branch is said **inside its pill**, so it can't be
  read as the next PR's: **!generated notes**, **unpushed**, **not rebased**,
  **review edits**. A PR whose branch here has commits its remote doesn't
  carries **unpushed**, or **never pushed** when no remote has it at all.
  "Its remote" is the remote's branch of the same name (`<branch>@{push}`,
  else `origin/<branch>`), never an upstream like `origin/main` that a
  branch started from the trunk tracks. Hovering the label says how many
  commits here aren't pushed, whether the remote has commits the branch no
  longer does (amended or rebased since the push, so the next push replaces
  them), and when this clone last pushed it, from the remote-tracking ref's
  reflog. The build records it (`unpushed`, `push`, and `local` for a PR
  read from its branch here), and the server's state says it again as git
  moves (`unpushed()` and `pushes()` in `repoRead.ts`, which rerun git only when a
  branch or remote-tracking ref moves). A push clears the label without a
  rebuild. A lone PR, with no stack bar, shows it beside the header's
  title. A PR or commit with comments shows **speech bubbles** on its pill,
  as a file does (see "Comments stay in sight"). The other PRs' notes and
  threads come with the stack's summary (`prs` in the server's state -
  `stackSummary.ts`), and a commit's are the notes
  written while reading it (their first message's `commit`).
  **A PR with nothing left to do is greyed out, and shrinks when the bar
  doesn't fit**: every file read and none changed since (no yellow), no
  review edits, no conversation open. Its number and name are greyed out
  whether or not the bar fits, so the PRs still to read stand out. When the
  bar doesn't fit it is only its ticked checkbox and its number (`#1241`),
  with the rest on hover: its title, what it is done with, and
  any **unpushed**, **not rebased** or HEAD it no longer shows. Its number
  still switches to it. The PR being read never shrinks, and a PR grows back
  as soon as any of that stops being true, or the window is wide enough for
  the whole bar. How wide that is was measured when the bar was last drawn
  whole, and a different set of shrinkable PRs is measured whole again
  before it is painted (`StackBar.tsx`).
  The bar lives inside `header.top`, so the measured `--header-height` — and
  everything sticky under it — already accounts for it.
- **One chapter at a time, reading by chapter.** With the contents on
  "chapters", the main pane shows only the chapter being read, with the
  chapters before and after it as buttons underneath. Going to a file in
  another chapter, from the contents, a link or Space, shows that chapter.
  On "fs tree" or "diff size" every file is on the page, as before. The e2e
  scenarios read across chapters, so their pages set
  `localStorage.guidedReviewAllChapters = "1"`; `readerPage` opens one as a
  reader has it (scenario AQ).
- **A ticked file is a pill only when nothing is left to do with it**: not
  changed since it was read, and no thread on it still open, whether it waits
  for the reader or for an answer to them. Otherwise it's a whole row, still
  ticked.
- **A contents sidebar**, sticky beside the reading order: every group and
  every file as a tree, each with its own checkbox and `done/total`, the file
  ticks and the row ticks being the same state. Its three views - chapters,
  fs tree, diff size - are one tree widget (see "Every contents view is a
  tree widget"). Each file, and each chapter's heading, is a real link, so a
  middle-click or "open in new tab" opens it in a tab of its own; a plain
  click opens its group and the file itself and scrolls to it; a scroll-spy keeps the file
  being read highlighted, suppressed for a second after a click so an explicit
  jump isn't overruled by the rows it travelled past. A ticked file shrinks
  to a pill of its tick and filename, gathered with the other read files at
  the top of its list - only while it is read as it is: one changed since it
  was read is half read, and a whole row again among the unread. Where another file in the same list (a chapter, or the
  whole diff-size list) has the same filename, the pill also shows as many
  of its directories as it takes to tell them apart, nearest the file first:
  `fetching/SKILL.md` beside `guided-review/SKILL.md`
  (`paths.ts` `distinguishingDirs`). Under 60rem it becomes
  an overlay that starts closed and closes again once used. **Comments stay in
  sight**: a file with notes or forge threads carries speech bubbles, one
  for each state any of its threads is in, most pressing first, each with
  its count:
  - **red, filled - waiting for you**: the agent wrote to the reader and
    hasn't been answered (a review finding of its own, or a question,
    `asking`), or a forge thread someone else spoke last on;
  - **yellow, filled - you spoke last**: a note whose last word is the
    reviewer's, or a forge thread the reader spoke last on (the forge read
    records who the reader is, `viewer`, for this);
  - **grey, hollow - resolved**: the agent answered what the reader asked,
    the reader closed the thread ("Close conversation"), or the forge thread
    is resolved.
  Hovering a bubble lists its comments, each as file, line and first line.
  The file keeps its bubbles on its pill once ticked, and its row in the
  reading order shows the same (notes and forge threads alike). A chapter
  or directory carries them for its files, open or folded, in the contents
  and in the reading order, and so do a commit's pill and a PR's. A
  branch's bubbles (a chapter's, a folder's, the stray comments' and the
  root's) show at half opacity, so the files the comments are on stand
  out. Each thread in the diff carries a bubble of its own, at its head, in
  the colour of its state now (`StateBubble`), so it turns yellow once
  answered. A thread on an unchanged line that monaco has folded away is
  drawn at the fold all the same, before anything is unfolded. Above it a
  line says which line it is on, with **Show the line**, which unfolds it.
  Once shown, the thread is under its own line again. One component draws
  every bubble (`CommentBubbles`), from one model (`commentCounts.ts`). A ticked file marked changed since ticked is half
  read: it loses its pill and is a whole row again, its box half.

  **A click on a bubble lists its comments** (`CommentsMenu.tsx`), in the
  contents and in the reading order: a file's, a chapter's or folder's, the
  stray comments', or the contents' root. The root is the bubbles at the top
  of the contents (`Sidebar.tsx` `AllComments`), holding every comment of
  the files in view plus the stray ones, so its list goes to any of them
  and its Clear clears them all. The click does only that, so the file isn't
  selected or gone to, and a second click closes the list. A file's
  comments are listed by line. Several files' comments are grouped under
  each file's name. A comment clicked in the list is gone to: its file's
  row opens, the page scrolls to its line, and the thread is lit for a
  moment. A line in a folded unchanged stretch is unfolded first: moving
  monaco's cursor to it does that, once the diff is worked out
  (`LiveEditor.lineTop`), and `rowNodes.ts` `scrollToRow` holds the row
  until the line can be told. A stray comment is gone to in its card.
  **Clear** closes every thread still open in the list, and only the
  page's own: GitHub's are resolved on GitHub, and the list says so. A
  toast offers Undo, and each closed thread can be reopened from its note.
  The menu is one popover for the page, drawn beside the header. It closes
  before it goes anywhere, without handing focus back to the bubbles,
  since focusing them would scroll them into view and stop the page's
  scroll to the comment. The stack bar's and commit bar's bubbles only
  have the hover list: their comments can be in another PR or commit than
  the one in view. Scenario BM checks all of this.

  **A parent's bubbles are exactly its children's, together. This is a hard
  rule.** A PR's pill holds what its chapters hold, and so does the
  contents' root, with the stray comments. A chapter holds what its
  files hold, in the contents and in the reading order alike. A folder of
  the fs tree holds what the files under it hold. A sibling's pill, counted
  from the server's summary, holds what its page shows once it is opened.
  A bubble on a parent that no child shows sends the reader looking for a
  comment they can't find. A comment can end up with no file row to hold
  it: its file left the change (reverted, renamed away, moved to another
  PR), or the PR never had the file (an outdated forge thread), or the
  reading order leaves it out. Those comments go in a last card of their
  own, **"Comments on files no longer in this change"**
  (`StrayComments.tsx`), where they can be answered or closed. The contents
  links to that card under its chapters. A row counts as holding a comment
  only if the review as a whole shows it: a row in a single commit's view
  (a commit stop, or its "Not in the reading order" chapter) doesn't count
  (`payload.ts` `pathsWithRows`). `compositeBreaks` in `test/e2e.mjs`
  checks the rule everywhere bubbles nest, and scenarios AK and AJ run it
  under every condition that has broken it. Anything new that draws
  bubbles over other bubbles goes into that check.
- **The split between the two is draggable**, from `react-resizable-panels`
  (a react library, reached through `preact/compat` — `resolve.alias` in
  `buildPage.ts` and matching `paths` in `tsconfig.json` mean one preact
  renders both it and the page; two copies would leave its hooks with no
  renderer). Its three components take `className`, not `class`. The width
  persists under `autoSaveId`, per reader rather than per review.
  - `Layout` renders the `PanelGroup` **only in the docked case**. Overlaid
    (under 60rem) or with the contents closed there is nothing to divide, so
    it renders the plain flex `.layout` instead, and the same 60rem threshold
    drives the markup (`useContentsOverlays`) and the stylesheet.
  - The panels must not become scroll containers or the page would stop
    scrolling as one document: the group is `height: auto`, both panes are
    `overflow: visible`, and the handle is a full-height grab strip drawing
    the rule that used to be the sidebar's `border-right`.
  - Switching between the two layouts **remounts every row**, so the
    scroll-spy observer lives in `rowNodes.ts` and observes rows as they
    register rather than once at app mount.
- Each group opens by default, with a reading-order number (real structure
  here, unlike decorative 01/02/03 markers elsewhere), the blurb, and its file
  rows. Its heading is **sticky** under the page header (which is measured, so
  it survives the controls wrapping), and carries a checkbox that ticks the
  whole group, shows indeterminate when it is part-read, and folds the group
  away when ticked (unticking brings it back). That checkbox has to
  `stopPropagation`, or the heading's own toggle would fight it.
- Each row: a checkbox keyed by path — persisted to `<store>/ticks.json` when
  served and to `localStorage` (keyed by review id) when not, in before the
  first render either way. Served, a tick is a `tick` action over the
  socket - ticking a group, or a whole PR file by file, is one - and the
  ticks come back as the server's state, so a second tab agrees at once.
  A tick shows as made until the server has answered it, and never flickers
  back; one made while the socket is down goes once it is back. Ticks always
  go to the review they were made in: an action is addressed when it is
  made, so one PR's ticks never land in another's. A PR reads as read (its pill's checkbox) when
  every one of its rows is ticked: ticks of files no longer in it don't
  count. Its rows are those its page shows, whichever PR is in view - the
  reading order's still in the change, and any the change gained since it
  was written (the last chapter). A PR out of view is counted by the server,
  from its ticks and its files now (`prs` in its state), and ticking it there
  ticks those (the `tick` action with `all`) - the page holds no other PR's payload. **A tick box has three states**, one
  component for all of them (`TickBox.tsx`): unticked, ticked, and **half**
  - a "–" on yellow (`--mod`) - for a file ticked whose diff changed since
  it was ticked, so some of what it shows wasn't read. A chapter, a
  directory or a PR is as read as the least read of its files
  (`tickStateOf`): one file unticked leaves it unticked, and all ticked but
  one changed since makes it half. A PR out of view is half when the server
  says one of its ticked rows changed since (`changed`, in the same
  summary, judged as the PR in view's are). Ticking a half box - or Space on it - reads
  it again, as "Mark read" does: what it shows now is what is read — a status chip, the path as a copy-to-clipboard button (plus a "GitHub ↗" link when
  `--github` was passed), its `+N −M`, and a caret. **Ticking a file folds it
  away** (unticking opens it again), so the page collapses towards the bare
  reading order as it is read, and a reload comes back folded exactly where
  the reading got to. The folded part holds the note and a **Show diff / Hide
  diff button** over a panel that starts closed — a real button, because the
  reading order has to stay scannable and the diff is an action taken when the
  reader arrives at that file.
- Diffs render lazily on first open (dozens of them would otherwise all build
  up front) and then **stay mounted, hidden**, when closed or folded away —
  disposing them would throw away unsaved edits every time a file was ticked.
  They render into a **Monaco diff editor**, loaded from jsdelivr: syntax
  highlighting per file extension, and `hideUnchangedRegions` so long files
  collapse to their changed parts — the reason for using an editor rather than
  a static patch. Each editor is **as tall as its content**, so the page
  scrolls rather than a box inside it, and it follows the content as it
  changes: unfolding an unchanged stretch (or folding it again) changes the
  height without changing the diff, so both sides' `onDidContentSizeChange`
  are watched as well as the diff. It is read-only, its language services' diagnostics are off
  (nothing here is being fixed, and it saves a multi-megabyte worker), its
  themes carry the page's own palette, and
  `scrollbar.alwaysConsumeMouseWheel: false` keeps the page scrolling when the
  pointer crosses an editor.
- **Image rows open a compare viewer instead of Monaco.** Its toolbar is a
  version chooser (one column per captured version — production/main/branch
  etc — radios above the labels pick the "from" side, below pick "to"; a
  version can't be both sides at once; byte-identical columns are greyed with
  a tooltip), a ⇄ swap, the mode strip **from | to | diff | swipe | flick**,
  an **overlay** checkbox that composites the magenta diff over the single
  version showing (from/to only — diff mode IS the overlay and swipe already
  shows the pair, so it disables there), **zoom diff** (frames the diff's bounding box),
  **fit**, and a px/% readout (the version label currently on screen, in
  flick mode). **Flick** alternates the from/to layers every 600ms instead of
  showing both at once — a real difference reads as motion, easier to catch
  than a static overlay for small or subtle diffs. Diffs are computed in the
  page via canvas — magenta on transparent over the union extent,
  out-of-bounds pixels counted as differing — and memoised per pair.
- **The viewer's stage pans and zooms freely.** Pointer drag pans (in swipe
  mode a drag starting within 24px of the divider moves the divider instead —
  anywhere else still pans); two-finger pinch zooms; double-tap resets to fit;
  ctrl/⌘-wheel zooms at the cursor (macOS trackpad pinch arrives exactly so);
  other wheel input is split by heuristic — line/page deltas or coarse
  single-axis pixel steps read as a mouse wheel and zoom, fine or two-axis
  deltas read as a trackpad and pan, with a 400ms momentum window so a flick's
  tail can't flip to zooming. The wheel listener is non-passive on a
  `touch-action: none` viewport, or none of that could preventDefault.
- **Each image row carries a mechanical summary line** — `WxH — N% of pixels
  differ (Npx)` — computed by a background sweep after first paint, one image
  at a time, its pixel data released as it moves on. Image bytes live in one
  inert `<script type="application/json">` block per image, parsed only when
  that row needs them — the payload and the executable script stay small,
  which is what keeps phone webviews rendering the page at all.
- **Image notes are file-anchored.** No lines to hang a note on, so a served
  image row has an Add note button opening the same thread UI as a line note,
  stored at line 0; `reply.ts --line 0` answers it and the markdown twin shows
  it as `L0`.
- **Side by side or inline** is the header's Diffs select, applied to every
  editor at once. **Side by side is the default**: before and after are what a
  reviewer compares, and inline asks them to do that down one column — `diffViewStore` is read when an editor is built and
  subscribed to for the ones already on screen, and remembered in
  localStorage per reader. Side by side needs asking for **twice**:
  `renderSideBySide: true` alone does nothing in a pane this narrow, because
  monaco's `useInlineViewWhenSpaceIsLimited` drops back to the inline view
  below ~900px on its own. Both go in `sideBySideOptions`.
- **Moved code is boxed in the diff.** `build.ts` runs the same detection as
  `moves.ts` (both use `moveDetection.ts`) for the review's range, and for
  each commit of a per-commit review. It embeds each file's moved runs as
  `payload.moves`, keyed as `sides` is. `wireMoves` in `createDiffEditor.tsx`
  draws each run as a box shaded in the moved colour (`--moved`, which is
  `--mod`, the colour `.tw-moved` already used). A tab in the same shading
  sits on top of the box: "moved here from `x.ts:390`" on the after side,
  "moved to" on the before side, and whether the code is verbatim. The far
  end is a link to that file's row when the review lists it. Lines edited on
  the way keep the box's sides but not its shading, and get a blue gutter
  bar, because they are what needs reading. The box is whole-line decorations
  (sides on every line, a top on the first, a bottom on the last). The tab is
  a view zone, so a side-by-side diff stays level (monaco pads the other
  side), and it sits above monaco's text layer as `.note-zone` does, or the
  link can't be clicked. A row's stat line adds "N moved in / out", and the
  contents chip's size bars leave moved lines out, because a moved line costs
  a glance, not a read. Imports never count towards a move: a split scatters
  them across every new file. A 3-way surface shows no moves, since a
  conflict resolution moves nothing of its own.
- **Space ticks the file being read**, the one the contents highlights, and
  Space again unticks it. It doesn't while you're typing into a Monaco
  editor, a note, or any field. Over a focused button it ticks instead of
  pressing the button. The row's tick box says so in its tooltip.
- **HEAD is pointed at, in the commit bar.** A HEAD chip sits *in* the pill
  of the commit HEAD is at - or of the review edits it is on. When the
  branch has moved on past every commit the bar shows - commits the page
  doesn't show yet - it sits just *after* the last of them. The stack bar
  has none: reading a PR that isn't checked out, nothing says HEAD. It
  follows the server's `checkout` (`checkoutStore`), so a new commit moves
  it at once, and a switch of branch too.
- **Hovering a PR or a commit says how big it is.** The stack bar's PRs
  (and "all") give their place, commits, files and lines added and removed;
  the commit bar's commits give their place in the PR, files and lines; a
  served bar's staged, working and held stops their files, and lines once
  read. The build records each PR's `size` on its shell entry (`sizeOf`:
  `git diff --shortstat` from where it left its base, so net across the PR)
  and each commit's lines in the edit index; `barTips.ts` says it.
- **Every diff says what it is between.** Above each editor:
  "diff `main~2 (52e9aab)` → `item-behaviours (a84dc34)`", plus "+ working
  tree" when the right side follows the disk. The names are git's own
  (`name-rev`), recorded by the build for the review's range
  (`payload.refs`) and for each commit of a per-commit review
  (`commits[].refs`). A head given as a branch keeps that branch's name. A
  commit nothing refers to has no name, so it shows as a bare SHA. That
  makes a review of anything other than what the reader thinks it is,
  another branch or a stale or made-up commit, obvious at a glance.
- **A file edited elsewhere says where.** Under a row's note: "also edited
  in PR 1/3 commit 3/5", naming each other PR of the stack and each other
  commit of a PR that changes the same file. Places the page is already
  showing are left out, so reading a whole PR names only other PRs, and
  reading every PR and every commit names nothing. Where the stack is one PR,
  the PR part is dropped. Where a PR is one commit, the commit part is dropped.
  Each place is a link to the file there: it switches review and commit in
  place, and lands on the row the way a reload does (`?file=`). A commit only
  the served commit bar knows is asked for, and opened when the next poll
  lists it. A PR whose review the page doesn't carry is plain text. The
  build gathers an edit index into the shell (`shell.edits`): every commit of
  every PR of the stack, reviewed or not, and `byPath`, each path to the
  commits that change it. A row looks up its own path and nothing else
  (`alsoEditedIn.ts`). `buildStack.ts` indexes every layer. `build.ts --mode
  pr` indexes its own PR, and with `--stack` every layer too, each read
  from its branch here, and a sibling with no branch here fetched; one it
  can't fetch is a warning, not a failed build. "PR 2/3" is
  the second PR of a stack of three, reviewed or not, everywhere on the page.
  `fixtures/commitStack.sh` edits `src/parse/block.ts` in both of its PRs to
  try this on.
- **Editing any PR: review edits.** A save from any row the checkout's disk
  doesn't back - another PR's, or any commit's - goes into that PR's **review
  edits at that commit**: a commit named `review edits`, kept as
  `refs/guided-review/edits/<branch>/<commit>`, whose parent is the commit the
  row reads (the PR's last commit, for a row read whole). A PR has as many as
  it was edited at commits, each its own: editing one commit never waits on,
  or touches, the edits kept at another. **A save never moves the checkout**
  - other agents and the reader work in it - and goes straight into the ref
  (`stackEdit.ts`'s plumbing: a scratch index, `commit-tree`, `update-ref`
  with the old value). Only a checkout someone put on a PR's review edits
  (`git checkout --detach refs/guided-review/edits/<branch>/<commit>`, as
  `awaitNotes.ts` says for a note's place) is written through: the server
  folds every change to its tracked files into them once a poll finds its
  files have stood still (`foldIntoHold`: deletions and renames too, a new
  file only once `git add`ed - an untracked one is a tool's leftovers far
  more often than an edit - HEAD moved onto the new commit, the files
  untouched; a tracked file moved with a plain `mv` counts as the rename it
  is), which is how an agent's ordinary edits get there. A
  `refs/guided-review/hold/<branch>` from an older server is read as edits
  like any other. They show as a **review edits** stop on the commit bar, right
  after the commit they were made at, with a row per file diffing that commit
  against them; the row they were made from shows the kept content too, so
  editing on from there edits what is kept (`heldSync.ts`: the files'
  content comes with `holds` in the server's state). Editing back to what
  the commit has lets them go. **When their commit is rewritten** - by the
  page's own amend or restack, or anywhere else (an agent's `git commit
  --amend`, a `gh stack rebase`) - they move onto what it became, the moment
  git says so: the page's own moves know (`carryRefs`), and for any other
  the server, which follows every PR's branch as it moves, matches each
  commit it lost to what it became (`matchRewritten`: by `git patch-id`,
  else author, date and subject) and merges the edits onto it
  (`carryStranded`, as the move is seen - before any page is told of it).
  Edits already in the new version just go. Only edits that change the same
  lines as the new version stay, as **earlier edits** on the old version,
  never in the way of a save: one line on the edits bar says so, with
  **Show** and **Discard**. Under the commit bar,
  the **edits bar** has a row per commit edited at, offering **New commit** (a
  message, then a commit inserted after that one), **Amend into** that
  commit, and **Discard** (kept as a backup ref) - each disabled, with a
  spinner, while it runs, and what is typed but not saved yet saved first,
  so nothing asks about losing it. The stack bar marks a PR with review
  edits. Each message a reviewer writes records the commit they were reading
  (`commit`: a sha, or `held:<commit>:<branch>` - `held:<branch>` from an
  older page; absent for a PR read whole), so an agent acting on a note
  puts the checkout at the same place (`awaitNotes.ts` says what each note
  was reading, and the `git checkout --detach` that gets there) and edits
  as usual.
- **Committing or amending moves the PR at once; the PRs above wait.** The
  PR's later commits are replayed onto the new one in memory (`merge-tree
  --write-tree`), and only if all of them replay cleanly does anything move -
  in one ref transaction, the old head backed up as
  `refs/guided-review/backup/<branch>/<time>`. A branch checked out in the
  served checkout takes its working tree along (`read-tree -m -u`, keeping
  uncommitted changes, refusing where they'd be overwritten); one checked out
  in any other worktree just has its ref moved. Replayed commits keep their
  author, message and dates, so the same replay always makes the same commits
  (and a recorded resolution is found again). The PRs above are left on the old
  head, noted as `refs/guided-review/restack-from/<branch>`, and the stack bar
  offers **Rebase N upstack**, which replays them all onto the moved PR the
  same way - all or nothing. This is not `gh stack rebase`: that can't replace
  a commit in the middle of a branch, and needs a checkout to stop in. A
  conflict moves nothing and becomes a note to the agent (see "A conflict the
  page hit"). After a move the server renames the authored groups' commit
  refs to the new commits (`remapAfterMove`) - the ticks need nothing, what
  was read being read by what it is - and
  the reviews follow their branches there like any other move, with no
  build and no reload: the commit being read carried on to what it became,
  its rows and editors the same (`rewrites` in the server's state).
- **Not rebased: a PR left on an old head of the PR below**, by the page or
  by anything else - an amend, a rebase, or a commit in a terminal. Any PR
  of the stack whose branch here doesn't contain the PR below as it is now
  is "not rebased", and so is every PR above it (`staleAbove` in
  `stackEdit.ts`, worked out at build and again as git moves: `stale`). Its pill in the
  stack bar says **not rebased**, as does each of its commits in the commit
  bar, and **Rebase N upstack** counts it. The restack replays it from the
  old head it still sits on: the one the page recorded, else the newest
  head the PR below's reflog has that it contains (`merge-base
  --fork-point`). Until then it reads as its own commits only, measured from
  that old head (`forkPoint.ts`, also used by `changedFiles.sh`, the build
  and the server): a merge base would count the PR below's old commits as
  its own.
- **A stack page follows its branches.** Each layer read from its branch
  here records the head it was built at (`headSha`) and the ref it is
  based on (`baseRef`). When any of those branches moves - a commit, an
  amend, a rebase, made anywhere - each moved layer, and "all", is followed
  as a single review is (`#followMoves`): its commits matched to what they
  became first, so ticks and commit-by-commit orders follow them, then only
  the files whose diff changed read again. A PR's live scope is measured
  from where it forks off now, not from the build's base, so a PR rebased
  onto an amended one never takes the amended PR's files for its own. The
  page is built again only when the stack itself changes - a PR joins it
  or leaves it (`followStack`) - since a PR joining has no review to read
  until it is. A file that comes into a layer
  later is shown in "Not in the reading order", live: the first build of each layer keeps what it left out on
  purpose in `<key>.left-out.json` in the stack directory, and only those
  stay out. A stack page's recipe still has `follow: false`: that is the
  single-review follower, which the stack's own replaces.
- **A stack rebuild keeps what didn't change** (`previousBuild.ts`). Each
  review in the shell records a `fingerprint` (`fingerprintOf`): a hash of
  its range's `git diff --raw -M` (every file named by blob, so not which
  commits hold the change or where the range starts), the package.json files
  at both ends, its authored order and left-out list, the build's options,
  and the build-side source (`assemblyVersion`). A build reads the page it
  replaces (`--out`), and where a review's fingerprint is the one recorded,
  copies its payload and image blocks rather than reading every file from
  git again. Only what names commits is worked out afresh
  (`refreshedPayload`: the refs, the base sha). One thing a review holds
  that its diff doesn't decide is whether a renamed name is gone from the
  whole branch (`mechanicalChanges.ts`). The payload records what it asked
  and the head it asked at (`renameChecks`), and a kept review asks again
  only of the files that differ between that head and the new one
  (`renameChecksHold`), so a name brought back below the rename rebuilds
  the PR. `--fresh` reads every PR regardless. With `GR_BUILD_PROGRESS=1`
  the build prints a `GR_PROGRESS <json>` line as each review is begun and
  done. A served page is never told of a build: the PRs a move is reading
  again are in the state as `updating`, and their pills pulse
  (`.stack-pr-pill.is-updating`).
- **A build reads git in bulk.** Every side of every row comes from one
  `git cat-file --batch` (`readAhead`), line counts from one `--numstat`
  per range or commit, package.json lookups in one batch, and the
  mechanical-rename greps run side by side under one `xargs -P`. A process
  per file made a 15-PR, 800-file stack take three minutes; it takes about
  twenty seconds from cold.
- **Monaco's diff gutter menu is off** (`renderGutterMenu: false`): it lays
  its items out from the last diff, so a file cut shorter - Revert, held
  content arriving - asked it for lines that no longer exist and it threw
  "Illegal value for lineNumber". Revert is an ordinary edit, so it can be
  undone.
- **Every contents view is a tree widget** (Headless Tree,
  `@headless-tree/core` and `/react`), through one component,
  `ContentsTree.tsx`; each view only builds its nodes - files, and folders
  with their own heading markup (a chapter, a directory run inside one, an
  fs directory or package; diff size is a flat list). One tab stop; arrows
  move, left/right fold and unfold, Home/End, Enter goes to the file (or a
  chapter's first file); click, ctrl/cmd-click, shift-click, shift-arrows and
  ctrl-A select; Space ticks everything selected (or unticks it, all ticked
  already), and ticking a selected item's box ticks the selection. A file
  the reader ticks on its own - from the tree, its row or Space - moves the
  selection (and the tree's focus) on to the next file below it still to
  read, in the order the view showed, and the reading goes there too, its
  diff open; with none below it stays. A folder ticked whole moves it on
  the same way, to the next file still to read after the folder in the
  tree's order (depth first, as unfolded), unfolding a folder it is in.
  Several ticked at once otherwise - a selection - leave it, so Space again
  unticks them, and a tick from elsewhere (another page, an agent) moves
  nothing (`readerTicked.ts`). A chapter, or an fs directory, whose files
  are all read - ticked, and not changed since - is folded by default, and
  unfolds once one isn't; one the reader folded or unfolded stays as they
  left it. One folding away with the focus in it hands the focus to its
  heading, the selection kept, so Space again unticks it. A plain
  click on a chapter goes to its first file and leaves it open; its caret
  folds it. A folder a shift-range only passes through doesn't pull in its
  other files - judged by the files it stands for, since a read file moves
  up out from under its heading. A view hands its nodes over read-first, as
  it shows them, so the keyboard walks what the eye does. The library owns
  focus and selection; the rows are the page's own. Ticking moves a row,
  which drops its focus, so a tick from the tree puts the focus back, and
  the page's own Space leaves a tree alone. In a tree, ctrl/cmd-click is
  selection, so a new tab is a middle-click or the link's context menu.
  Icon glyphs (carets) are written as `\uf229`-style escapes: the raw
  private-use characters are invisible, and an edit can drop them unseen.
- **A renamed file is diffed against its old path.** `build.ts` asks git
  for the scope's renames (`--name-status -M`) and reads a renamed file's
  before side, and its line counts, from the path it had then. Its row header
  says where it came from ("from `old/path.ts`"), from `payload.renamedFrom`.
  Diffed under its new path alone, a renamed file read as all new: an empty
  before side, and every line added.
- **Paths read from their package in a monorepo.** Any directory holding a
  `package.json` is a package, except the repo root (in a monorepo that's the
  workspace). `build.ts` finds each file's nearest package, reading the
  `package.json` as the review sees it, and records `packages` (directory →
  name) in the payload. Everywhere a path shows, `PathLabel` draws the
  package's name as an outlined, tinted chip and then the path inside the
  package. When every package in the repo shares one npm scope, the chip
  leaves it off (`@shop/core` shows as `core`), and the full name moves to the
  chip's tooltip. This is checked against every `package.json` in the repo, not
  only the reviewed files' packages, so one unscoped package anywhere keeps the
  scopes on. That covers the row heads, the chapter view's directory headings
  and the diff-size view. The tree view makes each package a top-level node,
  with the tree inside it starting at the package. Where a label truncates,
  a run heading keeps the chip whole, while a file row gives up the chip
  before the file's name. `fixtures/monorepo.sh <new dir>` builds a small
  monorepo with uncommitted changes to try it on, in worktree mode.
- **3-way is a different surface, not an option.** On a conflict review
  (`payload.conflict`, and `incoming`/`ancestor` on each side),
  `createDiffEditor` builds three plain editors in the host instead of a diff
  editor. Switching between 2-way and 3-way disposes one surface and builds
  the other **over the same models**, so unsaved edits and the save sha
  survive the switch. Each pane is full height, so the page scrolls all three
  together and there is no scroll syncing at all: `threeWayLayout.ts` lines
  them up. It matches each side against the resolution (`lineDiff.ts`, Myers),
  treats lines both sides carry into the resolution as sync points, and pads
  every stretch between two sync points to the tallest pane with hatched view
  zones. Note threads count towards the resolution's stretch, so the sides are
  padded to match them too (`noteZonesChanged`). Folding and word wrap are off
  in all three panes, because either would move lines out from under the
  others. The choice of view is remembered separately for conflict reviews,
  where it defaults to 3-way.
- **Monaco is a dependency, not an enhancement.** It is served only from the
  review server's own `monaco-editor` install at `/vs` (which is why served
  reviews work fully offline); `serve.ts` refuses to start without it. There
  is no cdn and no plain-text fallback renderer — a load failure renders as
  an error block in the diff's place, and a page opened without a server says
  its code rows need one. An **offline chip** appears in the header when the
  network goes (with note threads switching to "an agent will pick this up
  later") — notes always persisted server-side, so offline only changes the
  messaging, not the behaviour.
- Both themes via the artifact-design token pattern: `:root`, the
  `prefers-color-scheme` media query, and both `data-theme` overrides. Monaco
  is re-themed from both signals.
- The **tab icon is inlined** into the page as a data uri, from
  `src/favicon.png` - the same mark the header links to the game with. It has
  to be inlined rather than served: a built `review.html` opened straight from
  disk has no server to ask, and `serve.ts` answers `/favicon.ico` with a 204
  precisely so nothing goes looking.
- `<meta charset="utf-8">` is the first line the page is assembled from, and
  `build.ts` reads and writes utf-8 explicitly — without both, `file://` opens
  guess windows-1252 and every dash and arrow in the prose turns to mojibake.
- Served, each editor also carries Revert (restore the build-time content into
  the buffer, never straight to disk) and the header carries "Send notes to
  agent"; both are hidden when opened without a server, where there is
  nothing to write to.
- **Two settings make `.tsx` legible**, and without either the file fills with
  `'>' expected`: `jsx: JsxEmit.Preserve` in the typescript defaults' compiler
  options, and model URIs that carry the real path — TypeScript picks its
  script kind from the file extension, so an extensionless `inmemory://` uri
  parses every tag as a type assertion. The two sides need distinct uris.
- Adding a note is a **`+` in the gutter of the hovered line** (a decoration
  set from `onMouseMove`, opened from `onMouseDown` when the target type is
  `GUTTER_GLYPH_MARGIN`), because a keyboard shortcut alone is not
  discoverable. `alt-N` and the context menu still work.
- A note is a **thread**, not a string: `{line, messages: [{from, text}]}`,
  with the original single-`text` shape read as its first message. The zone
  shows the conversation and a Reply box; the agent's side arrives through
  `reply.ts`. **An agent's message is markdown**, rendered as GitHub would
  (`Markdown.tsx`, see *Markdown in the page*): sanitised html, never run.
  A link to a file of this page
  (`?review=…&commit=…&file=…`, which `reply.ts --edited` writes) reads that
  file in place, through `goToPlace` as "also edited in" does; held edits
  committed since fall back to the PR read whole. Any other link opens in a
  new tab, so following one never leaves the review, and only http(s), mailto, `#` and
  relative ones are links at all (`javascript:` and the like show as text);
  images only from http(s) or `data:image`. The reviewer's own messages show
  exactly as typed. Everything that reads notes must tolerate both shapes and a
  half-written file — a note file is written while it is being read.
- A note zone has two states: a textarea while it is being written or replied
  to, then the thread with Reply/Delete. Without that change of state, saving
  looks like it did nothing — the zone is torn down and rebuilt identically.
- **A review's chapters are server state.** `liveReviews.ts` holds each
  watched review's reading order as `reviews[id].chapters` (each chapter by
  its key, `src/liveReview.ts` `chapterKeysOf`: the commit it reads and its
  title) and `reviews[id].order`, set through `liveHub.setReview`, so one
  changed chapter is one diff op. It reads a review in from the built
  payload when a page first watches it (`liveHub.onWatching`), takes the
  payload again when the html's mtime moves, and reads the groups json
  (stat-polled each second) when it is written. After taking a build it
  reads the groups json once more regardless, since the build may have read
  an older one; read as the build had it, that changes nothing. The page
  takes them in through `src/followReview.ts` → `takeChapters` in
  `payload.ts`, and `selectCommit` keeps every chapter and file that didn't
  change as the object it was (`inView`, `filesById`), so memoized `Group`s
  and `Row`s redraw only for a change of their own.
- **A review's rows are server state too**, `reviews[id].rows`, each by its
  file key (`sideKey`): `{before, after, sha, added, removed}`, or the
  counts alone for a row the build carried no text for. `liveReviews.ts`
  reads them from the build, then each second, for every watched review,
  takes in what git and the disk say (`snapshots.fresh`): where the
  checkout is the review's, a row of the range or of what isn't committed
  whose file's sha moved on disk is read again (stat-cached, so a round
  where nothing moved costs a stat a file); where the checkout stops being
  the review's, those rows go back to the branch's content. The scope goes
  to `reviews[id].scope` (`gone`, `status`, and `live`: the files read
  into the last chapter, their rows read with them), the stops a page has
  read (`read-stop`) keep their rows as the commit bar's content ids say,
  and a save sets its row at once. Each row is set alone, so one file
  changing is one diff op. The page (`followReview.ts` `takeRow`) takes a
  changed row into `sides`/`stats` and into its open editor -
  `applyFromDisk` where it saves to disk, so through applyText, with the
  cursor and undo kept; an editor with unsaved edits saves them instead,
  merged with what changed - and says nothing: the row's change is the
  signal. A row held edits show over keeps them (`heldSync.ts`
  `takeUnderHeld`). That is how an edit you make in response to a note
  shows up without anyone reloading anything.
- Served, the page **polls nothing**: everything it follows comes over its one socket, and an agent's message shows in its thread, with no toast.
- `serve.ts` answers `/favicon.ico` with a 204: the browser asks unprompted,
  and a 404 would put an error in the console of every review for something
  the page never wanted.
- The write token is **stored beside the review and reused across restarts**.
  It exists only to stop another page in the browser posting to the port behind
  the reviewer's back; minting a fresh one per run would silently break every
  tab left open, and losing notes is far worse than the thing it guards.
- `do_POST` reads the request body **before** deciding anything, including
  auth. Refusing a request without draining it leaves its json in the socket,
  and the next request on that keep-alive connection is parsed starting halfway
  through it — which surfaces as a baffling `400 Bad request syntax` naming
  your own note text.
- Notes live in Monaco view zones. Four things about zones are easy to lose:
  they paint *below* the editor's text layer (so the note needs
  `position: relative; z-index`, or its buttons are unclickable); they need
  `suppressMouseDown: false` or the editor eats the mousedown first; monaco
  writes an inline `display` onto the zone's own dom node, so the note's
  layout has to live on a wrapper *inside* it; and monaco puts that node into
  the document on its own render frame rather than when the zone is added, so
  focusing the new note's box has to be retried across frames until it takes.
  A zone whose line is folded away in an unchanged region would be hidden
  with it, so every thread's zone sets `showInHiddenAreas`, and monaco draws
  it at the fold. `drawNotes` tells which threads' lines are folded
  (`getVisibleRanges`) and gives those the line they are on. It draws again
  when `onDidChangeHiddenAreas` changes that answer (scenario BP).
  Zone contents also sit inside an `aria-hidden` subtree, so the note UI is
  mouse/keyboard-driven and not reachable by role queries.
- The page adapts to `window.__reviewServer`, which only `serve.ts` injects
  (into the `<!--REVIEW_SERVER-->` marker). It gates the whole
  note-authoring/collaboration surface, not just Save/Revert/handoff: the
  gutter `+` glyph, the `alt-N`/context-menu action, and the view-zone note
  editors only wire up when it is present, so an opened-without-a-server page
  is fully read-only. Keep that marker in the template and keep both branches
  working — the same file serves both the shareable, standalone form and the
  working, served form.
