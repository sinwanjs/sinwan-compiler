/**
 * Agent docs map: one doc per source file.
 *
 *   src/<dir>/<name>.ts(x)  ↔  agents/<dir>/llms.<name>.txt  ↔  dist/<dir>/<name>.d.ts
 *
 * Folders listed in `GROUPED` share one doc for all their files, named after
 * the folder (a unit split into files, such as `src/ast/*` ↔ `agents/ast/llms.ast.txt`):
 *
 *   src/<group>/*.ts  ↔  agents/<group>/llms.<group>.txt
 *
 * `agents/llms.txt` is the root index. Only the folders listed in `COVERED`
 * are checked and get `.d.ts` pointers. A `COVERED` entry can also be one
 * top-level file (`types.ts` ↔ `agents/llms.types.txt`) or `"."`: every
 * top-level file of `src/` (not its folders), docs at the top of `agents/`.
 *
 * Shared by `check-agents.ts` (CI, prepublish) and `write-agent-pointers.ts`
 * (build). Keep this file self-contained so other Sinwan packages can copy it.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export const SRC = join(ROOT, "src");
export const AGENTS = join(ROOT, "agents");
export const DIST = join(ROOT, "dist");
export const ROOT_INDEX = join(AGENTS, "llms.txt");

/** `src/` folders, top-level files, or `"."` (all top-level files) that are documented (relative, `/`-separated). */
export const COVERED: readonly string[] = [".", "image", "ast"];

/**
 * Folders (relative to `src/`, `/`-separated) whose files share one doc,
 * `<folder>/llms.<folder name>.txt`. `*` matches one folder name. A grouped
 * doc's `> Source:` line names the folder and lists its files.
 */
export const GROUPED: readonly string[] = ["ast"];

/** Headings every doc must have, in this order. */
export const TEMPLATE_HEADINGS: readonly string[] = [
  "## Purpose",
  "## API",
  "## How it works",
  "## Examples",
  "## Pitfalls",
  "## Related",
];

export interface DocEntry {
  /** Source path relative to the package root, `/`-separated (`src/reactivity/signal.ts`). */
  source: string;
  /** Doc path relative to `agents/` (`reactivity/llms.signal.txt`). */
  doc: string;
  /** Emitted declaration relative to `dist/` (`reactivity/signal.d.ts`). */
  types: string;
}

const SOURCE_FILE = /\.(ts|tsx)$/;
const SKIPPED_SOURCE = /(\.d\.ts|\.test\.tsx?|\.spec\.tsx?)$/;

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function walk(dir: string, filter: (path: string) => boolean, recursive = true): string[] {
  if (!existsSync(dir)) return [];
  // A covered top-level file (`types.ts`).
  if (!statSync(dir).isDirectory()) return filter(dir) ? [dir] : [];
  const found: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (recursive) found.push(...walk(path, filter));
    } else if (filter(path)) found.push(path);
  }
  return found;
}

/** `"."` in `COVERED`: the top-level files only. */
const TOP_LEVEL = ".";

function folderMatches(folder: string, pattern: string): boolean {
  const a = folder.split("/");
  const b = pattern.split("/");
  return a.length === b.length && b.every((part, i) => part === "*" || part === a[i]);
}

/** The folder of a source path (relative to `src/`), or "" at the top level. */
function folderOf(sourceInSrc: string): string {
  const at = sourceInSrc.lastIndexOf("/");
  return at === -1 ? "" : sourceInSrc.slice(0, at);
}

/** True when the file's folder shares one doc (`GROUPED`). */
export function isGrouped(sourceInSrc: string): boolean {
  const folder = folderOf(sourceInSrc);
  return folder !== "" && GROUPED.some((pattern) => folderMatches(folder, pattern));
}

/** The doc path (relative to `agents/`) for a source path relative to `src/`. */
export function docPathFor(sourceInSrc: string): string {
  const parts = sourceInSrc.split("/");
  const file = parts.pop() ?? "";
  if (isGrouped(sourceInSrc)) {
    return [...parts, `llms.${parts[parts.length - 1]}.txt`].join("/");
  }
  const name = file.replace(SOURCE_FILE, "");
  return [...parts, `llms.${name}.txt`].join("/");
}

/** Every source file in the covered folders, with its doc and declaration paths. */
export function coveredEntries(): DocEntry[] {
  const entries: DocEntry[] = [];
  for (const folder of COVERED) {
    const files = walk(
      join(SRC, folder),
      (path) => SOURCE_FILE.test(path) && !SKIPPED_SOURCE.test(path),
      folder !== TOP_LEVEL,
    );
    for (const file of files) {
      const inSrc = toPosix(relative(SRC, file));
      entries.push({
        source: `src/${inSrc}`,
        doc: docPathFor(inSrc),
        types: inSrc.replace(SOURCE_FILE, ".d.ts"),
      });
    }
  }
  return entries;
}

/** Every `llms.*.txt` doc inside the covered folders (relative to `agents/`). */
export function coveredDocs(): string[] {
  return COVERED.flatMap((folder) => {
    if (SOURCE_FILE.test(folder)) {
      // A top-level file's doc sits in `agents/` itself.
      const doc = docPathFor(folder);
      return existsSync(join(AGENTS, doc)) ? [doc] : [];
    }
    return walk(
      join(AGENTS, folder),
      (path) => /\/llms\.[^/]+\.txt$/.test(toPosix(path)),
      folder !== TOP_LEVEL,
    ).map((path) =>
      toPosix(relative(AGENTS, path)),
    );
  });
}

/**
 * Names a source file exports: declarations (`export function|const|let|var|class|interface|type|enum NAME`)
 * and export lists (`export { a, b as c }`, with or without `from`, `type`). `export *` and
 * `x as default` add no names. Only the first name of `export const a = 1, b = 2` is read:
 * write one declaration per `export` in documented folders.
 */
export function exportedNames(source: string): string[] {
  const names = new Set<string>();
  const declaration =
    /^export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of source.matchAll(declaration)) {
    if (match[1]) names.add(match[1]);
  }
  const list = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
  for (const match of source.matchAll(list)) {
    for (const item of (match[1] ?? "").split(",")) {
      const parts = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      const name = (parts[1] ?? parts[0] ?? "").trim();
      if (name && name !== "default") names.add(name);
    }
  }
  return [...names];
}
