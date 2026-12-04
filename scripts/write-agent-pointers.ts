/**
 * After `tsc` and the entry shims: start every emitted declaration that has an
 * agent doc with a one-line pointer to it, so an agent reading
 * `node_modules/<pkg>/dist/**.d.ts` finds the doc.
 *
 *   dist/reactivity/signal.d.ts → agents/reactivity/llms.signal.txt
 *   dist/reactivity.d.ts (shim) → agents/reactivity/llms.index.txt
 *   dist/jsx-runtime.d.ts (shim of one file: `export * from './jsx/jsx-runtime'`) → agents/jsx/llms.jsx-runtime.txt
 *
 * Idempotent: an existing pointer line is replaced, never duplicated.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, DIST, ROOT, coveredEntries } from "./agents-map.ts";

const POINTER_PREFIX = "/** Agent docs: ";
const pkg: { name: string } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

function pointer(doc: string): string {
  const base = `node_modules/${pkg.name}/agents`;
  return `${POINTER_PREFIX}${base}/${doc} (start at ${base}/llms.txt). */`;
}

function addPointer(declaration: string, doc: string): boolean {
  if (!existsSync(declaration)) return false;
  let text = readFileSync(declaration, "utf8");
  // A `#!` line (a binary's declaration) must stay first.
  let shebang = "";
  if (text.startsWith("#!")) {
    shebang = text.slice(0, text.indexOf("\n") + 1);
    text = text.slice(shebang.length);
  }
  const body = text.startsWith(POINTER_PREFIX) ? text.slice(text.indexOf("\n") + 1) : text;
  writeFileSync(declaration, `${shebang}${pointer(doc)}\n${body}`);
  return true;
}

let written = 0;
const docByTypes = new Map<string, string>();
for (const entry of coveredEntries()) {
  if (!existsSync(join(AGENTS, entry.doc))) continue;
  docByTypes.set(entry.types, entry.doc);
  if (addPointer(join(DIST, entry.types), entry.doc)) written++;
  // A folder's index doc also names the root entry shim (dist/<folder>.d.ts).
  const shim = entry.types.match(/^(.+)\/index\.d\.ts$/);
  if (shim?.[1] && addPointer(join(DIST, `${shim[1]}.d.ts`), entry.doc)) written++;
}

// A root entry shim that re-exports one documented file (no folder index):
// `export * from './jsx/jsx-runtime';` names that file's doc.
const SINGLE_FILE_SHIM = /^export \* from '\.\/([\w/-]+)';\s*$/;
for (const name of readdirSync(DIST)) {
  if (!name.endsWith(".d.ts")) continue;
  const file = join(DIST, name);
  const text = readFileSync(file, "utf8");
  const body = text.startsWith(POINTER_PREFIX) ? text.slice(text.indexOf("\n") + 1) : text;
  const target = body.match(SINGLE_FILE_SHIM)?.[1];
  // Folder shims (`./x/index`) were handled above.
  const doc = target === undefined || target.endsWith("/index") ? undefined : docByTypes.get(`${target}.d.ts`);
  if (doc && addPointer(file, doc)) written++;
}
console.log(`  agent doc pointers in ${written} declaration files`);
