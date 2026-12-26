import { useEffect, useRef, useState } from "preact/hooks";

import {
  createDiffEditor,
  type DiffEditorControls,
  type EditorStatus,
} from "../createDiffEditor.tsx";
import { diffViewStore } from "../diffView.ts";
import { showAnyway, wasShownAnyway } from "../largeFiles.ts";
import { loadMonaco } from "../monacoLoader.ts";
import { saveTargetOf } from "../editTarget.ts";
import { activeReview, commits, conflict, payload, server, sides } from "../payload.ts";
import { type SideRef, type SideRefs, stagedRef, uncommittedRef, workingRef } from "../ReviewPayload.ts";

/** a side as git names it, with its commit unless the name already is one */
const refLabel = ({ name, sha }: SideRef): string =>
  sha === "" || sha.startsWith(name) ? name : `${name} (${sha.slice(0, 7)})`;

/** what this row's diff is between: the review's own range, or its commit's */
const refsOf = (commit: string | undefined): SideRefs | undefined =>
  commit === undefined ? payload.refs : commits.find((candidate) => candidate.sha === commit)?.refs;
import { payloadVersionStore, useStore } from "../stores.ts";

/** what each 3-way colour means, in the order they're worth checking */
const threeWayKey = [
  ["resolver", "the resolver's own line - in neither side"],
  ["dropped", "a side's own change, left out of the resolution"],
  ["fromIncoming", "carried from incoming"],
  ["fromCurrent", "carried from current"],
  ["removed", "an ancestor line the other side removed"],
] as const;

/** a side that had the file at another path says where - the file was
    moved, and the pane shows it from there */
const MovedFrom = ({ path }: { path: string | undefined }) =>
  path === undefined ? null : (
    <span class="tw-moved" title={`on this side the file is at ${path}`}>
      at <code>{path}</code>
    </span>
  );

/** the three panes' headings and the key to their colours */
const ThreeWayHead = ({ fileKey }: { fileKey: string }) => {
  const side = sides[fileKey];
  if (conflict === undefined) {
    return null;
  }
  return (
    <>
      <div class="three-way-head">
        <span title={conflict.current.detail}>
          <strong>Current</strong> <code>{conflict.current.label}</code>{" "}
          <MovedFrom path={side?.currentPath} />
        </span>
        <span>
          <strong>Resolution</strong>
        </span>
        <span title={conflict.incoming.detail}>
          <strong>Incoming</strong> <code>{conflict.incoming.label}</code>{" "}
          <MovedFrom path={side?.incomingPath} />
        </span>
      </div>
      <p class="three-way-key">
        {threeWayKey.map(([mark, meaning]) => (
          <span key={mark}>
            <span class={`tw-swatch tw-${mark}`} aria-hidden="true" />
            {meaning}
          </span>
        ))}
      </p>
    </>
  );
};

export type MonacoDiffProps = {
  path: string;
  /** where this row's before/after lives - the path, or the path in a commit */
  fileKey: string;
  /** the commit being read, where the review is read commit by commit: its
      diff is history, so nothing here writes back to disk */
  commit?: string;
  fileStatus: string;
  setCounts: (counts: [number, number]) => void;
};

export const MonacoDiff = ({
  path,
  fileKey,
  commit,
  fileStatus,
  setCounts,
}: MonacoDiffProps) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const controls = useRef<DiffEditorControls | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<EditorStatus>({ kind: "", text: "" });
  const threeWay =
    useStore(diffViewStore) === "threeWay" && sides[fileKey]?.incoming !== undefined;
  // a file too long to embed, until the reader asks for it anyway
  const [embedded, setEmbedded] = useState(sides[fileKey] !== undefined);
  const [fetching, setFetching] = useState(false);
  const payloadVersion = useStore(payloadVersionStore);

  const fetchAnyway = async (): Promise<void> => {
    setFetching(true);
    const ok = await showAnyway(path, fileKey, commit);
    setFetching(false);
    if (ok) {
      setEmbedded(true);
    }
  };

  // a rebuild leaves a too-long file out again: one already asked for is
  // fetched again, rather than the diff vanishing from under the reader
  useEffect(() => {
    if (sides[fileKey] === undefined && wasShownAnyway(fileKey)) {
      void showAnyway(path, fileKey, commit).then((ok) => ok && setEmbedded(true));
    }
  }, [payloadVersion]);

  useEffect(() => {
    if (!embedded || sides[fileKey] === undefined) {
      return;
    }
    let live = true;
    loadMonaco()
      .then((monaco) => {
        const host = hostRef.current;
        if (!live || host === null) {
          return;
        }
        controls.current = createDiffEditor(monaco, host, path, fileKey, commit, fileStatus, {
          setCounts,
          setDirty,
          setStatus,
        });
      })
      .catch((error: Error) => {
        // monaco is a dependency, not an enhancement - failing to get it is a
        // failure to show, not a mode to degrade into
        if (live) {
          setLoadError(error.message);
        }
      });
    return () => {
      live = false;
      controls.current?.dispose();
      controls.current = undefined;
    };
    // the status is told to the editor below rather than rebuilding it: a
    // file whose status changes keeps its editor, cursor, undo and all. So
    // is the row's commit being rewritten: the row is the same one (its id
    // is the commit's first name, rewrites.ts), reading what it became
  }, [path, setCounts, embedded]);
  useEffect(() => {
    controls.current?.restatus(fileStatus);
  }, [fileStatus]);
  useEffect(() => {
    controls.current?.rekey(fileKey, commit);
  }, [fileKey, commit]);

  if (!embedded) {
    return (
      <p class="diff-missing">
        {server === undefined ?
          <>
            not embedded — longer than <code>--max-side-lines</code> when this
            review was built; serve the review to show it here, or read the
            file in the tree itself
          </>
        : <>
            not embedded — longer than <code>--max-side-lines</code> when this
            review was built, so it isn't loaded until asked for.{" "}
            <button type="button" class="show-anyway" disabled={fetching} onClick={() => void fetchAnyway()}>
              {fetching ? "Loading…" : "Show anyway"}
            </button>
          </>
        }
      </p>
    );
  }

  if (loadError !== undefined) {
    return <p class="diff-error">code diff unavailable: {loadError}</p>;
  }

  // a commit's diff is history, but any PR's commit can take edits: they are
  // held for that PR, to be committed or amended from the commit bar
  const target = saveTargetOf(commit);
  const editable = target !== undefined;
  const historical = commit !== undefined && commit !== uncommittedRef && commit !== workingRef;

  // said over every diff, so a review of anything but what the reader thinks
  // it is - another branch, a stale or made-up commit - is plain to see
  const refs = refsOf(commit);
  const followsDisk = target?.kind === "disk" && refs?.after.name !== "working tree";

  return (
    <>
      {threeWay && <ThreeWayHead fileKey={fileKey} />}
      {!threeWay && refs !== undefined && (
        <p class="diff-refs" title={`${refs.before.sha || refs.before.name} → ${refs.after.sha || refs.after.name}`}>
          diff <code>{refLabel(refs.before)}</code> → <code>{refLabel(refs.after)}</code>
          {followsDisk && <span class="diff-refs-disk"> + working tree</span>}
        </p>
      )}
      <div class="diff-monaco" ref={hostRef} />
      <div class="editor-bar">
        <span class="hint">
          {server === undefined ?
            "read-only — serve this review to edit and leave notes"
          : commit === stagedRef ?
            "read-only — this is what's staged; edit it under working, or in all"
          : target?.kind === "held" ?
            `editable — edits go into the PR's review edits commit${target.row === "held" ? "" : historical ? ", after this commit" : ", after its last commit"}; commit or amend them from the commit bar`
          : historical ?
            "read-only — this is the file as that commit had it; notes still work"
          : editable ?
            "editable — hover a line and click + to add a note"
          : activeReview.aggregate === true ?
            "read-only — reading every PR at once; edit it in one PR, or one commit"
          : `read-only — ${server.readOnlyReason ?? "the served checkout isn't this review's branch"}; notes still work`
          }
        </span>
        <span class={status.kind}>{status.text}</span>
        {editable && (
          <button
            type="button"
            class="save revert"
            title="back to the content this review was built from"
            onClick={() => controls.current?.revert()}
          >
            Revert
          </button>
        )}
        {editable && (
          <button
            type="button"
            class="save"
            disabled={!dirty}
            onClick={() => controls.current?.save()}
          >
            Save
          </button>
        )}
      </div>
    </>
  );
};
