import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import { type ActionOutput, type ActionRun } from "../actionTypes.ts";
import { actionsStore, refreshActions } from "../actionsStore.ts";
import { loadingStore } from "../loading.ts";
import { whenSaid } from "../github.ts";
import { drawCharts, fillWithMarkdown, htmlOfMarkdown } from "../richMarkdown.ts";
import { useStore } from "../stores.ts";

/** an output's fold as the reader left it, across reloads and PRs - or the
    config's say, where they never touched it */
const foldKey = (output: ActionOutput): string => `guided-review:ci-open:${output.key}`;

const openAtFirst = (output: ActionOutput): boolean => {
  const kept = window.localStorage.getItem(foldKey(output));
  return kept === null ? output.open : kept === "1";
};

const conclusionMark: Record<string, string> = {
  success: "✓",
  failure: "✗",
  cancelled: "⊘",
  skipped: "⊘",
  timed_out: "✗",
  action_required: "!",
};

const runWords = (run: ActionRun): string => run.conclusion ?? run.status.replace("_", " ");

const Output = ({ output, headSha }: { output: ActionOutput; headSha: string | undefined }) => {
  const [open, setOpen] = useState(() => openAtFirst(output));
  const body = useRef<HTMLDivElement>(null);
  const html = useMemo(() => (output.markdown === undefined ? "" : htmlOfMarkdown(output.markdown)), [output.markdown]);
  const [refreshing, setRefreshing] = useState(false);

  // set by hand, and only when the output itself changes: a poll that brings
  // the same output again must leave its charts drawn and its own folds as
  // the reader left them
  useLayoutEffect(() => {
    if (body.current !== null) {
      fillWithMarkdown(body.current, html);
    }
  }, [html]);

  const { run, newer } = output;
  const ofHead = run === undefined || headSha === undefined || run.sha === headSha;
  return (
    <details
      class={`ci-output ${run?.conclusion === "success" ? "is-success" : run?.conclusion === "failure" ? "is-failure" : ""}`}
      open={open}
      onToggle={(event) => {
        const now = event.currentTarget.open;
        if (now !== open) {
          setOpen(now);
          window.localStorage.setItem(foldKey(output), now ? "1" : "0");
        }
        if (now && body.current !== null) {
          void drawCharts(body.current);
        }
      }}
    >
      <summary class="ci-head">
        <span class="gh-badge">Actions</span>
        <span class="ci-title">{output.title}</span>
        {run !== undefined && (
          <>
            <span class="ci-conclusion" title={runWords(run)}>
              {conclusionMark[run.conclusion ?? ""] ?? "…"}
            </span>
            <a
              class="ci-run"
              href={output.jobUrl ?? run.url}
              target="_blank"
              rel="noreferrer"
              title={`${output.workflow} run #${run.number}, ${runWords(run)} - on GitHub`}
              onClick={(event) => event.stopPropagation()}
            >
              run #{run.number} ↗
            </a>
            <span
              class={`ci-sha ${ofHead ? "" : "is-behind"}`}
              title={
                ofHead ?
                  `run on ${run.sha.slice(0, 7)}, the branch's head`
                : `run on ${run.sha.slice(0, 7)} - not ${(headSha ?? "").slice(0, 7)}, the branch's head here, which no run of it has finished on yet (or which isn't pushed)`
              }
            >
              of {run.sha.slice(0, 7)}
              {!ofHead && " - an earlier commit"}
            </span>
          </>
        )}
        {newer !== undefined && (
          <a
            class="ci-newer"
            href={newer.url}
            target="_blank"
            rel="noreferrer"
            title={`run #${newer.number}, of ${newer.sha.slice(0, 7)}, is ${newer.status.replace("_", " ")} - shown here once it finishes`}
            onClick={(event) => event.stopPropagation()}
          >
            a newer run is {newer.status === "queued" ? "queued" : "running"}
          </a>
        )}
        <span class="ci-when">{run === undefined ? "" : `finished ${whenSaid(run.at)}`}</span>
        <button
          type="button"
          class="ci-refresh"
          title="read it from GitHub again now"
          aria-label={`Read ${output.title} from GitHub again`}
          disabled={refreshing}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setRefreshing(true);
            void refreshActions().finally(() => setRefreshing(false));
          }}
        >
          ↻
        </button>
      </summary>
      {output.error !== undefined && <p class="ci-error">{output.error}</p>}
      <div class="ci-body" ref={body} />
    </details>
  );
};

/**
 * What the PR's CI said, at the top of it: each output the repo's
 * .guidedReview/config.json asks for, from the newest finished run on the
 * PR's branch, in a fold of its own - open until the reader folds it
 */
export const ActionOutputs = () => {
  const actions = useStore(actionsStore);
  const loading = useStore(loadingStore).actions;
  if (actions === undefined && loading) {
    // still coming: a placeholder, shown only if it is slow to (page.css)
    return (
      <section class="ci-outputs is-loading" aria-busy="true" aria-label="What the PR's CI said">
        <span class="ci-head">
          <span class="gh-badge">Actions</span>
          <span class="loading-spinner" aria-hidden="true" />
          <span class="ci-when">reading what CI said…</span>
        </span>
      </section>
    );
  }
  if (actions === undefined || (actions.outputs.length === 0 && actions.error === undefined)) {
    return null;
  }
  return (
    <section class="ci-outputs" aria-label="What the PR's CI said">
      {actions.error !== undefined && <p class="ci-error">{actions.error}</p>}
      {actions.outputs.map((output) => (
        <Output key={output.key} output={output} headSha={actions.headSha} />
      ))}
    </section>
  );
};
