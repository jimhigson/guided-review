import { useLayoutEffect, useRef, useState } from "preact/hooks";

import { diffViewStore, setDiffView, threeWayAvailable } from "../diffView.ts";
import { editors, editorStore, type EditorId, setEditor } from "../editor.ts";
import faviconUrl from "../favicon.png";
import { act } from "../live.ts";
import { notesAsMarkdown } from "../notes.ts";
import { offlineStore } from "../offline.ts";
import { pageActions } from "../pageActions.ts";
import { activeReview, files, meta, server, shell, tickKeyOf, total } from "../payload.ts";
import { pushesStore, pushLabel, pushTip, unpushedStore } from "../pushState.ts";
import { payloadVersionStore, useStore } from "../stores.ts";
import { changedSinceRead, tickedStore } from "../ticks.ts";
import { setTheme, themeStore } from "../theme.ts";
import { CommitBar } from "./CommitBar.tsx";
import { HeldBar } from "./HeldBar.tsx";
import { StackBar } from "./StackBar.tsx";

/**
 * The top of the page: the stack bar, the commit bar, the review edits, and
 * the review's title and controls. Rendered once for the page's life beside
 * the reading (main.tsx), not inside it: picking a PR or a commit draws what
 * is in it again, and changes none of its nodes - a bar scrolled along stays
 * where it is, the pill clicked under the pointer
 */
export const Header = () => {
  // the review's rows, commits and holds as they are now: drawn again when
  // they change, as the reading below is
  useStore(payloadVersionStore);
  const [copyLabel, setCopyLabel] = useState("Copy notes");
  const [handoffLabel, setHandoffLabel] = useState("Send notes to agent");
  const headerRef = useRef<HTMLElement>(null);
  const diffView = useStore(diffViewStore);
  const theme = useStore(themeStore);
  const offline = useStore(offlineStore);
  const unpushed = useStore(unpushedStore);
  const pushes = useStore(pushesStore);
  const editor = useStore(editorStore);

  // the contents and the group headings stick below this header, whatever
  // height its controls wrap to
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (header === null) {
      return;
    }
    const measure = () =>
      document.documentElement.style.setProperty(
        "--header-height",
        `${header.getBoundingClientRect().height}px`,
      );
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    measure();
    return () => observer.disconnect();
  }, []);

  const copyNotes = async () => {
    const markdown = notesAsMarkdown();
    if (markdown === "") {
      setCopyLabel("No notes yet");
    } else {
      await navigator.clipboard.writeText(markdown).catch(() => undefined);
      setCopyLabel("Notes copied");
    }
    setTimeout(() => setCopyLabel("Copy notes"), 1_200);
  };

  const handOff = async () => {
    // the notes as the server has them, an agent's latest word and all
    const answer = await act("handoff", {});
    const result = answer.status === 200 ? (answer.result as { count: number }) : undefined;
    setHandoffLabel(
      result === undefined ? "Send failed"
      : result.count === 0 ? "No notes yet"
      : `Sent ${result.count} — ask the agent to pick them up`,
    );
    setTimeout(() => setHandoffLabel("Send notes to agent"), 4_000);
  };

  const changedKeys = useStore(changedSinceRead);
  const tickedKeys = useStore(tickedStore);
  const ticked = files.filter((file) => tickedKeys.has(tickKeyOf(file)));
  const half = ticked.filter((file) => changedKeys.has(tickKeyOf(file))).length;
  const done = ticked.length - half;

  return (
    <header class="top" ref={headerRef}>
      <StackBar />
      <CommitBar />
      <HeldBar />
      <div class="top-inner">
        <p class="top-title">{meta.headerTitle ?? meta.title}</p>
        {/* a PR on its own has no stack bar to say so in */}
        {shell.reviews.length < 2 && activeReview.head !== undefined && unpushed.has(activeReview.head) && (
          <span class="stack-unpushed" title={pushTip(activeReview.head, pushes[activeReview.head], activeReview.url !== "")}>
            {pushLabel(pushes[activeReview.head])}
          </span>
        )}
        {offline && (
          <span
            class="offline-chip"
            title="no network — the review server is local, so everything keeps working; notes queue here for the agent to pick up later"
          >
            offline — notes queue locally
          </span>
        )}
        <div class="meter" title={`${done} read${half > 0 ? `, ${half} changed since read` : ""}, of ${total}`}>
          <div class="track">
            <div class="fill" style={`width: ${total === 0 ? 0 : (done / total) * 100}%`} />
            {half > 0 && <div class="fill fill-half" style={`width: ${(half / total) * 100}%`} />}
          </div>
          <span class="count">
            {done}/{total}
          </span>
        </div>
        <div class="controls">
          <button class="control" type="button" onClick={() => pageActions.setAllDiffs(true)}>
            Open all diffs
          </button>
          <button class="control" type="button" onClick={() => pageActions.setAllDiffs(false)}>
            Close all
          </button>
          <div class="control-group" role="group" aria-label="How every diff is shown">
            <button
              type="button"
              class="control segment"
              aria-pressed={diffView === "inline"}
              aria-label="Inline"
              title="Inline"
              onClick={() => setDiffView("inline")}
            >
              {""}
            </button>
            <button
              type="button"
              class="control segment"
              aria-pressed={diffView === "sideBySide"}
              aria-label="Side by side"
              title="Side by side"
              onClick={() => setDiffView("sideBySide")}
            >
              {""}
            </button>
            {/* only a conflict review has a third side to show */}
            {threeWayAvailable() && (
              <button
                type="button"
                class="control segment"
                aria-pressed={diffView === "threeWay"}
                aria-label="3-way: current, resolution, incoming"
                title="3-way: current | resolution | incoming"
                onClick={() => setDiffView("threeWay")}
              >
                {"\uf465"}
              </button>
            )}
          </div>
          <button class="control" type="button" onClick={copyNotes}>
            {copyLabel}
          </button>
          {server !== undefined && (
            <button class="control" type="button" onClick={handOff}>
              {handoffLabel}
            </button>
          )}
          <button class="control" type="button" onClick={() => pageActions.clearTicks()}>
            Clear ticks
          </button>
        </div>
        {/* a setting, not an action: a plain label and a field-like select,
            so it doesn't read as a button that opens something */}
        <label class="editor-picker" title="the editor every file's link opens in">
          <span class="editor-picker-label">IDE</span>
          <span class="field-select">
            <select value={editor} onChange={(event) => setEditor(event.currentTarget.value as EditorId)}>
              {Object.entries(editors).map(([id, { label }]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </span>
        </label>
        <div class="control-group theme-switcher" role="group" aria-label="Colour theme">
          <button
            type="button"
            class="control segment"
            aria-pressed={theme === "light"}
            aria-label="Light"
            title="Light"
            onClick={() => setTheme("light")}
          >
            {""}
          </button>
          <button
            type="button"
            class="control segment"
            aria-pressed={theme === "dark"}
            aria-label="Dark"
            title="Dark"
            onClick={() => setTheme("dark")}
          >
            {""}
          </button>
        </div>
        <a
          class="brand-link"
          href="https://blockstack.ing"
          target="_blank"
          rel="noreferrer"
          title="Head over Heels Online"
        >
          <img class="brand-icon" src={faviconUrl} alt="Head over Heels Online" width={24} height={24} />
        </a>
      </div>
    </header>
  );
};
