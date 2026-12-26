/* commits remade under the page - amended, rebased, reworded, its review
   edits committed or carried onto a rewritten commit, from the page or
   anywhere else - as the server saw them, old to new (its `rewrites`, in the
   page's state). With them the page carries what the reader was doing across
   a rewrite, rather than starting over: the stop being read becomes what it
   was remade as, and a row reading a commit stays the same row - its open
   diff, its fold, its editor - reading what that commit became.

   For that a commit's rows and chapters go by its identity: the first name
   the page knew it by, followed through every rewrite seen since. Kept for
   the tab's life (sessionStorage), so a reload finds its place by the same
   names. */

const storageKey = "guided-review:identities";
const kept = 400;

const identities = new Map<string, string>(
  (() => {
    try {
      return Object.entries(JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") as Record<string, string>);
    } catch {
      return [];
    }
  })(),
);

let known: Readonly<Record<string, string>> = {};
let tookFirst = false;

/** a commit (or a stop's key) by the name the page first knew it by */
export const identityOf = (key: string): string => identities.get(key) ?? key;

/** the keys given, each by its identity - but by its own key where two of
    them would share one, so no two rows or chapters ever have the same */
export const identitiesOf = (keys: readonly string[]): Map<string, string> => {
  const distinct = [...new Set(keys)];
  const named = new Map(distinct.map((key) => [key, identityOf(key)]));
  const count = new Map<string, number>();
  for (const name of named.values()) {
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  for (const [key, name] of named) {
    if ((count.get(name) ?? 0) > 1) {
      named.set(key, key);
    }
  }
  return named;
};

/** what a commit (or a stop) became, followed to the newest rewrite seen -
    or itself, where it wasn't rewritten */
export const rewrittenTo = (key: string): string => {
  let at = key;
  for (let step = 0; step < 50; step += 1) {
    const next = known[at];
    if (next === undefined || next === at) {
      return at;
    }
    at = next;
  }
  return at;
};

/**
 * the server's rewrites, as they are now: each new commit takes the
 * identity of the one it was remade from. Where two were remade as one - an
 * amend makes one commit of the commit and its review edits - the one being
 * read wins, so that is the row that stays. `reading`: the stop being read
 */
export const takeRewrites = (next: Readonly<Record<string, string>> | undefined, reading: string | undefined): void => {
  if (next === undefined || next === known) {
    return;
  }
  const before = known;
  known = next;
  // the first: what the page loaded with is as the server had it then, and
  // its rows are named by it already - only a rewrite after that renames
  if (!tookFirst) {
    tookFirst = true;
    return;
  }
  let changed = false;
  const preferred = reading === undefined ? undefined : identityOf(reading);
  for (const [from, to] of Object.entries(next)) {
    if (before[from] === to || from === to) {
      continue;
    }
    const name = identityOf(from);
    const had = identities.get(to);
    if (had === undefined || name === preferred) {
      identities.set(to, name);
      changed = true;
    }
  }
  if (!changed) {
    return;
  }
  for (const key of identities.keys()) {
    if (identities.size <= kept) {
      break;
    }
    identities.delete(key);
  }
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(identities)));
  } catch {
    // storage full or refused: the page still carries it while it is open
  }
};
