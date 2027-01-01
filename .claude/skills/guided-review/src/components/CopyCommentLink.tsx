import { useState } from "preact/hooks";

import { commentLink } from "../commentLink.ts";
import { server } from "../payload.ts";
import { toast } from "../stores.ts";

/** copies a link to one comment - a thread's, by its id - which opens the
    page at it. Served pages only: a link is to the server's page */
export const CopyCommentLink = ({ id }: { id: string | undefined }) => {
  const [copied, setCopied] = useState(false);
  if (id === undefined || server === undefined) {
    return null;
  }
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(commentLink(id));
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    } catch {
      toast("The browser didn't let the link be copied.", "warn");
    }
  };
  return (
    <button type="button" class="comment-link" title="Copy a link to this comment" onClick={() => void copy()}>
      {copied ? "Copied" : "Copy link"}
    </button>
  );
};
