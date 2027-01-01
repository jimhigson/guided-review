/* one file's monaco diff editor and everything hung off it: saving back to the
   working tree, and the note zones. Imperative by nature - monaco owns this dom
   - and reports back through the setters it is given.

   The models (and so unsaved edits, and the sha a save is checked against)
   outlive the editing surface: switching between a 2-way and a 3-way view
   swaps the surface over the same models, rather than rebuilding the file from
   the content the review was built with. */

import { render } from "preact";

import { GithubThread } from "./components/GithubThread.tsx";
import { MovedLabel } from "./components/MovedLabel.tsx";
import { focusNoteOnLine, NoteZone } from "./components/NoteZone.tsx";
import { type DiffView, diffViewStore, showsBothSides } from "./diffView.ts";
import { githubStore } from "./github.ts";
import { threadsOnLine } from "./githubTypes.ts";
import { act } from "./live.ts";
import { notifyDiskConflict } from "./diskConflict.ts";
import { type FileFromDisk, liveEditors } from "./liveEditors.ts";
import {
  type MonacoApi,
  type MonacoCodeEditor,
  type MonacoDecoration,
  type MonacoDisposable,
  type MonacoTextModel,
  type MonacoViewZone,
} from "./monacoApi.ts";
import { applyText } from "./applyText.ts";
import { languageFor } from "./monacoLoader.ts";
import { movedRunsOf } from "./movedCode.ts";
import { notesFor } from "./notes.ts";
import { changeIdOf, lineRuns, sinceTicked } from "./sinceTicked.ts";
import { changedSinceRead, markOf, tickedSidesOf } from "./ticks.ts";
import { type SaveTarget, saveTargetOf } from "./editTarget.ts";
import { reviewId, server, sides } from "./payload.ts";
import { type MovedRun } from "./ReviewPayload.ts";
import { toast } from "./stores.ts";
import { type LineMark, threeWayLayouter, type Zone } from "./threeWayLayout.ts";

export type EditorStatus = { kind: string; text: string };

export type DiffEditorSetters = {
  setCounts: (counts: [number, number]) => void;
  setDirty: (dirty: boolean) => void;
  setStatus: (status: EditorStatus) => void;
};

export type DiffEditorControls = {
  dispose: () => void;
  revert: () => void;
  save: () => Promise<void>;
  /** the file's status changed under it (a rebase: added, then modified) -
      the same editor, built again over the same models only if it needs a
      different kind of surface */
  restatus: (next: string) => void;
  /** the commit this row reads was rewritten - amended, rebased, its review
      edits committed - and the row reads what it became: the same editor,
      its cursor, undo and any unsaved edit, under the new key */
  rekey: (nextKey: string, nextCommit: string | undefined) => void;
};

/** side by side has to be asked for twice: monaco drops back to the inline view
    on its own below a width these editors are usually under */
const sideBySideOptions = (view: DiffView) => ({
  renderSideBySide: showsBothSides(view),
  useInlineViewWhenSpaceIsLimited: false,
});

/** the editing surface itself, and what differs about wiring it up: a diff
    editor for a changed file, a plain one for a new file, three panes for a
    conflict - nothing else in createDiffEditor below this point needs to know
    which it got */
/** moves the cursor to a line, which unfolds the unchanged stretch hiding it -
    from the line before first, so it is a move even with the cursor there */
const unfoldLine = (editor: MonacoCodeEditor, line: number, lineCount: number): void => {
  if (editor.getPosition().lineNumber === line) {
    editor.setPosition({ lineNumber: line === 1 ? Math.min(2, lineCount) : line - 1, column: 1 });
  }
  editor.setPosition({ lineNumber: line, column: 1 });
};

type EditorHandle = {
  /** the editor showing the file as it will be saved - the one notes live in */
  modifiedEditor: MonacoCodeEditor;
  /** the editor showing the file as it was, where the surface has one */
  originalEditor?: MonacoCodeEditor;
  layout: () => void;
  dispose: () => void;
  /** whether the reader can type into it - an option of the surface, so
      changing it keeps the editor, its cursor, scroll and note boxes */
  setEditable: (on: boolean) => void;
  /** how tall the surface's content is, for sizing the host to fit it */
  contentHeight: () => number;
  /** wired once fitToContent exists; returns how to stop watching on dispose */
  startSizing: (fitToContent: () => void) => () => void;
  /** the note zones now in the modified editor - a 3-way view pads its other
      panes to keep them level with them */
  noteZonesChanged?: (zones: Zone[]) => void;
};

type EditorKind = "plain" | "diff" | "threeWay";

const lineHeight = 18;

const buildDiffEditorHandle = (
  monaco: MonacoApi,
  host: HTMLElement,
  original: MonacoTextModel,
  modified: MonacoTextModel,
  editable: boolean,
): EditorHandle => {
  const editor = monaco.editor.createDiffEditor(host, {
    readOnly: !editable,
    originalEditable: false,
    ...sideBySideOptions(diffViewStore.get()),
    automaticLayout: true,
    glyphMargin: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderOverviewRuler: false,
    fontSize: 12,
    lineHeight,
    // unchanged stretches collapse to a foldable band, which is the whole
    // reason for using an editor over a static patch
    hideUnchangedRegions: {
      enabled: true,
      contextLineCount: 3,
      minimumLineCount: 4,
    },
    // let the page keep scrolling when the pointer crosses an editor
    scrollbar: { alwaysConsumeMouseWheel: false },
    // monaco's per-change gutter menu lays its items out from the last diff,
    // so a file cut shorter (Revert, a held edit arriving) asks it for lines
    // that are gone and it throws "Illegal value for lineNumber". The page's
    // own gutter is for notes
    renderGutterMenu: false,
  });
  editor.setModel({ original, modified });

  return {
    modifiedEditor: editor.getModifiedEditor(),
    originalEditor: editor.getOriginalEditor(),
    layout: () => editor.layout(),
    dispose: () => editor.dispose(),
    setEditable: (on) => editor.updateOptions({ readOnly: !on }),
    // either side can be the taller: side by side, each pads itself to line
    // up with the other, but inline the deleted lines live in the modified
    // editor alone
    contentHeight: () =>
      Math.max(editor.getModifiedEditor().getContentHeight(), editor.getOriginalEditor().getContentHeight()),
    startSizing: (fitToContent) => {
      const diffUpdates = editor.onDidUpdateDiff(fitToContent);
      // unfolding an unchanged stretch - or folding it again - changes how
      // tall the content is without changing the diff, so it has to be
      // watched for itself, or the editor keeps its folded height and
      // scrolls the whole file inside it
      const sizing = [editor.getModifiedEditor(), editor.getOriginalEditor()].map((side) =>
        side.onDidContentSizeChange(fitToContent),
      );
      // one choice drives every editor on the page, including the ones already built
      const stopFollowing = diffViewStore.subscribe(() => {
        editor.updateOptions(sideBySideOptions(diffViewStore.get()));
        fitToContent();
      });
      return () => {
        diffUpdates.dispose();
        for (const watch of sizing) {
          watch.dispose();
        }
        stopFollowing();
      };
    },
  };
};

/** a new file has no "before" worth diffing against - an all-green diff says
    nothing a plain editor on its content doesn't say more plainly */
const buildPlainEditorHandle = (
  monaco: MonacoApi,
  host: HTMLElement,
  modified: MonacoTextModel,
  editable: boolean,
): EditorHandle => {
  const modifiedEditor = monaco.editor.create(host, {
    readOnly: !editable,
    automaticLayout: true,
    glyphMargin: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderOverviewRuler: false,
    fontSize: 12,
    lineHeight,
    scrollbar: { alwaysConsumeMouseWheel: false },
  });
  modifiedEditor.setModel(modified);

  return {
    modifiedEditor,
    layout: () => modifiedEditor.layout(),
    dispose: () => modifiedEditor.dispose(),
    setEditable: (on) => modifiedEditor.updateOptions({ readOnly: !on }),
    contentHeight: () => modifiedEditor.getContentHeight(),
    startSizing: (fitToContent) => {
      const sizing = modifiedEditor.onDidContentSizeChange(fitToContent);
      return () => sizing.dispose();
    },
  };
};

const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/);

/** how often, at most, the 3-way view re-lines-up while the resolution is typed into */
const realignDelayMs = 150;

/**
 * current | resolution | incoming, as three plain editors side by side.
 * Every pane is as tall as its content - the page scrolls, never a pane - so
 * lining them up is the whole of keeping them in step: once each stretch
 * between shared lines is padded to the same height, they scroll as one
 * because they are one piece of the page. Folding and wrapping are off in all
 * three, as either would move one pane's lines out from under the others.
 */
const buildThreeWayHandle = (
  monaco: MonacoApi,
  host: HTMLElement,
  models: { current: MonacoTextModel; resolution: MonacoTextModel; incoming: MonacoTextModel },
  ancestor: string,
  editable: boolean,
): EditorHandle => {
  host.classList.add("three-way");
  const paneEditor = (name: string, model: MonacoTextModel, readOnly: boolean): MonacoCodeEditor => {
    const pane = document.createElement("div");
    pane.className = `three-way-pane three-way-${name}`;
    host.append(pane);
    const editor = monaco.editor.create(pane, {
      readOnly,
      automaticLayout: true,
      // the resolution's margin carries the note "+"; the sides take no notes
      glyphMargin: model === models.resolution,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderOverviewRuler: false,
      fontSize: 12,
      lineHeight,
      scrollbar: { alwaysConsumeMouseWheel: false },
      folding: false,
      wordWrap: "off",
    });
    editor.setModel(model);
    return editor;
  };
  const panes = [
    paneEditor("current", models.current, true),
    paneEditor("resolution", models.resolution, !editable),
    paneEditor("incoming", models.incoming, true),
  ] as const;
  const [, resolutionEditor] = panes;

  const layOut = threeWayLayouter(
    models.current.getLinesContent(),
    models.incoming.getLinesContent(),
    linesOf(ancestor),
    lineHeight,
  );
  const padIds: string[][] = [[], [], []];
  const markings = panes.map((editor) => editor.createDecorationsCollection([]));
  let noteZones: Zone[] = [];

  const realign = (): void => {
    const layout = layOut(models.resolution.getLinesContent(), noteZones);
    [layout.current, layout.resolution, layout.incoming].forEach((pane, index) => {
      panes[index]?.changeViewZones((accessor) => {
        for (const id of padIds[index] ?? []) {
          accessor.removeZone(id);
        }
        padIds[index] = pane.pads.map((pad) => {
          const domNode = document.createElement("div");
          domNode.className = "three-way-pad";
          return accessor.addZone({ ...pad, suppressMouseDown: true, domNode });
        });
      });
      markings[index]?.set(
        (Object.entries(pane.marks) as [LineMark, number[]][]).flatMap(([mark, lines]) =>
          lines.map((line) => ({
            range: new monaco.Range(line, 1, line, 1),
            options: {
              isWholeLine: true,
              className: `tw-line tw-${mark}`,
              linesDecorationsClassName: `tw-edge tw-edge-${mark}`,
            },
          })),
        ),
      );
    });
  };

  let realignTimer: ReturnType<typeof setTimeout> | undefined;
  const edits = models.resolution.onDidChangeContent(() => {
    clearTimeout(realignTimer);
    realignTimer = setTimeout(realign, realignDelayMs);
  });
  realign();

  return {
    modifiedEditor: resolutionEditor,
    layout: () => {
      for (const editor of panes) {
        editor.layout();
      }
    },
    setEditable: (on) => resolutionEditor.updateOptions({ readOnly: !on }),
    dispose: () => {
      clearTimeout(realignTimer);
      edits.dispose();
      for (const editor of panes) {
        editor.dispose();
      }
      host.classList.remove("three-way");
    },
    contentHeight: () => Math.max(...panes.map((editor) => editor.getContentHeight())),
    startSizing: (fitToContent) => {
      const sizing = panes.map((editor) => editor.onDidContentSizeChange(fitToContent));
      return () => {
        for (const watch of sizing) {
          watch.dispose();
        }
      };
    },
    noteZonesChanged: (zones) => {
      noteZones = zones;
      realign();
    },
  };
};

/** an edit whose editor went away before it was saved - its row unmounted
    under it. Sent as it goes, and kept here until it lands: an editor made
    again for the same row starts from it, unsaved, so nothing typed is lost */
type LeftUnsaved = { text: string; sha: string; base: string; unanswered: string[] };
const leftUnsaved = new Map<string, LeftUnsaved>();

type SaveAnswer =
  | { sha: string; added: number; removed: number; merged?: string; clash?: undefined; error?: undefined }
  | { clash: { current: string; sha: string }; error?: undefined }
  | { error?: string; clash?: undefined };

/** how a save was answered: undefined where the server didn't answer */
type Answered = { ok: boolean; status: number } | undefined;

/** one save, to disk or into the PR's review edits at the commit a row reads
    - those over the page's socket: what they change comes back as the
    server's state (heldSync.ts) */
const sendSave = async (
  target: SaveTarget,
  path: string,
  edit: { content: string; sha: string; base: string },
): Promise<{ response: Answered; result: SaveAnswer | undefined }> => {
  if (target.kind === "held") {
    const done = await act("held/save", { commit: target.commit, row: target.row, path, ...edit });
    return done.status === 0 ?
        { response: undefined, result: undefined }
      : { response: { ok: done.status >= 200 && done.status < 300, status: done.status }, result: done.result as SaveAnswer | undefined };
  }
  const response = await fetch(`/save?review=${encodeURIComponent(reviewId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review-Token": server?.token ?? "" },
    body: JSON.stringify({ path, ...edit }),
  }).catch(() => undefined);
  const result = (await response?.json().catch(() => undefined)) as SaveAnswer | undefined;
  return { response: response === undefined ? undefined : { ok: response.ok, status: response.status }, result };
};

/** the left edit sent, and on until the server answers; what lands is what
    the row starts from next */
const saveLeft = async (fileKey: string, target: SaveTarget, path: string, left: LeftUnsaved): Promise<void> => {
  if (!left.unanswered.includes(left.text)) {
    left.unanswered.push(left.text);
  }
  const { response, result } = await sendSave(target, path, { content: left.text, sha: left.sha, base: left.base });
  if (leftUnsaved.get(fileKey) !== left) {
    // an editor for the row took it up again: its own saves carry on from here
    return;
  }
  if (result?.clash !== undefined && left.unanswered.includes(result.clash.current)) {
    // what's there is this edit's own earlier save, whose answer was lost
    left.sha = result.clash.sha;
    left.base = result.clash.current;
    left.unanswered = [];
    void saveLeft(fileKey, target, path, left);
    return;
  }
  if (response !== undefined) {
    left.unanswered = left.unanswered.filter((text) => text !== left.text);
  }
  if (response?.ok === true && result !== undefined && "sha" in result) {
    leftUnsaved.delete(fileKey);
    const now = sides[fileKey];
    // review edits' rows are laid over by heldSync.ts, which keeps what they
    // were under them: only a row saving to disk takes the saved text in
    if (now !== undefined && target.kind !== "held") {
      sides[fileKey] = { ...now, after: result.merged ?? left.text, sha: result.sha };
    }
    return;
  }
  if (response === undefined) {
    setTimeout(() => void saveLeft(fileKey, target, path, left), 3_000);
    return;
  }
  toast(`${path} isn't saved yet: ${result?.clash === undefined ? result?.error ?? `the review server answered ${response.status}` : "a change made since edits the same lines"}. Your edit is kept - open the file to save it.`, "warn");
};

export const createDiffEditor = (
  monaco: MonacoApi,
  host: HTMLElement,
  path: string,
  /** where this row's sides live: the path, or the path within a commit */
  fileKey: string,
  /** the commit being read, when the review is read commit by commit */
  commit: string | undefined,
  fileStatus: string,
  { setCounts, setDirty, setStatus }: DiffEditorSetters,
): DiffEditorControls => {
  const first = sides[fileKey];
  if (first === undefined) {
    throw new Error(`${path} has no before/after sides to diff`);
  }
  let side = first;
  const language = languageFor(path);
  // the served checkout's own rows save to disk; any other PR's rows save into
  // that PR's held edits on the server - see editTarget.ts
  // where it is saved can change under it - the checkout moving - see retarget
  let target = saveTargetOf(commit);
  let editable = target !== undefined;

  // the model's uri decides the typescript worker's script kind, so it has to
  // carry the real extension - an extensionless uri parses .tsx as .ts
  const modelFor = (content: string, which: string): MonacoTextModel =>
    monaco.editor.createModel(
      content,
      language,
      monaco.Uri.parse(`inmemory://review/${which}/${fileKey}`),
    );
  // an edit left unsaved by an editor of this row that went away: taken up
  const left = target === undefined ? undefined : leftUnsaved.get(fileKey);
  leftUnsaved.delete(fileKey);
  const modified = modelFor(left?.text ?? side.after, "modified");
  // made when a surface first needs them, then kept for the next one
  const otherModels = new Map<string, MonacoTextModel>();
  const otherModel = (content: string, which: string): MonacoTextModel => {
    const existing = otherModels.get(which);
    if (existing !== undefined) {
      return existing;
    }
    const model = modelFor(content, which);
    otherModels.set(which, model);
    return model;
  };

  // a rebase can turn an added file into a modified one, or back: what kind
  // of surface it needs is asked again, and only a change of kind builds one
  let status = fileStatus;
  const kindFor = (view: DiffView): EditorKind =>
    view === "threeWay" && side.incoming !== undefined ? "threeWay"
    : status === "A" ? "plain"
    : "diff";

  const buildHandle = (kind: EditorKind): EditorHandle => {
    if (kind === "threeWay") {
      return buildThreeWayHandle(
        monaco,
        host,
        {
          current: otherModel(side.before, "current"),
          resolution: modified,
          incoming: otherModel(side.incoming ?? "", "incoming"),
        },
        side.ancestor ?? "",
        editable,
      );
    }
    return kind === "plain" ?
        buildPlainEditorHandle(monaco, host, modified, editable)
      : buildDiffEditorHandle(
          monaco,
          host,
          // the before side can have moved since this editor was made - a
          // rebase - and the model is only made when first wanted
          otherModel(sides[fileKey]?.before ?? side.before, "original"),
          modified,
          editable,
        );
  };

  let kind = kindFor(diffViewStore.get());
  let handle = buildHandle(kind);

  // sized to its own content, always - so a long file or an open note thread
  // scrolls the page, never a scrollbar nested inside the editor itself
  const fitToContent = () => {
    host.style.height = `${Math.max(handle.contentHeight() + 24, 120)}px`;
    handle.layout();
  };
  let stopSizing = handle.startSizing(fitToContent);

  let { sha } = left ?? side;
  // the text the editor last had from where it saves - what a save's edit is
  // an edit of, so a change made there since can be merged with it
  let base = left?.base ?? side.after;
  let dirty = left !== undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  /** texts this editor sent that no answer came back for: maybe written, the
      answer lost (the server restarting, say). Found there later, they are
      the reader's own save, not a change made since - never a question */
  let unanswered: string[] = left === undefined ? [] : [...left.unanswered, left.text];
  /** the save out now. The next waits for its answer, and goes from the sha
      and base it leaves: two out at once, the second would find the first
      already there and take it for someone else's edit of the same lines */
  let saving: Promise<boolean> | undefined;
  let queued: Promise<boolean> | undefined;

  /** text the editor didn't type taken in as an edit, not setValue: the
      cursor and the undo stack stay, and the diff's view zones don't throw */
  const takeIn = (text: string): void => applyText(modified, text);

  /** the file as it is now where it saves - an agent's edit, say - taken in
      as the edits that make it so (applyText.ts): the reader's cursor and
      selection stay, and it can be undone */
  const applyFromDisk = (file: FileFromDisk): void => {
    base = file.after;
    applyText(modified, file.after);
    // an edit taken in fires onDidChangeContent same as a typed one would,
    // arming the autosave timer and marking "unsaved" below - this content
    // came from disk already, so both need clearing rather than a pointless
    // write-back racing whatever edit lands in the next 500ms
    clearTimeout(saveTimer);
    ({ sha } = file);
    dirty = false;
    setDirty(false);
    setStatus({ kind: "", text: "" });
    setCounts([file.added, file.removed]);
  };

  /** the review moved under the page - see followReview.ts. The left side
      takes the new before; the right is the disk's when saved to disk, and
      otherwise the head's new content. `rebuiltSha` (the new content's sha)
      says this is a rebuild, in which a PR that isn't checked out moved too:
      an editor saving into held edits then takes the head's content as well,
      without saving it back, unless it has edits not yet saved - and the
      next poll puts any held content back over it, as the rebuild reset
      what was held */
  const applyBefore = (before: string, counts: [number, number], after?: string, rebuiltSha?: string): void => {
    // only what changed of each side, and nothing where nothing did: an
    // editor the rebuild didn't change is left exactly as it was
    const original = otherModels.get("original");
    if (original !== undefined) {
      applyText(original, before);
    }
    if (
      after !== undefined &&
      after !== modified.getValue() &&
      (target === undefined || (target.kind === "held" && !dirty && rebuiltSha !== undefined))
    ) {
      base = after;
      applyText(modified, after);
      if (target !== undefined) {
        // taking it in arms the autosave like an edit would: this is no edit
        clearTimeout(saveTimer);
        dirty = false;
        setDirty(false);
        setStatus({ kind: "", text: "" });
      }
      if (rebuiltSha !== undefined) {
        sha = rebuiltSha;
      }
    }
    setCounts(counts);
    redrawSinceTicked();
  };

  /**
   * a save - to disk, or into the PR's review edits at the commit this row
   * reads. It sends what the editor started from too: where the file
   * changed there since, the server merges this edit with that change, and
   * the editor takes the merged text in. Only where both changed the same
   * lines does it come back as a clash, and the reader picks. Nothing typed
   * is ever dropped: a save that can't land now stays unsaved, and goes
   * again once the server answers
   */
  const writeToDisk = (): Promise<boolean> => {
    if (saving === undefined) {
      saving = saveOnce().finally(() => {
        saving = undefined;
      });
      return saving;
    }
    queued ??= saving.then((saved) => {
      queued = undefined;
      return saved && dirty && !disposed ? writeToDisk() : saved;
    });
    return queued;
  };

  const saveOnce = async (): Promise<boolean> => {
    if (target === undefined) {
      return false;
    }
    const held = target.kind === "held" ? target : undefined;
    setStatus({ kind: "", text: "saving…" });
    const content = modified.getValue();
    if (!unanswered.includes(content)) {
      unanswered.push(content);
    }
    const { response, result } = await sendSave(target, path, { content, sha, base });
    if (response !== undefined) {
      unanswered = unanswered.filter((text) => text !== content);
    }
    if (disposed) {
      return response?.ok === true;
    }
    if (result?.clash !== undefined && unanswered.includes(result.clash.current)) {
      // what's there is one of this editor's own saves, its answer lost:
      // this edit is of that, and goes again from it
      sha = result.clash.sha;
      base = result.clash.current;
      unanswered = [];
      return saveOnce();
    }
    if (response?.ok === true && result !== undefined && "sha" in result) {
      unanswered = [];
      ({ sha } = result);
      base = result.merged ?? content;
      // typed on while the save was out: still unsaved, against the new base
      const typedSince = modified.getValue() !== content;
      if (result.merged !== undefined && !typedSince) {
        takeIn(result.merged);
        clearTimeout(saveTimer);
      }
      dirty = typedSince;
      setDirty(typedSince);
      setCounts([result.added, result.removed]);
      setStatus({
        kind: typedSince ? "state-dirty" : "state-saved",
        text:
          typedSince ? "unsaved"
          : `${held === undefined ? "saved" : "in review edits"}${result.merged === undefined ? "" : ", merged with a change made since"}  +${result.added} −${result.removed}`,
      });
      return true;
    }
    if (result?.clash !== undefined) {
      setStatus({ kind: "state-error", text: "changed since - pick a version" });
      const current = result.clash;
      notifyDiskConflict(
        path,
        { after: current.current, sha: current.sha, added: 0, removed: 0 },
        { applyFromDisk, overwriteDiskWith },
        held === undefined ? "on disk" : "in the review edits",
      );
      return false;
    }
    setStatus({ kind: "state-error", text: "not saved yet" });
    if (response === undefined) {
      // the server didn't answer: tried again shortly, and on until it does
      clearTimeout(saveTimer);
      saveTimer = setTimeout(writeToDisk, 3_000);
    } else {
      toast(`${path} isn't saved yet: ${result?.error ?? `the review server answered ${response.status}`}. It's kept here, unsaved, and saves with your next edit.`, "warn");
    }
    return false;
  };

  /** the reader's edit wins over a change made where it saves: written over
      it, as the file now is there */
  const overwriteDiskWith = (file: FileFromDisk): void => {
    ({ sha } = file);
    base = file.after;
    void writeToDisk();
  };

  // note authoring/collaboration (view zones, the gutter "+" glyph, the
  // alt-N/context-menu action, save/revert, and the live-file poll) only make
  // sense with a server behind the page to persist and relay them - without one
  // they'd be dead controls, so standalone opens stay read-only and none of
  // this wiring runs at all
  let drawNotes = (): void => {};

  /** hangs the notes off whichever surface is showing, returning how to take
      them down again when it is swapped for another */
  const wireNotes = (surface: EditorHandle): (() => void) => {
    const { modifiedEditor } = surface;
    /** each zone drawn, by what it is of - a note's line, a forge thread - so
        a redraw keeps the ones still wanted, dom and all: the note being typed
        in keeps its box, its caret and its focus through a poll that brings
        someone else's reply */
    type DrawnZone = { id: string; zone: MonacoViewZone; observer?: ResizeObserver };
    const drawn = new Map<string, DrawnZone>();
    const listeners: MonacoDisposable[] = [];
    const decorations = modifiedEditor.createDecorationsCollection([]);
    let editing: number | undefined;

    const reportZones = () =>
      surface.noteZonesChanged?.(
        [...drawn.values()].map(({ zone: { afterLineNumber, heightInPx } }) => ({ afterLineNumber, heightInPx })),
      );

    // a zone's real height can change after it's added - the dom isn't laid
    // out on the same frame (the same reason NoteZone's own caret/scroll
    // effects poll for it), and can keep settling for a frame or two after
    // that. A one-off measurement can lock in a too-small height taken before
    // it's finished growing, so watch it for as long as the zone exists
    // instead. Guessing the height from message count, before this, left the
    // input box and buttons - always present, never counted - overlapping
    // whatever came after the zone.
    //
    // watched is NoteZone's own rendered root, not the zone's domNode: monaco
    // pins domNode's height to whatever heightInPx last said, so its own
    // offsetHeight never reflects content that has since outgrown it - only
    // the (overflowing, unclipped) child that preact actually renders into
    // does
    const watchZoneHeight = (
      id: string,
      zone: MonacoViewZone,
      content: HTMLElement,
    ): ResizeObserver => {
      const observer = new ResizeObserver(() => {
        if (
          content.offsetHeight === 0 ||
          content.offsetHeight === zone.heightInPx
        ) {
          return;
        }
        zone.heightInPx = content.offsetHeight;
        modifiedEditor.changeViewZones((accessor) => accessor.layoutZone(id));
        reportZones();
        // the zone's own height change alters getContentHeight() too - without
        // this the editor grows a scrollbar to reach it rather than the host
        // element growing to fit
        fitToContent();
      });
      observer.observe(content);
      return observer;
    };

    /* a thread on an unchanged line is folded away with the stretch around
       it - so its zone is drawn all the same, at the fold (monaco's
       showInHiddenAreas), saying which line it is on, with a way to show
       that line. Which of them are folded now, as last drawn */
    let foldedNow = "";
    const foldedOf = (lines: number[]): Set<number> => {
      const ranges = modifiedEditor.getVisibleRanges();
      // nothing drawn at all - the diff closed - says nothing of folds
      return new Set(
        ranges.length === 0 ? [] : (
          lines.filter((line) => line > 0 && !ranges.some((range) => range.startLineNumber <= line && line <= range.endLineNumber))
        ),
      );
    };
    const keyOf = (folded: Set<number>): string => [...folded].sort((a, b) => a - b).join(",");
    const threadLines = (): number[] => [
      ...notesFor(path).map((note) => note.line),
      ...threadsOnLine(githubStore.get()?.threads ?? [], path).map((thread) => thread.line),
    ];
    const showLine = (line: number) => () => unfoldLine(modifiedEditor, line, modified.getLineCount());
    // a stretch folded or unfolded: the threads in it say so, or stop saying
    const refold = (): void => {
      if (keyOf(foldedOf(threadLines())) !== foldedNow) {
        drawNotes();
      }
    };

    drawNotes = () => {
      const lines = new Set([
        ...notesFor(path).map((note) => note.line),
        ...(editing === undefined ? [] : [editing]),
      ]);
      // a PR thread sits on its own line too, and several can share one - they
      // are their own zones rather than part of the note's. Resolved ones stay,
      // folded to a line by the thread itself
      const prThreads = threadsOnLine(githubStore.get()?.threads ?? [], path);
      const folded = foldedOf([...lines, ...prThreads.map((thread) => thread.line)]);
      foldedNow = keyOf(folded);

      const wanted = new Map<string, { line: number; content: preact.VNode }>();
      for (const line of lines) {
        wanted.set(`note:${line}`, {
          line,
          content: (
            <NoteZone
              path={path}
              line={line}
              commit={commit}
              {...(folded.has(line) ? { folded: showLine(line) } : {})}
              done={() => {
                editing = undefined;
                drawNotes();
              }}
            />
          ),
        });
      }
      for (const thread of prThreads) {
        wanted.set(`thread:${thread.id}`, {
          line: thread.line,
          content: <GithubThread thread={thread} {...(folded.has(thread.line) ? { folded: showLine(thread.line) } : {})} />,
        });
      }

      modifiedEditor.changeViewZones((accessor) => {
        // gone, or moved to another line: taken down, its tree unmounted
        for (const [key, zone] of drawn) {
          if (wanted.get(key)?.line === zone.zone.afterLineNumber) {
            continue;
          }
          accessor.removeZone(zone.id);
          zone.observer?.disconnect();
          render(null, zone.zone.domNode);
          drawn.delete(key);
        }
        for (const [key, { line, content }] of wanted) {
          const kept = drawn.get(key);
          if (kept !== undefined) {
            // the same zone, drawn again in place: preact keeps its dom
            render(content, kept.zone.domNode);
            continue;
          }
          const domNode = document.createElement("div");
          render(content, domNode);
          const zone: MonacoViewZone = {
            afterLineNumber: line,
            // a first guess only - resized to the real content just below
            heightInPx: 46,
            // without this the editor eats the mousedown before the note's own
            // controls ever see it
            suppressMouseDown: false,
            domNode,
            // its line folded away with an unchanged stretch: drawn at the fold
            showInHiddenAreas: true,
          };
          const id = accessor.addZone(zone);
          const rendered = domNode.firstElementChild;
          if (!(rendered instanceof HTMLElement) && import.meta.env.DEV) {
            throw new Error("a zone was required here but rendered no root element");
          }
          drawn.set(key, {
            id,
            zone,
            ...(rendered instanceof HTMLElement ? { observer: watchZoneHeight(id, zone, rendered) } : {}),
          });
        }
      });
      reportZones();

      decorations.set(
        notesFor(path).map((note) => ({
          range: new monaco.Range(note.line, 1, note.line, 1),
          options: {
            isWholeLine: true,
            className: "noted-line",
            glyphMarginClassName: "noted-glyph",
          },
        })),
      );
    };

    // a comment arriving from the forge draws itself in, the same as a note
    const stopFollowingGithub = githubStore.subscribe(() => drawNotes());

    listeners.push(
      modifiedEditor.addAction({
        id: "add-review-note",
        label: "Add review note",
        contextMenuGroupId: "navigation",
        keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyN],
        run(instance) {
          editing = instance.getPosition().lineNumber;
          focusNoteOnLine(editing);
          drawNotes();
        },
      }),
    );

    /* a + in the gutter of whichever line the mouse is on, so adding a note is
       something you can see rather than something you have to know */
    const hoverGlyph = modifiedEditor.createDecorationsCollection([]);
    const markHoveredLine = (line: number | undefined) => {
      hoverGlyph.set(
        (
          line === undefined ||
            notesFor(path).some((note) => note.line === line)
        ) ?
          []
        : [
            {
              range: new monaco.Range(line, 1, line, 1),
              options: {
                glyphMarginClassName: "add-note-glyph",
                glyphMarginHoverMessage: {
                  value: "Add a review note (alt-N)",
                },
              },
            },
          ],
      );
    };

    listeners.push(
      modifiedEditor.onMouseMove((event) =>
        markHoveredLine(event.target.position?.lineNumber ?? undefined),
      ),
      modifiedEditor.onMouseLeave(() => markHoveredLine(undefined)),
      modifiedEditor.onDidChangeHiddenAreas(refold),
      // the diff shown again after being closed: its folds can be told again
      modifiedEditor.onDidLayoutChange(refold),
      modifiedEditor.onMouseDown((event) => {
        if (
          event.target.type ===
            monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN &&
          event.target.position !== null
        ) {
          editing = event.target.position.lineNumber;
          focusNoteOnLine(editing);
          drawNotes();
        }
      }),
    );

    drawNotes();

    return () => {
      drawNotes = () => {};
      stopFollowingGithub();
      // the surface goes with its zones; their trees are let go of here
      for (const zone of drawn.values()) {
        zone.observer?.disconnect();
        render(null, zone.zone.domNode);
      }
      drawn.clear();
      for (const listener of listeners) {
        listener.dispose();
      }
    };
  };

  let unwireNotes = server === undefined ? () => {} : wireNotes(handle);

  /** boxes the code a move accounts for, with a tab above each block saying
      where it came from or went - its edits left unshaded, as what still
      needs reading. A 3-way view is a conflict's, which moves
      nothing of its own */
  const wireMoves = (surface: EditorHandle): (() => void) => {
    const runs = movedRunsOf(fileKey);
    if (runs.length === 0 || kind === "threeWay") {
      return () => {};
    }
    const takedowns: (() => void)[] = [];
    const mark = (editor: MonacoCodeEditor | undefined, which: MovedRun["side"], text: string) => {
      const lines = linesOf(text);
      // a side the review didn't embed as diffed (eg a renamed file's old
      // path) has nothing for these lines to land on
      const onSide = runs.filter((run) => run.side === which && run.end <= lines.length);
      if (editor === undefined || onSide.length === 0) {
        return;
      }
      // one box per run, drawn a line at a time: sides on every line, a top
      // on the first and a bottom on the last
      // within an edited line, the part that did come along keeps the
      // moved shading - eg arguments that moved into a rewritten call
      const fragments: MonacoDecoration[] = onSide.flatMap((run) =>
        (run.fragments ?? []).map(({ line, start, end }) => ({
          range: new monaco.Range(line, start, line, end),
          options: { inlineClassName: "moved-fragment" },
        })),
      );
      const decorations: MonacoDecoration[] = onSide.flatMap((run) => {
        const edited = new Set(run.edited);
        return Array.from({ length: run.end - run.start + 1 }, (_, offset) => {
          const line = run.start + offset;
          const box = [
            "moved-box",
            line === run.start ? "moved-box-top" : "",
            line === run.end ? "moved-box-bottom" : "",
            edited.has(line) ? "" : "moved-line",
          ].filter((name) => name !== "");
          return {
            range: new monaco.Range(line, 1, line, 1),
            options: {
              isWholeLine: true,
              className: box.join(" "),
              ...(edited.has(line) ? { linesDecorationsClassName: "moved-edit-gutter" } : {}),
            },
          };
        });
      });
      const collection = editor.createDecorationsCollection([...decorations, ...fragments]);

      const labels: HTMLElement[] = [];
      const zoneIds: string[] = [];
      editor.changeViewZones((accessor) => {
        for (const run of onSide) {
          const domNode = document.createElement("div");
          render(<MovedLabel run={run} path={path} commit={commit} />, domNode);
          labels.push(domNode);
          zoneIds.push(
            accessor.addZone({
              afterLineNumber: run.start - 1,
              heightInPx: lineHeight + 4,
              // the far end is a link, so the label has to see its own clicks
              suppressMouseDown: false,
              domNode,
            }),
          );
        }
      });
      takedowns.push(() => {
        collection.clear();
        editor.changeViewZones((accessor) => {
          for (const id of zoneIds) {
            accessor.removeZone(id);
          }
        });
        for (const label of labels) {
          render(null, label);
        }
      });
    };
    mark(surface.modifiedEditor, "after", modified.getValue());
    mark(surface.originalEditor, "before", sides[fileKey]?.before ?? side.before);
    fitToContent();
    return () => {
      for (const takedown of takedowns) {
        takedown();
      }
    };
  };
  let unwireMoves = wireMoves(handle);

  /* a ticked file that changed since it was ticked: each hunk of its diff
     marked as read when ticked or new since - see sinceTicked.ts. What the
     tick was of is asked for once for each tick the server marks it by */
  let tickedSides: { before: string; after: string } | null | undefined;
  let tickedSidesOfMark: string | undefined;
  let redrawSinceTicked = (): void => {};

  const wireSinceTicked = (surface: EditorHandle): (() => void) => {
    if (kind === "threeWay" || server === undefined) {
      return () => {};
    }
    const { modifiedEditor, originalEditor } = surface;
    const afterMarks = modifiedEditor.createDecorationsCollection([]);
    const beforeMarks = originalEditor?.createDecorationsCollection([]);
    let zoneIds: string[] = [];
    let live = true;

    const lineMark = (line: number, since: boolean, isNew: boolean): MonacoDecoration => ({
      range: new monaco.Range(line, 1, line, 1),
      options: {
        isWholeLine: true,
        className: since ? `tick-since-line${isNew ? " tick-since-new" : ""}` : "tick-prev-line",
        linesDecorationsClassName: `tick-edge ${since ? "tick-edge-since" : "tick-edge-prev"}`,
      },
    });

    const clear = (): void => {
      afterMarks.clear();
      beforeMarks?.clear();
      modifiedEditor.changeViewZones((accessor) => {
        for (const id of zoneIds) {
          accessor.removeZone(id);
        }
      });
      zoneIds = [];
    };

    const draw = (): void => {
      clear();
      const was = tickedSides;
      if (!changedSinceRead.get().has(fileKey) || was === undefined || was === null) {
        fitToContent();
        return;
      }
      const after = modified.getLinesContent();
      const beforeNow = sides[fileKey]?.before ?? side.before;
      // the server judged a change this row's text hasn't caught up with
      // yet: what it shows is still what was read, so nothing is marked
      // until the change is here
      if (changeIdOf(beforeNow, modified.getValue()) === tickedSidesOfMark) {
        fitToContent();
        return;
      }
      const marked = sinceTicked(
        { before: linesOf(was.before), after: linesOf(was.after) },
        { before: linesOf(beforeNow), after },
      );
      const isNew = new Set(marked.newLines);
      const afterDecorations: MonacoDecoration[] = [];
      const beforeDecorations: MonacoDecoration[] = [];
      const labels: { afterLineNumber: number; since: boolean }[] = [];
      if (kind === "plain") {
        // a new file is one hunk: its lines are what is compared
        for (const run of lineRuns(after.length, marked.newLines)) {
          for (let line = run.start; line < run.end; line++) {
            afterDecorations.push(lineMark(line + 1, run.since, run.since));
          }
          if (run.since) {
            labels.push({ afterLineNumber: run.start, since: true });
          }
        }
      } else {
        for (const hunk of marked.hunks) {
          for (let line = hunk.afterStart; line < hunk.afterEnd; line++) {
            afterDecorations.push(lineMark(line + 1, hunk.since, isNew.has(line)));
          }
          for (let line = hunk.beforeStart; line < hunk.beforeEnd; line++) {
            beforeDecorations.push(lineMark(line + 1, hunk.since, false));
          }
          labels.push({ afterLineNumber: hunk.afterStart, since: hunk.since });
        }
      }
      afterMarks.set(afterDecorations);
      beforeMarks?.set(beforeDecorations);
      modifiedEditor.changeViewZones((accessor) => {
        zoneIds = labels.map(({ afterLineNumber, since }) => {
          const domNode = document.createElement("div");
          domNode.className = `tick-label ${since ? "tick-label-since" : "tick-label-prev"}`;
          const text = document.createElement("span");
          text.textContent = since ? "changes since ticked" : "previously ticked";
          domNode.append(text);
          return accessor.addZone({ afterLineNumber, heightInPx: lineHeight + 2, suppressMouseDown: true, domNode });
        });
      });
      fitToContent();
    };

    const refresh = async (): Promise<void> => {
      if (!changedSinceRead.get().has(fileKey)) {
        // read again, or unticked: the next mark is of another tick
        tickedSides = undefined;
        draw();
        return;
      }
      const mark = markOf(fileKey);
      if (mark !== tickedSidesOfMark) {
        // ticked again elsewhere, and changed since again: another tick
        tickedSides = undefined;
        tickedSidesOfMark = mark;
      }
      if (tickedSides === undefined && mark !== undefined) {
        const read = (await tickedSidesOf(mark)) ?? null;
        if (!live || markOf(fileKey) !== mark) {
          return;
        }
        tickedSides = read;
      }
      draw();
    };

    // typing - or the disk changing under it - redraws, once it settles
    let redrawTimer: ReturnType<typeof setTimeout> | undefined;
    const edits = modified.onDidChangeContent(() => {
      clearTimeout(redrawTimer);
      redrawTimer = setTimeout(draw, realignDelayMs * 2);
    });
    const stopFollowingMarks = changedSinceRead.subscribe(() => void refresh());
    redrawSinceTicked = draw;
    void refresh();

    return () => {
      live = false;
      redrawSinceTicked = () => {};
      clearTimeout(redrawTimer);
      edits.dispose();
      stopFollowingMarks();
      clear();
    };
  };
  let unwireSinceTicked = wireSinceTicked(handle);

  if (server !== undefined) {
    {
      // synced almost as soon as it's typed, rather than sitting unsaved until
      // a deliberate Save that's easy to forget. A read-only row's content
      // only ever changes from outside, which is no edit
      modified.onDidChangeContent(() => {
        if (target === undefined) {
          return;
        }
        dirty = true;
        setDirty(true);
        setStatus({ kind: "state-dirty", text: "unsaved" });
        clearTimeout(saveTimer);
        saveTimer = setTimeout(writeToDisk, 500);
      });
      // an edit left unsaved by this row's last editor goes on saving here
      if (left !== undefined) {
        setDirty(true);
        setStatus({ kind: "state-dirty", text: "unsaved" });
        saveTimer = setTimeout(writeToDisk, 500);
      }
    }

    liveEditors.set(fileKey, {
      sha: () => sha,
      content: () => modified.getValue(),
      refreshNotes: () => drawNotes(),
      isDirty: () => dirty,
      async saveNow() {
        clearTimeout(saveTimer);
        return !dirty || (await writeToDisk());
      },
      applyFromDisk,
      overwriteDiskWith,
      applyBefore,
      refreshMoves() {
        unwireMoves();
        unwireMoves = wireMoves(handle);
      },
      rekey,
      lineTop(line) {
        const editor = handle.modifiedEditor;
        const node = editor.getDomNode();
        if (node === null || !node.isConnected || node.getBoundingClientRect().height === 0) {
          return undefined;
        }
        const at = Math.max(1, Math.min(line, modified.getLineCount()));
        // the cursor going to a line in a folded unchanged stretch unfolds it -
        // once the diff is worked out, there being no stretches before then:
        // until the line is drawn, the cursor is moved to it again (from the
        // line before, to be a move), each time this is asked
        const drawn = editor.getVisibleRanges().some((range) => range.startLineNumber <= at && at <= range.endLineNumber);
        if (!drawn) {
          unfoldLine(editor, at, modified.getLineCount());
        }
        return node.getBoundingClientRect().top + editor.getTopForLineNumber(at) - editor.getScrollTop();
      },
      retarget(committed) {
        target = saveTargetOf(commit);
        if (committed !== undefined && target?.kind !== "disk" && !dirty) {
          base = committed.after;
          if (modified.getValue() !== committed.after) {
            applyText(modified, committed.after);
            // taking it in arms the autosave like an edit would: this is no edit
            clearTimeout(saveTimer);
            setStatus({ kind: "", text: "" });
          }
          dirty = false;
          setDirty(false);
          ({ sha } = committed);
          setCounts(committed.counts);
        }
        // an edit not saved yet saves where the row saves now, merged with
        // whatever is there
        if (dirty && target !== undefined) {
          clearTimeout(saveTimer);
          saveTimer = setTimeout(writeToDisk, 500);
        }
        // read-only or editable is an option of the same surface: the editor,
        // its cursor, scroll and any note being written stay as they are
        if ((target !== undefined) !== editable) {
          editable = target !== undefined;
          handle.setEditable(editable);
        }
        redrawSinceTicked();
      },
    });
  }

  // 2-way and 3-way are different surfaces, not options on one: a switch
  // between them builds the other over the same models
  const stopFollowingView = diffViewStore.subscribe(() => {
    const next = kindFor(diffViewStore.get());
    if (next === kind) {
      return;
    }
    kind = next;
    rebuildSurface();
  });

  function rebuildSurface(): void {
    unwireNotes();
    unwireMoves();
    unwireSinceTicked();
    stopSizing();
    handle.dispose();
    host.replaceChildren();
    handle = buildHandle(kind);
    stopSizing = handle.startSizing(fitToContent);
    unwireNotes = server === undefined ? () => {} : wireNotes(handle);
    unwireMoves = wireMoves(handle);
    unwireSinceTicked = wireSinceTicked(handle);
    fitToContent();
  }

  function rekey(nextKey: string, nextCommit: string | undefined): void {
    if (nextKey === fileKey) {
      return;
    }
    const entry = liveEditors.get(fileKey);
    liveEditors.delete(fileKey);
    fileKey = nextKey;
    commit = nextCommit;
    side = sides[fileKey] ?? side;
    target = saveTargetOf(commit);
    if (entry !== undefined) {
      liveEditors.set(fileKey, entry);
    }
    if ((target !== undefined) !== editable) {
      editable = target !== undefined;
      handle.setEditable(editable);
    }
  }

  return {
    rekey,
    restatus(next) {
      status = next;
      const nextKind = kindFor(diffViewStore.get());
      if (nextKind !== kind) {
        kind = nextKind;
        rebuildSurface();
      }
    },
    dispose() {
      disposed = true;
      // the row going with an edit not saved yet: sent now, and kept until it
      // lands - an editor made again for the row starts from it. A saved one
      // leaves the row's sides as the file now is there, so one made again
      // doesn't start from what the page was built with
      if (target !== undefined && (dirty || modified.getValue() !== side.after)) {
        if (dirty) {
          const edit = { text: modified.getValue(), sha, base, unanswered };
          leftUnsaved.set(fileKey, edit);
          void saveLeft(fileKey, target, path, edit);
        } else if (sides[fileKey] === side && target.kind !== "held") {
          sides[fileKey] = { ...side, after: modified.getValue(), sha };
        }
      }
      stopFollowingView();
      unwireNotes();
      unwireMoves();
      unwireSinceTicked();
      stopSizing();
      clearTimeout(saveTimer);
      liveEditors.delete(fileKey);
      handle.dispose();
      for (const model of otherModels.values()) {
        model.dispose();
      }
      modified.dispose();
    },
    // puts the file back the way the review found it - like any other edit,
    // that then syncs to disk on its own shortly after
    revert() {
      // as an edit, not setValue: a reset under the diff's own view zones,
      // which still point at the lines being taken away, throws inside monaco
      // ("Illegal value for lineNumber") - and an edit can be undone
      applyText(modified, side.after);
      setStatus({ kind: "state-dirty", text: "reverted" });
    },
    save: async () => {
      await writeToDisk();
    },
  };
};
