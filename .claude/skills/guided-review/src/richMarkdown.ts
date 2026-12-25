/* GitHub-flavoured markdown, everywhere the page shows any: an agent's
   messages in a note, a PR's comments and review threads, what a workflow
   printed. Tables, task lists, strikethrough, raw html - <details> to fold,
   <sub>, <br> - and mermaid charts, as GitHub renders them.

   None of it is the reader's own words, and any of it could carry what an
   input did, so:
   - the html is sanitised (DOMPurify) before it touches the page: no
     scripts, no handlers, no forms;
   - a link is a link only to the web, mail, a place in this page or a path
     relative to it - never javascript: and the like, which shows as text -
     and opens in a tab of its own, unless it is to a file of this page,
     which reads it in place (Markdown.tsx says which those are);
   - an image only from http(s) or data:image;
   - a mermaid chart is drawn by mermaid at its strict level, which allows
     no html or scripts in its labels. */

import DOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";

import { pageIsDark } from "./monacoLoader.ts";

/** a link's url, where it is one the page will follow */
export const safeHref = (href: string): boolean =>
  /^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href);

const safeSrc = (src: string): boolean => /^(https?:|data:image\/)/i.test(src);

const escapeAttribute = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const refusedTip = (href: string): string => escapeAttribute(`not a link the page will follow: ${href}`);

const marked = new Marked({ gfm: true });
marked.use({
  renderer: {
    // a link the page won't follow is its text, saying why - not a link
    // with its href quietly gone
    link(token: Tokens.Link) {
      return safeHref(token.href) ? false : (
          `<span class="md-link-refused" title="${refusedTip(token.href)}">${this.parser.parseInline(token.tokens)}</span>`
        );
    },
    image(token: Tokens.Image) {
      return safeSrc(token.href) ? false : `<span class="md-link-refused" title="${refusedTip(token.href)}">${escapeAttribute(token.text)}</span>`;
    },
  },
});

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.hasAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer");
  }
  // a task list's boxes say what was done; they are not the reader's to tick
  if (node.tagName === "INPUT") {
    node.setAttribute("disabled", "");
  }
});

/** the markdown as html that is safe to put in the page */
export const htmlOfMarkdown = (markdown: string): string =>
  DOMPurify.sanitize(marked.parse(markdown, { async: false }), {
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "option"],
    ADD_ATTR: ["target"],
  });

/**
 * puts sanitised markdown html in an element, and finishes it: a link that
 * raw html wrote to somewhere the page won't follow (sanitising took its
 * href) is its text, as a refused markdown link is; an image from anywhere
 * but http(s) or data:image is its alt text; an input that isn't a task
 * list's box goes; a link `isPlace` says is to a file of this page loses
 * its new tab, and is marked md-file-link for a click to read it in place;
 * and mermaid charts are drawn, if the element shows
 */
export const fillWithMarkdown = (element: HTMLElement, html: string, isPlace?: (href: string) => boolean): void => {
  element.innerHTML = html;
  for (const link of element.querySelectorAll("a")) {
    const href = link.getAttribute("href");
    if (href === null || !safeHref(href)) {
      const text = document.createElement("span");
      text.className = "md-link-refused";
      text.title = "not a link the page will follow";
      text.append(...link.childNodes);
      link.replaceWith(text);
    } else if (isPlace?.(href) === true) {
      link.classList.add("md-file-link");
      link.removeAttribute("target");
      link.removeAttribute("rel");
    }
  }
  for (const image of element.querySelectorAll("img")) {
    if (!safeSrc(image.getAttribute("src") ?? "")) {
      const text = document.createElement("span");
      text.className = "md-link-refused";
      text.textContent = image.alt;
      image.replaceWith(text);
    }
  }
  for (const input of element.querySelectorAll("input")) {
    if (input.type !== "checkbox") {
      input.remove();
    }
  }
  void drawCharts(element);
};

type Mermaid = {
  render: (id: string, text: string, options?: { config?: Record<string, unknown> }) => Promise<{ svg: string }>;
  initialize: (config: Record<string, unknown>) => void;
};

let mermaid: Promise<Mermaid> | undefined;

/** mermaid, loaded from the review server the first time a chart needs it -
    it is far bigger than the rest of the page, and most pages never do.
    Unserved there is no server to load it from, and a chart stays its code */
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
  if (element.offsetParent === null || !window.location.protocol.startsWith("http")) {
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
      const { svg } = await loaded.render(`md-chart-${drawn}`, code.textContent ?? "", {
        config: { theme: pageIsDark() ? "dark" : "default" },
      });
      const chart = document.createElement("div");
      chart.className = "md-chart";
      chart.innerHTML = svg;
      pre.replaceWith(chart);
    } catch {
      pre.dataset.chart = "failed";
      pre.title = "mermaid couldn't draw this chart - here is its source";
    }
  }
};
