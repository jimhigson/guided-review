import { useState } from "preact/hooks";

import { githubStore, sayOnGithub, whenSaid } from "../github.ts";
import { loadingStore } from "../loading.ts";
import { type GithubCheck } from "../githubTypes.ts";
import { useStore } from "../stores.ts";
import { Markdown } from "./Markdown.tsx";

const verdictWords: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "asked for changes",
  COMMENTED: "commented",
  DISMISSED: "review dismissed",
};

const checkName = (check: GithubCheck): string =>
  check.workflow === undefined || check.workflow === check.name ? check.name : `${check.workflow} / ${check.name}`;

const checkMark: Record<GithubCheck["state"], string> = { pass: "✓", fail: "✗", pending: "◌", skipped: "⊘" };

/** the PR's checks, counted the way they matter: required ones that passed
    and failed, then the rest - dimmed, since none of them stops a merge -
    failed and passed, then any still running. Only the counts that aren't
    nothing; each says which checks it counts when hovered */
const checkGroups = (checks: GithubCheck[]) =>
  [
    { kind: "is-pass is-required", words: "required checks passed", mark: "✓", of: checks.filter((check) => check.required && check.state === "pass") },
    { kind: "is-fail is-required", words: "required checks failed", mark: "✗", of: checks.filter((check) => check.required && check.state === "fail") },
    { kind: "is-fail", words: "checks not required failed", mark: "✗", of: checks.filter((check) => !check.required && check.state === "fail") },
    { kind: "is-pass", words: "checks not required passed", mark: "✓", of: checks.filter((check) => !check.required && check.state === "pass") },
    { kind: "is-pending", words: "checks still running", mark: "◌", of: checks.filter((check) => check.state === "pending") },
  ].filter((group) => group.of.length > 0);

const CheckCounts = ({ checks, total }: { checks: GithubCheck[]; total: number | undefined }) => {
  const groups = checkGroups(checks);
  if (groups.length === 0) {
    return null;
  }
  return (
    <span class="pr-checks" aria-label="checks">
      {groups.map((group) => (
        <span
          key={group.kind}
          class={`check-count ${group.kind}`}
          title={`${group.of.length} ${group.words}:\n${group.of.map(checkName).join("\n")}${
            total === undefined ? "" : `\n(${checks.length} of the head commit's ${total} checks read)`
          }`}
        >
          {group.mark} {group.of.length}
        </span>
      ))}
    </span>
  );
};

/** every check, failing first, each a link to its run */
const checkOrder: Record<string, number> = { fail: 0, pending: 1, pass: 2, skipped: 3 };

const CheckList = ({ checks }: { checks: GithubCheck[] }) => (
  <div class="pr-check-list">
    {[...checks]
      .sort((a, b) => (checkOrder[a.state] ?? 9) - (checkOrder[b.state] ?? 9) || Number(b.required) - Number(a.required))
      .map((check, index) => (
        <a
          key={index}
          class={`check-chip is-${check.state} ${check.required ? "is-required" : ""}`}
          href={check.url === "" ? undefined : check.url}
          target="_blank"
          rel="noreferrer"
          title={`${checkName(check)} - ${check.state === "pending" ? "still running" : check.state}${check.required ? ", required" : ""}`}
        >
          {checkMark[check.state]} {checkName(check)}
          {check.required && <span class="check-required">required</span>}
        </a>
      ))}
  </div>
);

/**
 * what the PR itself says: its checks - counted along the strip, listed in
 * it - its reviews' verdicts and the conversation on it, with a box to
 * answer. Inline threads are not here - they belong on their
 * line, where the code they are about is.
 */
export const PrConversation = () => {
  const github = useStore(githubStore);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [open, setOpen] = useState(false);
  const loading = useStore(loadingStore).github;

  if (github === undefined) {
    // still coming: a placeholder, shown only if it is slow to (page.css)
    return loading ?
        <section class="pr-talk is-loading" aria-busy="true">
          <span class="pr-talk-toggle">
            <span class="gh-badge">GitHub</span>
            <span class="loading-spinner" aria-hidden="true" />
            <span class="pr-talk-when">reading the PR…</span>
          </span>
        </section>
      : null;
  }

  const unresolved = github.threads.filter((thread) => !thread.resolved).length;
  const resolved = github.threads.length - unresolved;
  const say = async () => {
    setSending(true);
    const posted = await sayOnGithub(undefined, draft);
    setSending(false);
    if (posted) {
      setDraft("");
    }
  };

  return (
    <section class="pr-talk">
      <button
        type="button"
        class="pr-talk-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span class="gh-badge">GitHub</span>
        <a
          class="pr-talk-number"
          href={github.url}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => event.stopPropagation()}
        >
          #{github.pr} ↗
        </a>
        <span class="pr-talk-counts">
          {unresolved} unresolved {unresolved === 1 ? "thread" : "threads"}
          {resolved > 0 && ` (${resolved} resolved)`},{" "}
          {github.conversation.length} {github.conversation.length === 1 ? "comment" : "comments"},{" "}
          {github.verdicts.length} {github.verdicts.length === 1 ? "review" : "reviews"}
        </span>
        {github.checks !== undefined && <CheckCounts checks={github.checks} total={github.checksTotal} />}
        <span class="pr-talk-when">read {whenSaid(github.fetchedAt)}</span>
      </button>

      {open && (
        <div class="pr-talk-body">
          {github.checks !== undefined && github.checks.length > 0 && <CheckList checks={github.checks} />}
          {github.verdicts.map((verdict, index) => (
            <div class="gh-comment" key={`v${index}`}>
              <span class="gh-author">{verdict.author}</span>
              <span class={`gh-verdict verdict-${verdict.state}`}>
                {verdictWords[verdict.state] ?? verdict.state.toLowerCase()}
              </span>
              <span class="gh-when">{whenSaid(verdict.createdAt)}</span>
              {verdict.body !== "" && <Markdown text={verdict.body} className="gh-body" />}
            </div>
          ))}
          {github.conversation.map((comment, index) => (
            <div class="gh-comment" key={`c${index}`}>
              <span class="gh-author">{comment.author}</span>
              <span class="gh-when">{whenSaid(comment.createdAt)}</span>
              <Markdown text={comment.body} className="gh-body" />
            </div>
          ))}
          <div class="gh-reply">
            <textarea
              rows={2}
              placeholder="Comment on the PR…"
              value={draft}
              disabled={sending}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
            <button
              type="button"
              class="save"
              disabled={sending || draft.trim() === ""}
              onClick={say}
            >
              {sending ? "Posting…" : "Comment"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
