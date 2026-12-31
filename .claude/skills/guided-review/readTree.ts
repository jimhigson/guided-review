/* What has been read, as a tree. The only thing kept is a leaf: one file's
 * change in one stop of a review's commit bar - a commit (`<sha>:<path>`),
 * what is staged (`staged:<path>`), what is only on the disk
 * (`working:<path>`), a PR's review edits (`held:...`). Everything above a
 * leaf is worked out from the leaves under it, never kept: a file read
 * whole (its row in "all") is read when each of its changes is, a commit
 * when each of its files is, a PR when each of its rows is, every PR at
 * once when each PR is. Ticking anything ticks every leaf under it.
 *
 * Pure: leaves and ticks in, each row's leaves and state out. The worker
 * (repoWorker.ts) works a review's out with it in every snapshot.
 */

/** one file's change in one stop, in the order the stops come */
export type Leaf = {
  /** its tick key: `<stop>:<path>` */
  key: string;
  /** the stop - a commit's full sha, `staged`, `working` */
  stop: string;
  path: string;
  /** renamed in this stop, from */
  from?: string;
  /** the review whose store keeps its tick (the PR whose commit it is) */
  owner: string;
};

/** a row - a file of the review read whole - and the leaves it is made of,
    oldest first; `from` is what the file was called where they start */
export type RowLeaves = { leaves: string[]; from?: string };

/**
 * each file's leaves, by the name it has at the end: a file renamed in one
 * stop is the same file in the stops before it under its old name. Newest
 * first, so each rename is met before the stops it renames from
 */
export const rowsOfLeaves = (leaves: readonly Leaf[]): Map<string, RowLeaves> => {
  const rows = new Map<string, RowLeaves>();
  /** an older name, to the name its file has at the end */
  const became = new Map<string, string>();
  for (let index = leaves.length - 1; index >= 0; index -= 1) {
    const leaf = leaves[index];
    if (leaf === undefined) {
      continue;
    }
    const name = became.get(leaf.path) ?? leaf.path;
    const row = rows.get(name) ?? { leaves: [] };
    row.leaves.unshift(leaf.key);
    if (leaf.from !== undefined && leaf.from !== leaf.path) {
      became.set(leaf.from, name);
      row.from = leaf.from;
    }
    rows.set(name, row);
  }
  return rows;
};

/**
 * every PR at once: each file's leaves, PR by PR, from the bottom of the
 * stack up - each PR's own rows, a file renamed in one PR found in the PRs
 * below it by the name it had there
 */
export const rowsOfLayers = (layers: readonly Map<string, RowLeaves>[]): Map<string, RowLeaves> => {
  const rows = new Map<string, RowLeaves>();
  /** an older name, to the name its file has at the top */
  const became = new Map<string, string>();
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer === undefined) {
      continue;
    }
    const renamedHere = new Map<string, string>();
    for (const [path, own] of layer) {
      const name = became.get(path) ?? path;
      const row = rows.get(name) ?? { leaves: [] };
      row.leaves.unshift(...own.leaves);
      if (own.from !== undefined) {
        renamedHere.set(own.from, name);
        row.from = own.from;
      }
      rows.set(name, row);
    }
    for (const [from, name] of renamedHere) {
      became.set(from, name);
    }
  }
  return rows;
};

export type ReadState = "read" | "half" | "unread";

/**
 * a row's state from its leaves': read when every one is read as it is now,
 * unread when none is ticked at all, else half - read in part, or read and
 * changed since. A row with no leaves (nothing says what made it) is a leaf
 * itself
 */
export const stateOf = (leaves: readonly string[], ticked: ReadonlySet<string>, half: Readonly<Record<string, string>>): ReadState => {
  const ticks = leaves.filter((key) => ticked.has(key));
  if (ticks.length === 0) {
    return "unread";
  }
  return ticks.length === leaves.length && !leaves.some((key) => half[key] !== undefined) ? "read" : "half";
};

/** what a review's page is sent of its reading, and how far it has got */
export type ReadRollup = {
  /** every leaf ticked, and every row read or half */
  ticks: Record<string, true>;
  /** every half leaf and row, by the id the page asks what was read by:
      a half leaf's own tick, a half row's `since` id */
  marks: Record<string, string>;
  progress: { ticked: number; total: number; changed: number };
  /** the rows half, for their `since` ids to be worked out */
  halfRows: string[];
};

/**
 * a review's reading: its leaves' ticks, and each row's state from its
 * leaves. `since` is each half row's id of what of it has been read
 * (repoRead.ts sinceOfRow), where it is known yet
 */
export const rollUp = (
  rows: readonly string[],
  leavesOf: ReadonlyMap<string, RowLeaves>,
  ticked: ReadonlySet<string>,
  half: Readonly<Record<string, string>>,
  since: Readonly<Record<string, string>>,
): ReadRollup => {
  const ticks: Record<string, true> = {};
  const marks: Record<string, string> = {};
  for (const key of ticked) {
    ticks[key] = true;
  }
  for (const [key, id] of Object.entries(half)) {
    if (ticked.has(key)) {
      marks[key] = id;
    }
  }
  const halfRows: string[] = [];
  let read = 0;
  for (const row of rows) {
    const leaves = leavesOf.get(row)?.leaves ?? [];
    const state = leaves.length === 0 ? stateOf([row], ticked, half) : stateOf(leaves, ticked, half);
    if (state === "unread") {
      delete ticks[row];
      delete marks[row];
      continue;
    }
    ticks[row] = true;
    if (state === "read") {
      read += 1;
      delete marks[row];
    } else {
      halfRows.push(row);
      // a row that is its own leaf has its own tick's id; one made of leaves,
      // what of it has been read - until that is known, its first half leaf's
      marks[row] = (leaves.length === 0 ? half[row] : undefined) ?? since[row] ?? leaves.map((key) => half[key]).find((id) => id !== undefined) ?? "partly";
    }
  }
  return { ticks, marks, progress: { ticked: read + halfRows.length, total: rows.length, changed: halfRows.length }, halfRows };
};

/** the leaves ticking these keys of a review ticks: a row's leaves, a leaf
    itself - and a row with no leaves, the row */
export const leavesUnder = (keys: readonly string[], leavesOf: ReadonlyMap<string, RowLeaves>): string[] => [
  ...new Set(keys.flatMap((key) => {
    const leaves = leavesOf.get(key)?.leaves ?? [];
    return leaves.length === 0 ? [key] : leaves;
  })),
];

/**
 * what ticks of a file read between them: each tick, and each run of them
 * where one ends as the next begins - two commits read one after the other,
 * staged then working edits - from where the first begins to where the
 * last ends, with the ticks it is made of
 */
export const readRuns = (kept: readonly { id: string; before: string; after: string }[]): { before: string; after: string; ids: string[] }[] => {
  const runs: { before: string; after: string; ids: string[] }[] = [];
  const seen = new Set<string>();
  const walk = (before: string, after: string, used: ReadonlySet<string>): void => {
    const key = `${before.length}:${after.length}:${before}\u0000${after}`;
    if (seen.has(key) || runs.length > 200) {
      return;
    }
    seen.add(key);
    runs.push({ before, after, ids: [...used] });
    for (const tick of kept) {
      if (!used.has(tick.id) && tick.before === after && tick.before !== tick.after) {
        walk(before, tick.after, new Set([...used, tick.id]));
      }
    }
  };
  for (const tick of kept) {
    walk(tick.before, tick.after, new Set([tick.id]));
  }
  return runs;
};
