import { describe, expect, it } from "bun:test";
import { parse } from "../src/ast";
import { isAstNode, type Node } from "../src/ast/node";

/** A module of `count` documented functions, each with a commented body: as many comments as functions, about 40 nodes per function. */
function documentedModule(count: number): string {
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    parts.push(`/** Doubles item ${i}. */
export function f${i}(value: number): number {
  // inner ${i}
  const next = value * 2 + ${i};
  return next > 10 ? next - 1 : next + 1;
}`);
  }
  return parts.join("\n");
}

/** The values of the leading comments on every node of `root`, in source order. */
function leadingValues(root: Node): string[] {
  const out: { start: number; values: string[] }[] = [];
  const seen = new Set<Node>();
  const walk = (node: Node): void => {
    if (seen.has(node)) return;
    seen.add(node);
    const comments = node.leadingComments;
    if (Array.isArray(comments) && comments.length > 0) {
      out.push({ start: node.start ?? 0, values: comments.map((comment) => String(comment.value).trim()) });
    }
    for (const key of Object.keys(node)) {
      if (key.endsWith("Comments")) continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (isAstNode(item)) walk(item);
      } else if (isAstNode(value)) {
        walk(value);
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.start - b.start).flatMap((entry) => entry.values);
}

describe("comment attachment scales with the file", () => {
  it("attaches the comments of a large file in well under a second per thousand functions", () => {
    const code = documentedModule(4000);
    const started = performance.now();
    const file = parse(code, { sourceFilename: "large.ts" });
    const elapsed = performance.now() - started;
    const values = leadingValues(file.program);
    expect(values).toHaveLength(8000);
    expect(values.slice(0, 2)).toEqual(["* Doubles item 0.", "inner 0"]);
    expect(values.slice(-2)).toEqual(["* Doubles item 3999.", "inner 3999"]);
    expect(elapsed).toBeLessThan(3000);
  });

  it("keeps a trailing comment of a block inside it, and a comment after the last statement on the program", () => {
    const file = parse("function f() {\n  run();\n  // end of f\n}\nconst x = 1;\n// end of file\n", { sourceFilename: "edges.ts" });
    const [fn] = file.program.body;
    const body = isAstNode(fn) && isAstNode(fn.body) ? fn.body : null;
    const inner = body && Array.isArray(body.innerComments) ? body.innerComments : [];
    expect(inner.map((comment: { value: string }) => comment.value.trim())).toEqual(["end of f"]);
    expect(file.program.trailingComments?.map((comment) => comment.value.trim())).toEqual(["end of file"]);
  });
});
