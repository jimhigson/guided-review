/* Whether this skill's own dependencies are installed - and, where they
 * aren't, saying what to run rather than failing on whichever import
 * happens to be resolved first.
 *
 * They go missing more than you'd think: an update through the skills CLI
 * (`npx skills update` / `skills add`) replaces the skill's directory,
 * node_modules and all, so every update needs an install after it, new
 * dependencies or not.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** every dependency package.json names that node_modules hasn't got */
export const missingDependencies = (skillDir: string): string[] => {
  const manifest = JSON.parse(readFileSync(join(skillDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(
    (name) => !existsSync(join(skillDir, "node_modules", name, "package.json")),
  );
};

/** throws, saying what to run, where any dependency is missing */
export const requireInstalled = (skillDir: string): void => {
  const missing = missingDependencies(skillDir);
  if (missing.length === 0) {
    return;
  }
  throw new Error(
    `the skill's dependencies aren't installed (missing ${missing.join(", ")}) - run ` +
      `\`pnpm install --ignore-workspace\` in ${skillDir}. Updating through the skills CLI replaces ` +
      "the skill's directory, node_modules with it, so it needs this after every update",
  );
};
