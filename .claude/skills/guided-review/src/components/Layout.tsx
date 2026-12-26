import { type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { type ImperativePanelHandle, Panel, PanelGroup, type PanelGroupStorage, PanelResizeHandle } from "react-resizable-panels";

import { type ReadingState } from "../readingState.ts";
import { Sidebar } from "./Sidebar.tsx";

/** narrow enough that the contents overlays the reading rather than sitting
    beside it - so it starts closed, and closes again once it has been used */
export const contentsWouldOverlay = (): boolean =>
  window.matchMedia("(max-width: 60rem)").matches;

/** the same threshold as a value the render can follow, so the markup and the
    stylesheet change over together */
export const useContentsOverlays = (): boolean => {
  const [overlays, setOverlays] = useState(contentsWouldOverlay);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 60rem)");
    const follow = () => setOverlays(query.matches);
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);
  return overlays;
};

/* the split leaves the page's own scrolling alone: the group is as tall as its
   content rather than as the viewport, and neither pane clips, so the contents
   goes on sticking to the document and the reading order goes on scrolling the
   window */
const panelGroupStyle = { height: "auto", overflow: "visible", alignItems: "stretch" };
const paneStyle = { overflow: "visible", minWidth: 0 };

export type LayoutProps = {
  state: ReadingState;
  overlays: boolean;
  children: ComponentChildren;
};

/**
 * contents and reading order, divided by a handle the reader can drag.
 *
 * Always the same tree, whatever the layout: the contents closed, or laid
 * over the reading on a narrow window, is its panel collapsed to nothing
 * (and the sidebar hidden, or fixed over the page by the stylesheet), never
 * a different element at the root. A different root would be a different
 * tree to preact, and the whole reading pane - every editor, its cursor and
 * undo, a note being typed, the scroll - would be built again from scratch;
 * the sidebar unmounted would lose its folds and scroll the same way.
 *
 * The width persists under `autoSaveId`, per reader rather than per review -
 * how wide you like the contents is not worth re-deciding every time - but
 * only while the contents is docked: closing it isn't a width to keep.
 * Panel, PanelGroup and PanelResizeHandle take `className`, not `class`:
 * they are react components reached through preact/compat, and only
 * `className` is applied to the dom.
 */
export const Layout = ({ state, overlays, children }: LayoutProps) => {
  const docked = !overlays && state.showContents;
  const contentsPane = useRef<ImperativePanelHandle>(null);
  const dockedNow = useRef(docked);
  dockedNow.current = docked;
  const [storage] = useState<PanelGroupStorage>(() => ({
    getItem: (name) => {
      try {
        return localStorage.getItem(name);
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      if (!dockedNow.current) {
        return;
      }
      try {
        localStorage.setItem(name, value);
      } catch {
        /* storage unavailable - the width just won't persist */
      }
    },
  }));
  useLayoutEffect(() => {
    const pane = contentsPane.current;
    if (pane === null) {
      return;
    }
    if (docked && pane.isCollapsed()) {
      pane.expand();
    } else if (!docked && !pane.isCollapsed()) {
      pane.collapse();
    }
  }, [docked]);

  return (
    <PanelGroup
      className={`layout ${docked ? "is-docked" : "is-undocked"}`}
      direction="horizontal"
      autoSaveId="guidedReviewContents"
      storage={storage}
      style={panelGroupStyle}
    >
      <Panel
        // the handle preact/compat hands back is the panel's imperative one,
        // whatever its jsx types say a ref here holds
        {...({ ref: contentsPane } as Record<string, unknown>)}
        id="contents-pane"
        order={1}
        defaultSize={21}
        minSize={11}
        maxSize={45}
        collapsible
        collapsedSize={0}
        style={paneStyle}
      >
        <Sidebar state={state} hidden={!state.showContents} />
      </Panel>
      <PanelResizeHandle className={`split ${docked ? "" : "is-hidden"}`} disabled={!docked} aria-label="Resize the contents" />
      <Panel id="reading-pane" order={2} style={paneStyle}>
        {children}
      </Panel>
    </PanelGroup>
  );
};
