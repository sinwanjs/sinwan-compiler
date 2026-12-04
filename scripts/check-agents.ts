/**
 * Checks the agent docs (`agents/`) against the source, for the folders in
 * `COVERED` (scripts/agents-map.ts). Fails when:
 *   - a source file has no doc, or a doc has no source file;
 *   - a doc misses its title, its `> Source:` line or a template heading;
 *     a grouped doc's Source line must name its folder and each of its files;
 *   - a doc does not mention a name its source file exports (drift guard);
 *   - `agents/llms.txt` links a missing doc, or does not link a covered doc.
 *
 *   bun run check:agents
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENTS,
  COVERED,
  ROOT,
  ROOT_INDEX,
  TEMPLATE_HEADINGS,
  coveredDocs,
  coveredEntries,
  exportedNames,
  isGrouped,
} from "./agents-map.ts";

const problems: string[] = [];
const entries = coveredEntries();
const expectedDocs = new Set(entries.map((entry) => entry.doc));

function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[$.]/g, "\\$&");
  return new RegExp(`(^|[^\\w$])${escaped}([^\\w$]|$)`).test(text);
}

const structureChecked = new Set<string>();

for (const entry of entries) {
  const docFile = join(AGENTS, entry.doc);
  if (!existsSync(docFile)) {
    if (!structureChecked.has(entry.doc)) {
      problems.push(`missing doc: agents/${entry.doc} (for ${entry.source})`);
    }
    structureChecked.add(entry.doc);
    continue;
  }
  const doc = readFileSync(docFile, "utf8");
  const lines = doc.split("\n");

  // Title and headings: once per doc (a grouped doc has several entries).
  if (!structureChecked.has(entry.doc)) {
    structureChecked.add(entry.doc);
    if (!lines[0]?.startsWith("# ")) problems.push(`agents/${entry.doc}: first line must be the "# " title`);
    let from = 0;
    for (const heading of TEMPLATE_HEADINGS) {
      const at = lines.findIndex((line, index) => index >= from && line.trim() === heading);
      if (at === -1) problems.push(`agents/${entry.doc}: missing or out-of-order heading "${heading}"`);
      else from = at + 1;
    }
  }

  const inSrc = entry.source.replace(/^src\//, "");
  if (isGrouped(inSrc)) {
    const folder = entry.source.slice(0, entry.source.lastIndexOf("/") + 1);
    const file = entry.source.slice(folder.length);
    const sourceLine = lines.find((line) => line.startsWith(`> Source: ${folder} `));
    if (!sourceLine) {
      problems.push(`agents/${entry.doc}: missing "> Source: ${folder} (files…) · …" line`);
    } else if (!mentions(sourceLine, file)) {
      problems.push(`agents/${entry.doc}: the Source line does not list ${file}`);
    }
  } else if (!doc.includes(`> Source: ${entry.source} `)) {
    problems.push(`agents/${entry.doc}: missing "> Source: ${entry.source} · …" line`);
  }

  const source = readFileSync(join(ROOT, entry.source), "utf8");
  for (const name of exportedNames(source)) {
    if (!mentions(doc, name)) problems.push(`agents/${entry.doc}: export "${name}" of ${entry.source} is not documented`);
  }
}

for (const doc of coveredDocs()) {
  if (!expectedDocs.has(doc)) problems.push(`orphan doc: agents/${doc} has no source file`);
}

if (!existsSync(ROOT_INDEX)) {
  problems.push("missing root index: agents/llms.txt");
} else {
  const index = readFileSync(ROOT_INDEX, "utf8");
  const links = new Set<string>();
  for (const match of index.matchAll(/\]\(([^)\s]+\.txt)\)/g)) {
    const link = match[1] ?? "";
    links.add(link);
    if (!existsSync(join(AGENTS, link))) problems.push(`agents/llms.txt links a missing file: ${link}`);
  }
  for (const doc of expectedDocs) {
    if (!links.has(doc)) problems.push(`agents/llms.txt does not link agents/${doc}`);
  }
}

if (problems.length > 0) {
  console.error(`Agent docs are out of date (${problems.length}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Agent docs OK: ${new Set(entries.map((entry) => entry.doc)).size} docs for ${entries.length} files in ${COVERED.join(", ")}.`,
);
