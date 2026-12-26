import { useState } from "preact/hooks";

import { amendHeld, busyKeyOf, commitHeld, discardHeld, heldBusyStore } from "../heldActions.ts";
import { holdsHere } from "../payload.ts";
import { type HeldEdits, heldKey } from "../ReviewPayload.ts";
import { identitiesOf } from "../rewrites.ts";
import { selectCommitAndRemount } from "../reviewSwitch.ts";
import { useStore } from "../stores.ts";
import { BusyButton } from "./BusyButton.tsx";

const files = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

const HeldRow = ({ held, many }: { held: HeldEdits; many: boolean }) => {
  const [message, setMessage] = useState("");
  const busy = useStore(heldBusyStore);
  const count = held.files.length;
  const on = many ? <> on <code>{held.branch}</code></> : null;
  const runningHere = (doing: string): boolean => busy === busyKeyOf(doing, held.branch, held.anchor);
  // another of these is under way: this waits for it, rather than racing it
  const waiting = busy !== undefined;
  const discard = (
    <BusyButton
      class="held-action is-quiet"
      title="Throw these edits away. A backup is kept, under refs/guided-review/backup/, in case."
      busy={runningHere("discard")}
      disabled={waiting}
      onClick={() => discardHeld(held.branch, held.anchor)}
    >
      Discard
    </BusyButton>
  );
  if (held.stranded !== undefined) {
    const { clash, rewrittenAs } = held.stranded;
    const when =
      held.madeAt === undefined ? "" : ` from ${new Date(held.madeAt * 1_000).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
    // one line: what they are, and the two things to do. Which files clash
    // is there on hover, for whoever wants it
    return (
      <div class="held-row is-stranded" data-anchor={held.anchor}>
        <span
          class="held-what"
          title={clash.length > 0 ? `The new version changes the same lines in: ${clash.join(", ")}` : undefined}
        >
          {rewrittenAs === undefined ?
            <>Edits{when} to a commit no longer in this PR ({files(count)}){on}</>
          : <>
              Edits{when} to an older version of <code title={held.subject}>{held.short}</code> don't fit the new one ({files(count)}){on}
            </>
          }
        </span>
        <button
          type="button"
          class="held-action"
          title="Read them, as they changed the version they were made on"
          disabled={waiting}
          onClick={() => selectCommitAndRemount(heldKey(held.branch, held.anchor))}
        >
          Show
        </button>
        {discard}
      </div>
    );
  }
  const commit = () => commitHeld(held.branch, held.anchor, message);
  return (
    <div class="held-row" data-anchor={held.anchor}>
      <span class="held-what">
        Your edits on <code title={held.subject}>{held.short}</code>, {files(count)}, not committed yet{on}
      </span>
      <input
        class="held-message"
        type="text"
        placeholder="commit message"
        aria-label={`Message for a new commit of your edits on ${held.short}`}
        value={message}
        disabled={waiting}
        onInput={(event) => setMessage(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && message.trim() !== "" && !waiting) {
            void commit();
          }
        }}
      />
      <BusyButton
        class="held-action"
        disabled={message.trim() === "" || waiting}
        busy={runningHere("commit")}
        title={
          message.trim() === "" ?
            "Type a commit message first"
          : `A new commit after ${held.short}, with the PR's later commits replayed on top of it`
        }
        onClick={commit}
      >
        New commit
      </BusyButton>
      <BusyButton
        class="held-action"
        busy={runningHere("amend")}
        disabled={waiting}
        title={`Fold the edits into ${held.short} "${held.subject}", with the PR's later commits replayed on top of it`}
        onClick={() => amendHeld(held.branch, held.anchor)}
      >
        Amend into {held.short}
      </BusyButton>
      {discard}
    </div>
  );
};

/**
 * under the commit bar, while any PR here has review edits: one row for each
 * commit edited at, saying what is there, with the ways to make it a commit
 * - a new one after that commit, or amended into it - or to throw it away
 */
export const HeldBar = () => {
  const here = holdsHere();
  if (here.length === 0) {
    return null;
  }
  const branches = new Set(here.map((held) => held.branch));
  // by identity: edits carried onto a rewritten commit are the same row, a
  // commit message half typed in it and all
  const named = identitiesOf(here.map((held) => heldKey(held.branch, held.anchor)));
  return (
    <div class="held-bar" aria-label="Review edits">
      {here.map((held) => (
        <HeldRow key={named.get(heldKey(held.branch, held.anchor))} held={held} many={branches.size > 1} />
      ))}
    </div>
  );
};
