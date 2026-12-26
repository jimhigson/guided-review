import { type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

/**
 * a button for something that takes a moment - a commit, a rebase, a post:
 * pressed, it is disabled and shows a spinner until what it started is done,
 * so it can't be pressed twice and the reader can see it working. `busy`
 * keeps it so from outside (the same work started elsewhere, or another
 * that mustn't run beside it)
 */
export const BusyButton = ({
  onClick,
  children,
  busy = false,
  disabled = false,
  ...rest
}: {
  onClick: () => Promise<unknown>;
  children: ComponentChildren;
  busy?: boolean;
  disabled?: boolean;
  class?: string;
  title?: string;
  "aria-label"?: string;
}) => {
  const [running, setRunning] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const showing = running || busy;
  return (
    <button
      type="button"
      {...rest}
      class={`${rest.class ?? ""} busy-button${showing ? " is-busy" : ""}`}
      disabled={disabled || showing}
      aria-busy={showing}
      onClick={() => {
        if (showing) {
          return;
        }
        setRunning(true);
        void onClick().finally(() => {
          if (mounted.current) {
            setRunning(false);
          }
        });
      }}
    >
      {showing && <span class="loading-spinner busy-spinner" aria-hidden="true" />}
      {children}
    </button>
  );
};
