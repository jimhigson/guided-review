/* GitHub-flavoured markdown, as a CI output is written: tables, raw html
   (<details>, <sub>, <br>), and mermaid charts. The page's own Markdown
   component is for notes, and does none of that; this is for what a
   workflow printed.

   What a workflow printed is not the reader's own words, and could carry
   anything an action's input did - so the html is sanitised (DOMPurify)
   before it touches the page, every link opens in a tab of its own, and a
   mermaid chart is drawn by mermaid at its strict level, which allows no
   html or scripts in its labels. */

import DOMPurify from "dompurify";
import { marked } from "marked";

import { pageIsDark } from "./monacoLoader.ts";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer");
  }
});

/** the markdown as html that is safe to put in the page */
export const htmlOfMarkdown = (markdown: string): string =>
  DOMPurify.sanitize(marked.parse(markdown, { gfm: true, async: false }), {
    FORBID_TAGS: ["style", "form", "button", "textarea", "select"],
    ADD_ATTR: ["target"],
  });

type Mermaid = {
  render: (id: string, text: string, options?: { config?: Record<string, unknown> }) => Promise<{ svg: string }>;
  initialize: (config: Record<string, unknown>) => void;
};

let mermaid: Promise<Mermaid> | undefined;

/** mermaid, loaded from the review server the first time a chart needs it -
    it is far bigger than the rest of the page, and most pages never do */
const loadMermaid = (): Promise<Mermaid> => {
  mermaid ??= (import(/* @vite-ignore */ `${window.location.origin}/mermaid/mermaid.esm.min.mjs`) as Promise<Mermaid>).then(
    (loaded) => {
      loaded.initialize({ startOnLoad: false, securityLevel: "strict" });
      return loaded;
    },
  );
  return mermaid;
};

let drawn = 0;

/**
 * draws the mermaid charts in an element the markdown was put in - each
 * ```mermaid block in place of its code. Only once the element shows: a
 * chart measures its text, and measures nothing in a closed fold. A chart
 * mermaid can't draw stays its code, which is still worth reading
 */
export const drawCharts = async (element: HTMLElement): Promise<void> => {
  if (element.offsetParent === null) {
    return;
  }
  const blocks = [...element.querySelectorAll<HTMLElement>("pre > code.language-mermaid")].filter(
    (code) => code.parentElement?.dataset.chart === undefined,
  );
  if (blocks.length === 0) {
    return;
  }
  let loaded: Mermaid;
  try {
    loaded = await loadMermaid();
  } catch {
    mermaid = undefined;
    return;
  }
  for (const code of blocks) {
    const pre = code.parentElement;
    if (pre === null || pre.dataset.chart !== undefined) {
      continue;
    }
    pre.dataset.chart = "drawing";
    try {
      drawn += 1;
      const { svg } = await loaded.render(`ci-chart-${drawn}`, code.textContent ?? "", {
        config: { theme: pageIsDark() ? "dark" : "default" },
      });
      const chart = document.createElement("div");
      chart.className = "ci-chart";
      chart.innerHTML = svg;
      pre.replaceWith(chart);
    } catch {
      pre.dataset.chart = "failed";
      pre.title = "mermaid couldn't draw this chart - here is its source";
    }
  }
};
