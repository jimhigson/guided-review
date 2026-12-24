import { useRef, useState } from "preact/hooks";

import { type OnGithub } from "../onGithub.ts";

export type MenuItem =
  | { label: string; title?: string; disabled?: boolean; onSelect: () => void }
  | { label: string; title?: string; href: string };

/** "View on GitHub", as a menu item - or as one that says why not, where
    GitHub hasn't got it yet. Nothing where the repo isn't on GitHub */
export const githubItem = (onGithub: OnGithub): MenuItem[] =>
  onGithub === undefined ? []
  : "url" in onGithub ? [{ label: "View on GitHub ↗", href: onGithub.url, title: onGithub.url }]
  : [{ label: "View on GitHub ↗", disabled: true, title: onGithub.missing, onSelect: () => undefined }];

/**
 * a "…" and the menu it opens: what can be done to a PR or a commit, as
 * against reading it. A popover, so it sits in the top layer - the bars
 * scroll sideways, and would clip anything positioned inside them - and
 * closes itself on Escape or a click elsewhere. Nothing at all where there
 * is nothing to offer
 */
export const MoreMenu = ({
  label,
  items,
  buttonClass,
  menuClass = "",
}: {
  label: string;
  items: MenuItem[];
  buttonClass: string;
  menuClass?: string;
}) => {
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  if (items.length === 0) {
    return null;
  }
  const show = () => {
    const at = button.current?.getBoundingClientRect();
    const popover = menu.current;
    if (at === undefined || popover === null) {
      return;
    }
    popover.style.top = `${at.bottom + 4}px`;
    popover.style.left = `${at.left}px`;
    popover.showPopover();
    // kept on screen at the bar's right-hand end
    const overflow = popover.getBoundingClientRect().right - (window.innerWidth - 8);
    if (overflow > 0) {
      popover.style.left = `${Math.max(8, at.left - overflow)}px`;
    }
    popover.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
  };
  const close = () => menu.current?.hidePopover();
  return (
    <>
      <button
        type="button"
        class={buttonClass}
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title="more"
        onClick={(event) => {
          event.stopPropagation();
          if (open) {
            close();
          } else {
            show();
          }
        }}
      >
        …
      </button>
      <div
        class={`more-menu ${menuClass}`}
        role="menu"
        popover="auto"
        ref={menu}
        onToggle={(event) => setOpen((event as ToggleEvent).newState === "open")}
      >
        {items.map((item) =>
          "href" in item ?
            <a key={item.label} role="menuitem" href={item.href} target="_blank" rel="noreferrer" title={item.title} onClick={close}>
              {item.label}
            </a>
          : <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                close();
                item.onSelect();
              }}
            >
              {item.label}
            </button>,
        )}
      </div>
    </>
  );
};
