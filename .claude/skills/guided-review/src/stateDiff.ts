/* the review's state, as the server holds it, goes to the page as diffs: the
   whole of it once, then whatever changed, before to after, each time it
   does (liveHub.ts sends, live.ts applies). Shared by both ends, so a diff
   is read as it was made.

   A diff is a list of ops, each a path into the state and what is there now
   - a value, or nothing. Plain objects are walked key by key; anything else
   (an array, a string, a number) is replaced whole where it differs. So
   whatever has an identity - a row, a chapter, a note - is kept in an object
   by its id, never in an array: one row changing is one op, not the list.

   Applying keeps what didn't change: every object off the paths changed is
   the same object as before, so a component reading a part of the state
   (useStore with a selector) draws again only when its part changed. */

export type Path = string[];

export type DiffOp = { path: Path; value: unknown } | { path: Path; delete: true };

const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** the same, all the way down - for arrays and the like, replaced whole when
    they differ at all */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((each, at) => same(each, b[at]));
  }
  if (isPlain(a) && isPlain(b)) {
    const keys = Object.keys(a).filter((key) => a[key] !== undefined);
    return keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length && keys.every((key) => same(a[key], b[key]));
  }
  return false;
};

/** what changed from `before` to `after`, as ops. A key whose value is
    undefined is no key: JSON has no undefined */
export const diffState = (before: unknown, after: unknown, path: Path = [], ops: DiffOp[] = []): DiffOp[] => {
  if (before === after) {
    return ops;
  }
  if (isPlain(before) && isPlain(after)) {
    for (const key of Object.keys(before)) {
      if (before[key] !== undefined && after[key] === undefined) {
        ops.push({ path: [...path, key], delete: true });
      }
    }
    for (const key of Object.keys(after)) {
      if (after[key] !== undefined) {
        diffState(before[key], after[key], [...path, key], ops);
      }
    }
    return ops;
  }
  if (!same(before, after)) {
    ops.push({ path, value: after });
  }
  return ops;
};

const setIn = (node: unknown, path: Path, at: number, op: DiffOp): unknown => {
  if (at === path.length) {
    return "delete" in op ? undefined : op.value;
  }
  const key = path[at] ?? "";
  const copy: Record<string, unknown> = isPlain(node) ? { ...node } : {};
  const next = setIn(copy[key], path, at + 1, op);
  if (next === undefined) {
    delete copy[key];
  } else {
    copy[key] = next;
  }
  return copy;
};

/** the state with the ops applied - a new object along each path changed,
    the same objects everywhere else */
export const applyDiff = <State,>(state: State, ops: readonly DiffOp[]): State =>
  ops.reduce<unknown>((now, op) => setIn(now, op.path, 0, op), state) as State;

/** the value at a path, as the state has it */
export const valueAt = (state: unknown, path: Path): unknown =>
  path.reduce<unknown>((node, key) => (isPlain(node) ? node[key] : undefined), state);

/** the state with one value put at a path - what the server changes its
    state with, keeping every other object as it was */
export const withValueAt = <State,>(state: State, path: Path, value: unknown): State =>
  setIn(state, path, 0, value === undefined ? { path, delete: true } : { path, value }) as State;

/** what goes over the socket */
export type ServerMessage =
  | { type: "state"; version: number; state: unknown }
  | { type: "diff"; version: number; ops: DiffOp[] }
  | { type: "done"; id: number; status: number; result: unknown };

export type ClientMessage =
  | { type: "watch"; reviews: string[] }
  | { type: "do"; id: number; action: string; review?: string; args: Record<string, unknown> };
