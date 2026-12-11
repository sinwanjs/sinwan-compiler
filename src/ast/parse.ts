/**
 * Parse TS/TSX with oxc-parser (ESTree) and attach comments onto nodes.
 */

import { parseSync } from "oxc-parser";
import {
  isAstNode,
  type Comment,
  type File,
  type Node,
  type Program,
} from "./node";

export interface ParseOptions {
  sourceType?: "module" | "script" | "unambiguous";
  plugins?: unknown[];
  sourceFilename?: string;
  allowReturnOutsideFunction?: boolean;
  errorRecovery?: boolean;
}

function containsSpan(node: Node, start: number, end: number): boolean {
  const nodeStart = node.start ?? -1;
  const nodeEnd = node.end ?? -1;
  return nodeStart <= start && nodeEnd >= end;
}

interface OxcComment {
  type: string;
  value: string;
  start: number;
  end: number;
}

/** A node of the comment sweep: its position in start order and its span. */
interface Candidate {
  node: Node;
  index: number;
  span: number;
}

/** Whether `a` wins over `b` as a comment's container: the smaller span, then the earlier node in start order. */
function beats(a: Candidate, b: Candidate): boolean {
  return a.span < b.span || (a.span === b.span && a.index < b.index);
}

/** A binary min-heap of candidate containers, smallest span (then earliest node) on top. */
class CandidateHeap {
  private items: Candidate[] = [];

  push(item: Candidate): void {
    const items = this.items;
    items.push(item);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!beats(items[i]!, items[parent]!)) break;
      [items[i], items[parent]] = [items[parent]!, items[i]!];
      i = parent;
    }
  }

  peek(): Candidate | undefined {
    return this.items[0];
  }

  pop(): void {
    const items = this.items;
    const last = items.pop();
    if (last === undefined || items.length === 0) return;
    items[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let best = i;
      if (left < items.length && beats(items[left]!, items[best]!)) best = left;
      if (right < items.length && beats(items[right]!, items[best]!)) best = right;
      if (best === i) break;
      [items[i], items[best]] = [items[best]!, items[i]!];
      i = best;
    }
  }
}

/** The index of the first node in `nodes` (sorted by start) that starts at or after `offset`. */
function firstStartingAt(nodes: Node[], offset: number): number {
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((nodes[mid]!.start ?? 0) < offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Attach oxc comments as leadingComments / trailingComments on the nearest nodes.
 *
 * A comment's container is the smallest node spanning it (the first in start
 * order on a tie); it takes the comment as leading on the first node after
 * the comment inside that container. Comments are swept in source order with
 * a heap of the nodes open at each comment, so a large file (a bundled
 * dependency the analysis reads for reactive exports) costs O((N + C) log N),
 * not O(N × C).
 */
function attachComments(program: Program, comments: OxcComment[]): void {
  if (comments.length === 0) return;

  const nodes: Node[] = [];
  const visit = (node: Node): void => {
    if (typeof node.start === "number" && typeof node.end === "number") {
      nodes.push(node);
    }
    // oxc nodes carry no comment keys yet; this runs once, before attaching.
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item === "object" && "type" in item) {
            visit(item as Node);
          }
        }
      } else if (val && typeof val === "object" && "type" in val) {
        visit(val as Node);
      }
    }
  };
  visit(program);
  // Same start → prefer the outermost node (largest end) so comments bind to
  // MemberExpression / ExportNamedDeclaration rather than an inner Identifier.
  nodes.sort((a, b) => {
    const ds = (a.start ?? 0) - (b.start ?? 0);
    if (ds !== 0) return ds;
    return (b.end ?? 0) - (a.end ?? 0);
  });

  const ordered = comments
    .map((comment, order) => ({ comment, order }))
    .sort((a, b) => a.comment.start - b.comment.start || a.comment.end - b.comment.end || a.order - b.order);
  const containers: (Node | null)[] = new Array<Node | null>(comments.length).fill(null);
  const open = new CandidateHeap();
  let next = 0;
  for (const { comment, order } of ordered) {
    while (next < nodes.length && (nodes[next]!.start ?? 0) <= comment.start) {
      const node = nodes[next]!;
      if (node.type !== "Program") {
        open.push({ node, index: next, span: (node.end ?? 0) - (node.start ?? 0) });
      }
      next++;
    }
    let top = open.peek();
    while (top && (top.node.end ?? -1) < comment.end) {
      open.pop();
      top = open.peek();
    }
    containers[order] = top ? top.node : null;
  }

  comments.forEach((comment, order) => {
    const mapped: Comment = {
      type: comment.type === "Line" ? "CommentLine" : "CommentBlock",
      value: comment.value,
    };
    const container = containers[order] ?? null;

    // `{/* note */}`: the comment is the whole JSX expression. No other oxc
    // node can span exactly a comment.
    if (container?.type === "JSXEmptyExpression") {
      const list = (container.leadingComments ??= []) as Comment[];
      list.push(mapped);
      return;
    }

    let leading: Node | null = null;
    for (let i = firstStartingAt(nodes, comment.end); i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === "Program" || node === container) continue;
      if (container && (node.start ?? 0) > (container.end ?? -1)) break;
      if (
        container &&
        !containsSpan(container, node.start ?? 0, node.end ?? 0)
      ) {
        continue;
      }
      leading = node;
      break;
    }
    if (leading) {
      const list = (leading.leadingComments ??= []) as Comment[];
      list.push(mapped);
      return;
    }
    if (container) {
      const list = (container.innerComments ??= []) as Comment[];
      list.push(mapped);
      return;
    }
    const list = (program.trailingComments ??= []) as Comment[];
    list.push(mapped);
  });
}

/**
 * Normalize oxc's program object into our mutable Program node.
 */
export function asProgram(parsed: unknown): Program {
  if (
    !isAstNode(parsed) ||
    parsed.type !== "Program" ||
    !Array.isArray(parsed.body)
  ) {
    throw new Error("oxc-parser did not return a Program");
  }
  return {
    ...parsed,
    type: "Program",
    body: parsed.body,
    sourceType: parsed.sourceType === "script" ? "script" : "module",
  };
}

/**
 * Parse source into a File wrapper `{ type: "File", program }`.
 */
export function parse(code: string, options: ParseOptions = {}): File {
  const filename = options.sourceFilename ?? "unknown.tsx";
  const sourceType =
    options.sourceType === "script"
      ? "script"
      : options.sourceType === "unambiguous"
        ? "unambiguous"
        : "module";

  // 0.4.0 always enabled the JSX and TypeScript plugins. oxc's per-extension
  // lang would reject JSX in `.ts` / `.js` and types in `.jsx`.
  const result = parseSync(filename, code, {
    lang: "tsx",
    sourceType,
  });

  if (result.errors.length > 0 && !options.errorRecovery) {
    throw new Error(result.errors[0]!.message);
  }

  const program = asProgram(result.program);
  const comments: OxcComment[] = result.comments;
  attachComments(program, comments);

  return {
    type: "File",
    program,
    comments: comments.map((c) => ({
      type: c.type === "Line" ? "CommentLine" : "CommentBlock",
      value: c.value,
    })),
  };
}
