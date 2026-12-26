/* the two halves of a changed file's path, split the same way everywhere it
   needs splitting - the filename to read, and the directory it lives in */

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const dirname = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/** for each path that shares its filename with another of these: the fewest
    of its directories, nearest the file first, that tell it apart from every
    other with that name - "fetching" for .claude/skills/fetching/SKILL.md
    beside .claude/skills/guided-review/SKILL.md, or more where one directory
    isn't enough. A path whose name is its own isn't in the map, nor is one
    with no directory left to show */
export const distinguishingDirs = (paths: string[]): Map<string, string> => {
  const byName = new Map<string, string[][]>();
  for (const path of new Set(paths)) {
    const name = basename(path);
    byName.set(name, [...(byName.get(name) ?? []), path.split("/")]);
  }
  const dirs = new Map<string, string>();
  for (const same of byName.values()) {
    if (same.length < 2) {
      continue;
    }
    for (const segments of same) {
      const tail = (of: string[], count: number): string => of.slice(-count).join("/");
      let count = 2;
      while (count < segments.length && same.some((other) => other !== segments && tail(other, count) === tail(segments, count))) {
        count++;
      }
      const dir = segments.slice(-count, -1).join("/");
      if (dir !== "") {
        dirs.set(segments.join("/"), dir);
      }
    }
  }
  return dirs;
};
