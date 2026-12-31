/** how much of a PR or a commit is read, in its pill: a small pie in the
    progress bar's colours - read in blue, read and changed since in yellow,
    the rest grey. Not drawn once every file is read and none changed since:
    the pill's tick says so */
export const ReadPie = ({ read, half, total }: { read: number; half: number; total: number }) => {
  if (total === 0 || read >= total) {
    return null;
  }
  const readTo = (read / total) * 360;
  const halfTo = readTo + (half / total) * 360;
  const said = `${read} of ${total} read${half > 0 ? `, ${half} changed since read` : ""}`;
  return (
    <span
      class="read-pie"
      role="img"
      aria-label={said}
      title={said}
      style={`background: conic-gradient(var(--accent) 0deg ${readTo}deg, var(--mod) ${readTo}deg ${halfTo}deg, var(--rule) ${halfTo}deg 360deg)`}
    />
  );
};

/** how read the stack's PRs are, whole: a pie beside the stack's name - read
    in blue, part read in a paler blue, unread grey (yellow, in a PR's own
    pie, is read and changed since: not this). Drawn always, all read or
    none, since it is the stack's state at a glance */
export const StackPie = ({ read, part, total, tip }: { read: number; part: number; total: number; tip: string }) => {
  if (total === 0) {
    return null;
  }
  const readTo = (read / total) * 360;
  const partTo = readTo + (part / total) * 360;
  return (
    <span
      class="read-pie stack-pie"
      role="img"
      aria-label={tip.split("\n")[0]}
      title={tip}
      style={`background: conic-gradient(var(--accent) 0deg ${readTo}deg, color-mix(in srgb, var(--accent) 45%, var(--rule)) ${readTo}deg ${partTo}deg, var(--rule) ${partTo}deg 360deg)`}
    />
  );
};

/** read, half and total of a set of tick keys */
export const readCounts = (keys: readonly string[], ticked: ReadonlySet<string>, changed: ReadonlySet<string>): { read: number; half: number; total: number } => {
  const tickedKeys = keys.filter((key) => ticked.has(key));
  const half = tickedKeys.filter((key) => changed.has(key)).length;
  return { read: tickedKeys.length - half, half, total: keys.length };
};
