/**
 * SinwanJS Compiler — Reactive JSX Expression Wrapping
 *
 * Wraps JSX expressions that read reactive values in zero-arity arrow
 * functions so the runtime renderer can create an effect and update the DOM
 * when the value changes.
 *
 * Supported reactive sources:
 *   - `createMutable` / `createStore` from `sinway`
 *   - `signal` / `computed` from `sinwan/reactivity`
 *   - `useState` from `sinwan/react`, and the other `sinwan/react` hooks that
 *     return getters (`useReducer`, `useOptimistic`, `useTransition`,
 *     `useActionState`, `useDeferredValue`, `useSyncExternalStore`,
 *     `useFormStatus`)
 *   - `.value` reads of signals returned from other modules (`useTheme`,
 *     `inject`, custom hooks) even when those identifiers were not created
 *     by a local `signal()` call
 *   - zero-arity getter calls returned from hooks (`counter()`, `api.count()`)
 *     the same way local `useState` getters (`count()`) are wrapped
 *
 * Example:
 *   <p>{state.name}</p>        → <p>{() => state.name}</p>
 *   <p>{count.value}</p>        → <p>{() => count.value}</p>
 *   <p>{getCount()}</p>         → <p>{() => getCount()}</p>
 */

import * as t from "./ast/types";
import {
  traverse,
  singlePath,
  type Binding as AstBinding,
  type NodePath,
  type TraverseOptions,
} from "./ast/traverse";
import * as path from "path";
import { parse } from "./ast/parse";
import * as fs from "fs";

import { loadMetadata } from "./analyze";
import {
  createReporter,
  warnDiagnostic,
  type Reporter,
} from "./diagnostics";

// ─── Reactive source import tracking ───────────────────────

export interface ImportNames {
  createMutable: Set<string>;
  createStore: Set<string>;
  /** sinway `persistStore`: a store tuple like `createStore`, its third element is the persist API. */
  persistStore: Set<string>;
  signal: Set<string>;
  computed: Set<string>;
  useState: Set<string>;
  useFetch: Set<string>;
  cc: Set<string>;
  /**
   * `sinwan/react` hooks that return a getter or an object of getters
   * (`useDeferredValue`, `useSyncExternalStore`, `useFormStatus`): their calls
   * in JSX (`deferred()`, `pending()`) are getter reads.
   */
  reactHooks: Set<string>;
  /** Module-level objects whose member calls are reactive (`i18n.t("x")`); see `collectReactiveImports`. */
  reactiveObjects: Set<string>;
  /** Module-level or imported sinway stores: property reads are reactive (`cart.items.length`). */
  reactiveStores: Set<string>;
  /** Module-level or imported `createStore` handles: `api.store.<x>` reads are reactive. */
  reactiveStoreApis: Set<string>;
  /** Module-level functions whose calls are reactive (`t("x")`). */
  reactiveFunctions: Set<string>;
}

const REACTIVE_SOURCE_MODULES: Record<string, Set<string>> = {
  sinway: new Set(["createMutable", "createStore", "persistStore"]),
  "sinwan/reactivity": new Set(["signal", "computed"]),
  "sinwan/react": new Set([
    "useState",
    "useReducer",
    "useOptimistic",
    "useTransition",
    "useActionState",
    "useDeferredValue",
    "useSyncExternalStore",
    "useFormStatus",
  ]),
  "sinwan/hook": new Set(["useFetch"]),
  // The router and its live views: every property read on them is reactive
  // (`router.path`, `params.id`, `query.get("q")`), like a sinway store.
  "sinwan-router": new Set(["useRouter", "createRouter", "useParams", "useSearchParams"]),
};

function addImportLocal(
  names: ImportNames,
  imported: string,
  local: string,
): void {
  switch (imported) {
    case "createMutable":
    case "createStore":
    case "persistStore":
    case "signal":
    case "computed":
    case "useState":
    case "useFetch":
    case "cc":
      names[imported].add(local);
      break;
    // Same shape as `useState`: an array whose first element is a getter.
    case "useReducer":
    case "useOptimistic":
    case "useTransition":
    case "useActionState":
      names.useState.add(local);
      break;
    case "useDeferredValue":
    case "useSyncExternalStore":
    case "useFormStatus":
      names.reactHooks.add(local);
      break;
    // sinwan-router: the result is read like a `createMutable` store.
    case "useRouter":
    case "createRouter":
    case "useParams":
    case "useSearchParams":
      names.createMutable.add(local);
      break;
  }
}

const COMPONENT_FACTORY_MODULES: Record<string, Set<string>> = {
  sinwan: new Set(["cc"]),
  "sinwan/component": new Set(["cc"]),
};

// ─── Built-in component reactive prop registry ─────────────

interface BuiltinComponentEntry {
  readonly reactiveProps: ReadonlySet<string>;
}

const BUILTIN_REACTIVE_PROPS: ReadonlyMap<string, BuiltinComponentEntry> =
  new Map([
    ["For", { reactiveProps: new Set(["each"]) }],
    ["Show", { reactiveProps: new Set(["when"]) }],
    ["Switch", { reactiveProps: new Set(["when"]) }],
    ["Match", { reactiveProps: new Set(["when"]) }],
    ["Index", { reactiveProps: new Set(["each"]) }],
    ["Key", { reactiveProps: new Set(["when"]) }],
    ["Dynamic", { reactiveProps: new Set(["component"]) }],
    ["Visible", { reactiveProps: new Set(["when", "style"]) }],
    ["Portal", { reactiveProps: new Set(["mount"]) }],
    ["Virtual", { reactiveProps: new Set(["each"]) }],
    ["Activity", { reactiveProps: new Set(["mode"]) }],
  ]);

function isBuiltinReactiveProp(
  componentName: string,
  attrName: string,
): boolean {
  const entry = BUILTIN_REACTIVE_PROPS.get(componentName);
  if (!entry) return false;
  return entry.reactiveProps.has(attrName);
}

/**
 * True when the expression is only passing a reactive container through
 * (`count`, `user`, `state`) rather than reading it (`count.value`,
 * `checked.value ? "On" : "Off"`). Those objects must stay unwrapped so the
 * child can subscribe itself; wrapping would turn a live proxy/signal into a
 * getter of the same object.
 */
function isReactiveContainerPassThrough(
  expr: t.Expression,
  scope: ReactiveScope,
): boolean {
  let node: t.Node = t.unwrapParens(expr);
  while (t.isTSNonNullExpression(node)) {
    node = node.expression;
  }
  if (!t.isIdentifier(node)) return false;
  const binding = scope.bindings.get(node.name);
  if (!binding) return false;
  return binding.kind === "mutable" || binding.kind === "prop";
}

export function trackReactiveImports(
  ast: t.Node,
  options: {
    filename?: string;
    resolveImport?: (source: string, fromFile: string) => string | null;
  } = {},
): ImportNames {
  const reactive = collectReactiveImports(ast, options.filename, options.resolveImport);
  const names: ImportNames = {
    createMutable: new Set(),
    createStore: new Set(),
    persistStore: new Set(),
    signal: new Set(),
    computed: new Set(),
    useState: new Set(),
    useFetch: new Set(),
    cc: new Set(),
    reactHooks: new Set(),
    reactiveObjects: reactive.objects,
    reactiveStores: reactive.stores,
    reactiveStoreApis: reactive.storeApis,
    reactiveFunctions: reactive.functions,
  };

  traverse(ast, {
    ImportDeclaration(path: any) {
      const source = t.moduleSourceValue(path.node.source);
      if (!source) return;
      const reactiveAllowed = REACTIVE_SOURCE_MODULES[source];
      const componentAllowed = COMPONENT_FACTORY_MODULES[source];
      if (!reactiveAllowed && !componentAllowed) return;

      for (const spec of path.node.specifiers ?? []) {
        if (!t.isImportSpecifier(spec)) continue;
        const imported = t.importedBindingName(spec.imported);
        if (imported && reactiveAllowed?.has(imported)) {
          addImportLocal(names, imported, spec.local.name);
        } else if (imported && componentAllowed?.has(imported)) {
          names.cc.add(spec.local.name);
        }
      }
    },
  });

  return names;
}

// ─── @sinwan-pure JSDoc import detection ─────────────────

/**
 * Kind of a pure export, determining how it can be called:
 * - "function": direct call `cn(...)` — `export function cn()` or `export const cn = () =>`
 * - "class": member call `Utils.merge(...)` — `export class Utils { static merge() }`
 * - "object": member call `helpers.merge(...)` — `export const helpers = { merge: () => }`
 */
type PureExportKind = "function" | "class" | "object";

/**
 * Pure import info collected for the current file.
 * - `direct`: local names of pure imported functions (named or default)
 *   → `cn(...)` is a pure call
 * - `namespace`: namespace local name → set of pure member names
 *   → `ns.cn(...)` is a pure call when `cn` is in the set
 * - `member`: local names of pure imported classes/objects
 *   → `Utils.merge(...)` or `helpers.merge(...)` is a pure call (any member)
 */
interface PureImports {
  direct: Set<string>;
  namespace: Map<string, Set<string>>;
  member: Set<string>;
}

/** A per-file scan, valid while every file it read keeps its modification time. */
interface FileScan<T> {
  value: T;
  stamps: Map<string, number>;
}

let stampMemo: Map<string, number> | null = null;

/**
 * Runs `fn` with each file's modification time read once: one compile treats the files it reads as unchanged while it
 * runs, so the scans it checks for freshness share their `stat` calls.
 */
export function withStampMemo<T>(fn: () => T): T {
  if (stampMemo) return fn();
  stampMemo = new Map();
  try {
    return fn();
  } finally {
    stampMemo = null;
  }
}

/**
 * Runs `fn` with a memo of its own and returns the modification time of every file it checked: the files whose cached
 * scans (`@sinwan-pure`, `@sinwan-reactive`, stores) the result depends on. Internal: `TransformCache`.
 */
export function captureStamps<T>(fn: () => T): { value: T; stamps: Map<string, number> } {
  const outer = stampMemo;
  const memo = new Map<string, number>();
  stampMemo = memo;
  try {
    return { value: fn(), stamps: memo };
  } finally {
    stampMemo = outer;
  }
}

const NODE_MODULES = `${path.sep}node_modules${path.sep}`;

/**
 * The file whose modification time stands for `file`: itself, or for a file of an installed package its
 * `package.json`, which a reinstall rewrites. A barrel such as `lucide` re-exports thousands of files; checking one
 * file per package keeps the scans that follow it cheap.
 */
function stampTarget(file: string): string {
  const index = file.lastIndexOf(NODE_MODULES);
  if (index < 0) return file;
  const start = index + NODE_MODULES.length;
  const parts = file.slice(start).split(path.sep);
  const name = parts[0]?.startsWith("@") ? `${parts[0]}${path.sep}${parts[1] ?? ""}` : (parts[0] ?? "");
  return `${file.slice(0, start)}${name}${path.sep}package.json`;
}

/** The stamps of a scan that read only `file`, keyed by its {@link stampTarget}. */
function ownStamp(file: string): Map<string, number> {
  return new Map([[stampTarget(file), fileStamp(file)]]);
}

/** A file's modification time in milliseconds (an installed package's `package.json` for its files), or -1 when it does not exist. */
export function fileStamp(file: string): number {
  const target = stampTarget(file);
  const memo = stampMemo?.get(target);
  if (memo !== undefined) return memo;
  const stamp = fs.statSync(target, { throwIfNoEntry: false })?.mtimeMs ?? -1;
  stampMemo?.set(target, stamp);
  return stamp;
}

/** The cached scan of `file`, unless it or a file it re-exports from changed. */
function freshScan<T>(
  cache: Map<string, FileScan<T>>,
  file: string,
): FileScan<T> | undefined {
  const entry = cache.get(file);
  if (!entry) return undefined;
  for (const [stamped, mtime] of entry.stamps) {
    if (fileStamp(stamped) !== mtime) return undefined;
  }
  return entry;
}

function mergeStamps(into: Map<string, number>, from: Map<string, number>): void {
  for (const [file, mtime] of from) into.set(file, mtime);
}

const pureImportCache = new Map<string, FileScan<Map<string, PureExportKind>>>();

function pureExportsOf(
  filePath: string,
  resolveImport?:
    | ((source: string, fromFile: string) => string | null)
    | undefined,
  depth = 0,
): FileScan<Map<string, PureExportKind>> {
  const cached = freshScan(pureImportCache, filePath);
  if (cached) return cached;
  const scan = scanPureExports(filePath, resolveImport, depth);
  pureImportCache.set(filePath, scan);
  return scan;
}
const PURE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
];

function tryResolveFile(base: string): string | null {
  // If the path already has a recognized extension, check it directly.
  // `fs.existsSync` never throws (it returns false on any error).
  if (PURE_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return fs.existsSync(base) ? base : null;
  }
  for (const ext of PURE_EXTENSIONS) {
    if (fs.existsSync(base + ext)) return base + ext;
  }
  return null;
}

function tryResolveIndex(dir: string): string | null {
  for (const ext of PURE_EXTENSIONS) {
    const candidate = path.join(dir, "index") + ext;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a relative import (`./foo`, `../bar`) to a file path.
 * Tries the exact path with extensions, then `index` in the directory.
 */
function tryResolveRelative(source: string, fromFile: string): string | null {
  const base = path.resolve(path.dirname(fromFile), source);
  return tryResolveFile(base) ?? tryResolveIndex(base);
}

/**
 * Resolve a bare specifier (`clsx`, `sinwan/reactivity`, `@scope/pkg`)
 * by walking up the directory tree looking for `node_modules/<pkg>`.
 * Reads `package.json` to find the entry point (`exports`, `module`,
 * `main`, `source`). Handles subpath exports (`pkg/sub`).
 */
function tryResolveBare(source: string, fromFile: string): string | null {
  const parts = source.split("/");
  const pkgName = source.startsWith("@")
    ? `${parts[0]}/${parts[1]}`
    : parts[0]!;
  const subpath = parts.slice(source.startsWith("@") ? 2 : 1).join("/");

  let dir = path.dirname(fromFile);
  for (let i = 0; i < 30; i++) {
    const nodeModules = path.join(dir, "node_modules", pkgName);
    if (fs.existsSync(nodeModules)) {
      return resolvePackageEntry(nodeModules, subpath);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve a package entry point from its directory.
 * Reads `package.json` and checks `exports`, `module`, `main`, `source`
 * fields. For subpath exports, matches the `./subpath` key.
 * Falls back to `src/` or `dist/` directories for source resolution.
 */
function resolvePackageEntry(pkgDir: string, subpath: string): string | null {
  let pkgJson: Record<string, unknown>;
  try {
    pkgJson = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "package.json"), "utf-8"),
    );
  } catch {
    return null;
  }

  // Try exports field — handles both subpath ("./sub") and main (".") keys,
  // including conditional exports ({ import: "...", default: "..." }).
  if (typeof pkgJson.exports === "object" && pkgJson.exports) {
    const exports = pkgJson.exports as Record<
      string,
      string | Record<string, string>
    >;
    const exportKey = subpath ? `./${subpath}` : ".";
    const entry = exports[exportKey];
    if (typeof entry === "string") {
      const resolved = tryResolveFile(path.resolve(pkgDir, entry));
      if (resolved) return resolved;
    } else if (entry && typeof entry === "object") {
      // Conditional exports: { ".": { import: "./index.mjs", default: "./index.js" } }
      for (const condValue of Object.values(entry)) {
        if (typeof condValue === "string") {
          const resolved = tryResolveFile(path.resolve(pkgDir, condValue));
          if (resolved) return resolved;
        }
      }
    }
  }

  // Try main exports for bare package name (no subpath)
  if (!subpath) {
    for (const field of ["source", "module", "main", "types"]) {
      const entry = pkgJson[field];
      if (typeof entry === "string") {
        const resolved = tryResolveFile(path.resolve(pkgDir, entry));
        if (resolved) return resolved;
      }
    }
    // Try root index
    const indexResolved = tryResolveIndex(pkgDir);
    if (indexResolved) return indexResolved;
  }

  // Try common source directories for subpath or fallback
  if (subpath) {
    for (const srcDir of ["src", "dist", "."]) {
      const base = path.join(pkgDir, srcDir, subpath);
      const resolved = tryResolveFile(base) ?? tryResolveIndex(base);
      if (resolved) return resolved;
    }
  }

  return null;
}

/**
 * Resolve any import — relative or bare specifier — to a file path.
 * Uses `resolveImport` callback if provided (by plugins), otherwise
 * falls back to direct filesystem resolution.
 */
function resolveAnyImport(
  source: string,
  fromFile: string,
  resolveImport:
    | ((source: string, fromFile: string) => string | null)
    | undefined,
): string | null {
  if (resolveImport) {
    try {
      const resolved = resolveImport(source, fromFile);
      if (resolved) return resolved;
    } catch {}
  }
  if (source.startsWith(".")) {
    return tryResolveRelative(source, fromFile);
  }
  return tryResolveBare(source, fromFile);
}

/**
 * Scan a file for exported declarations annotated with @sinwan-pure JSDoc.
 * Also follows re-exports: if `export { cn } from "./utils"` is found, the
 * compiler resolves `./utils` and scans it recursively. This handles barrel
 * files (`index.ts` re-exports from `utils.ts`).
 *
 * `resolveImport` is threaded through for re-export resolution. Without it,
 * the compiler falls back to direct filesystem resolution.
 *
 * `depth` limits recursion to prevent infinite loops on circular re-exports.
 */
function scanPureExports(
  filePath: string,
  resolveImport?:
    | ((source: string, fromFile: string) => string | null)
    | undefined,
  depth = 0,
): FileScan<Map<string, PureExportKind>> {
  const pure = new Map<string, PureExportKind>();
  const scan = { value: pure, stamps: ownStamp(filePath) };
  if (depth > 10) return scan; // prevent infinite re-export cycles
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf-8");
  } catch {
    return scan;
  }
  let ast: t.Node;
  try {
    ast = parse(code, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      sourceFilename: filePath,
    });
  } catch {
    return scan;
  }
  const hasPureJSDoc = (node: any): boolean =>
    node?.leadingComments?.some(
      (c: any) => c.type === "CommentBlock" && c.value.includes("@sinwan-pure"),
    ) ?? false;

  traverse(ast, {
    ExportNamedDeclaration(p: any) {
      // Case 1: Direct declaration with @sinwan-pure JSDoc
      //   /** @sinwan-pure */ export function cn(...) {}   → "function"
      //   /** @sinwan-pure */ export const merge = () =>   → "function"
      //   /** @sinwan-pure */ export const helpers = { ... } → "object"
      //   /** @sinwan-pure */ export class Utils { ... }    → "class"
      if (hasPureJSDoc(p.node)) {
        const decl = p.node.declaration;
        if (t.isFunctionDeclaration(decl) && t.isIdentifier(decl.id)) {
          pure.set(decl.id.name, "function");
        } else if (t.isClassDeclaration(decl) && t.isIdentifier(decl.id)) {
          pure.set(decl.id.name, "class");
        } else if (t.isVariableDeclaration(decl)) {
          for (const d of decl.declarations) {
            if (!t.isIdentifier(d.id)) continue;
            const init = d.init;
            if (t.isObjectExpression(init)) {
              pure.set(d.id.name, "object");
            } else {
              // Arrow function, function expression, or other — treat as function
              pure.set(d.id.name, "function");
            }
          }
        }
      }

      // Case 2: Re-export from another module
      //   export { cn } from "./utils";
      //   export { cn as merge } from "./utils";
      //   export { default } from "./utils";
      //   export { default as merge } from "./utils";
      // The compiler resolves the source and scans it recursively.
      const source = t.moduleSourceValue(p.node.source);
      if (source && p.node.specifiers) {
        const resolved = resolveAnyImport(source, filePath, resolveImport);
        if (resolved) {
          const nested = pureExportsOf(resolved, resolveImport, depth + 1);
          mergeStamps(scan.stamps, nested.stamps);
          const reExportPure = nested.value;
          for (const spec of p.node.specifiers ?? []) {
            if (!t.isExportSpecifier(spec)) continue;
            const exported = t.isIdentifier(spec.exported)
              ? spec.exported.name
              : spec.exported.value;
            const original = spec.local.name;
            const kind = reExportPure.get(original);
            if (kind) {
              pure.set(exported, kind);
            }
          }
        }
      }
    },
    ExportDefaultDeclaration(p: any) {
      // Case 3: Default export with @sinwan-pure JSDoc
      //   /** @sinwan-pure */ export default function helper() {}  → "default" → "function"
      //   /** @sinwan-pure */ export default () => {}              → "default" → "function"
      //   /** @sinwan-pure */ export default class {}              → "default" → "class"
      if (!hasPureJSDoc(p.node)) return;
      const decl = p.node.declaration;
      if (
        t.isFunctionDeclaration(decl) ||
        t.isArrowFunctionExpression(decl) ||
        t.isFunctionExpression(decl)
      ) {
        pure.set("default", "function");
      } else if (t.isClassDeclaration(decl)) {
        pure.set("default", "class");
      }
    },
    ExportAllDeclaration(p: any) {
      // export * from "./utils"
      // Re-exports ALL named exports from the source module.
      // Resolve the source and add all its pure exports to this file.
      const source = t.moduleSourceValue(p.node.source);
      if (!source) return;
      const resolved = resolveAnyImport(source, filePath, resolveImport);
      if (!resolved) return;
      const nested = pureExportsOf(resolved, resolveImport, depth + 1);
      mergeStamps(scan.stamps, nested.stamps);
      const reExportPure = nested.value;
      for (const [name, kind] of reExportPure) {
        if (name !== "default") {
          pure.set(name, kind);
        }
      }
    },
  });
  return scan;
}

function collectPureImports(
  ast: t.Node,
  filename: string | undefined,
  resolveImport:
    | ((source: string, fromFile: string) => string | null)
    | undefined,
): PureImports {
  const result: PureImports = {
    direct: new Set(),
    namespace: new Map(),
    member: new Set(),
  };
  if (!filename) return result;
  const absoluteFilename = path.resolve(filename);
  traverse(ast, {
    ImportDeclaration(p) {
      const source = t.moduleSourceValue(p.node.source);
      if (!source) return;
      // Skip type-only imports — they don't produce runtime calls.
      if (p.node.importKind === "type") return;
      const resolved = resolveAnyImport(
        source,
        absoluteFilename,
        resolveImport,
      );
      if (!resolved) return;
      const filePure = pureExportsOf(resolved, resolveImport).value;
      for (const spec of p.node.specifiers ?? []) {
        if (t.isImportSpecifier(spec)) {
          // Named import: import { cn } from "./utils"
          // or aliased: import { cn as merge } from "./utils"
          const imported = t.importedBindingName(spec.imported);
          if (!imported) continue;
          const kind = filePure.get(imported);
          if (!kind) continue;
          if (kind === "function") {
            result.direct.add(spec.local.name);
          } else {
            // class or object — member call: Utils.merge(...)
            result.member.add(spec.local.name);
          }
        } else if (t.isImportDefaultSpecifier(spec)) {
          // Default import: import helper from "./utils"
          const kind = filePure.get("default");
          if (!kind) continue;
          if (kind === "function") {
            result.direct.add(spec.local.name);
          } else {
            // class or object — member call: helper.merge(...)
            result.member.add(spec.local.name);
          }
        } else if (t.isImportNamespaceSpecifier(spec)) {
          // Namespace import: import * as ns from "./utils"
          // Any pure export is accessible as ns.cn(...)
          const pureMembers = new Set<string>();
          for (const [name, kind] of filePure) {
            if (name === "default") continue; // default not accessible via namespace
            if (kind === "function") {
              pureMembers.add(name);
            } else {
              // class or object — ns.Utils.merge(...) is a nested member call.
              // Track the class/object name so ns.Utils is recognized as pure.
              pureMembers.add(name);
            }
          }
          if (pureMembers.size > 0) {
            result.namespace.set(spec.local.name, pureMembers);
          }
        }
      }
    },
  });
  return result;
}

// ─── Reactive imports (known factories and @sinwan-reactive) ─────

/**
 * Factories whose result is an object with reactive methods: every member
 * call on it reads signals, whatever its arguments (`i18n.t("nav.sales")`).
 */
const REACTIVE_OBJECT_FACTORIES: Record<string, Set<string>> = {
  "sinwan-i18n": new Set(["createI18n"]),
};

/**
 * Store factories (sinway): every property read on their result is reactive.
 * `"single"`: the store is the result (`createMutable`); `"tuple"`: it is the
 * first element (`const [state, setState] = persistStore(…)`); `"tupleApi"`:
 * also the third element is a handle whose `store` is the store
 * (`const [state, setState, api] = createStore(…)`: `api.store.x`).
 */
type StoreShape = "single" | "tuple" | "tupleApi";
const STORE_FACTORIES: Record<string, Record<string, StoreShape>> = {
  sinway: { createMutable: "single", createStore: "tupleApi", persistStore: "tuple" },
  // A module-level (or imported) router: `router.path` reads are reactive.
  "sinwan-router": { createRouter: "single" },
};

/**
 * How a reactive module-level value is called:
 * - "object": member calls are reactive — `i18n.t("x")`, `presence.isOnline(id)`
 * - "function": direct calls are reactive — `t("x")`
 * - "store": a sinway store — property reads are reactive — `cart.items.length`
 * - "storeApi": a `createStore` handle — `api.store.<x>` reads are reactive
 */
type ReactiveExportKind = "object" | "function" | "store" | "storeApi";

interface ReactiveModule {
  /** Module-level names (declared or imported) that are reactive. */
  locals: Map<string, ReactiveExportKind>;
  /** Exported names that are reactive (`default` for the default export). */
  exports: Map<string, ReactiveExportKind>;
}

export interface ReactiveImports {
  objects: Set<string>;
  functions: Set<string>;
  /** Module-level or imported sinway stores (`cart.items` reads are reactive). */
  stores: Set<string>;
  /** Module-level or imported `createStore` handles (`api.store.items` reads are reactive). */
  storeApis: Set<string>;
}

type ResolveImport =
  | ((source: string, fromFile: string) => string | null)
  | undefined;

const reactiveModuleCache = new Map<string, FileScan<ReactiveModule>>();

function hasReactiveJSDoc(node: unknown): boolean {
  const comments = (node as { leadingComments?: { type: string; value: string }[] } | null)
    ?.leadingComments;
  return (
    comments?.some(
      (c) => c.type === "CommentBlock" && c.value.includes("@sinwan-reactive"),
    ) ?? false
  );
}

function reactiveKindOfInit(init: t.Node | null | undefined): ReactiveExportKind {
  return init && (t.isArrowFunctionExpression(init) || t.isFunctionExpression(init))
    ? "function"
    : "object";
}

function exportedName(node: t.Node): string {
  return t.isIdentifier(node) ? node.name : String((node as { value?: unknown }).value);
}

/**
 * The reactive names of a module: values made by a known factory, values
 * annotated `/** @sinwan-reactive *\/`, functions taken from a reactive object
 * (`const { t } = i18n`, `const t = i18n.t`), and what it re-exports.
 * Imports are resolved lazily, only when a declaration or an export needs them;
 * `resolveAllImports` resolves every import (the file being compiled).
 */
function analyzeReactiveModule(
  ast: t.Node,
  filePath: string | null,
  resolveImport: ResolveImport,
  depth: number,
  stamps: Map<string, number>,
  resolveAllImports: boolean,
): ReactiveModule {
  const locals = new Map<string, ReactiveExportKind>();
  const exports = new Map<string, ReactiveExportKind>();
  const factories = new Set<string>();
  const storeFactories = new Map<string, StoreShape>();
  const imports = new Map<string, { source: string; imported: string }>();
  const resolvedImports = new Map<string, ReactiveExportKind | null>();

  const moduleExports = (source: string): Map<string, ReactiveExportKind> | null => {
    if (!filePath) return null;
    const resolved = resolveAnyImport(source, filePath, resolveImport);
    if (!resolved) return null;
    const nested = reactiveModuleOf(resolved, resolveImport, depth + 1);
    mergeStamps(stamps, nested.stamps);
    return nested.value.exports;
  };

  const kindOf = (name: string): ReactiveExportKind | undefined => {
    const local = locals.get(name);
    if (local) return local;
    const spec = imports.get(name);
    if (!spec) return undefined;
    if (!resolvedImports.has(name)) {
      const found = moduleExports(spec.source);
      let kind: ReactiveExportKind | null = null;
      if (found) {
        // A namespace with any reactive export: `ns.i18n.t("x")` is a member call on it.
        kind = spec.imported === "*" ? (found.size > 0 ? "object" : null) : (found.get(spec.imported) ?? null);
      }
      resolvedImports.set(name, kind);
    }
    return resolvedImports.get(name) ?? undefined;
  };

  const declare = (declaration: t.Node | null | undefined, annotated: boolean): void => {
    if (!declaration) return;
    if (t.isFunctionDeclaration(declaration) || t.isClassDeclaration(declaration)) {
      if ((annotated || hasReactiveJSDoc(declaration)) && t.isIdentifier(declaration.id)) {
        locals.set(declaration.id.name, t.isClassDeclaration(declaration) ? "object" : "function");
      }
      return;
    }
    if (!t.isVariableDeclaration(declaration)) return;
    const isAnnotated = annotated || hasReactiveJSDoc(declaration);
    for (const d of declaration.declarations) {
      const id = d.id as t.Node;
      const init = d.init ? t.unwrapParens(d.init as t.Node) : null;
      const storeShape =
        init && t.isCallExpression(init) && t.isIdentifier(init.callee)
          ? storeFactories.get(init.callee.name)
          : undefined;
      if (storeShape === "single" && t.isIdentifier(id)) {
        locals.set(id.name, "store");
        continue;
      }
      if ((storeShape === "tuple" || storeShape === "tupleApi") && t.isArrayPattern(id)) {
        const first = id.elements[0];
        if (first && t.isIdentifier(first)) locals.set(first.name, "store");
        const third = id.elements[2];
        if (storeShape === "tupleApi" && third && t.isIdentifier(third)) locals.set(third.name, "storeApi");
        continue;
      }
      if (t.isIdentifier(id)) {
        if (isAnnotated) {
          locals.set(id.name, reactiveKindOfInit(init));
        } else if (init && t.isCallExpression(init) && t.isIdentifier(init.callee) && factories.has(init.callee.name)) {
          locals.set(id.name, "object");
        } else if (init && t.isIdentifier(init) && kindOf(init.name)) {
          locals.set(id.name, kindOf(init.name)!);
        } else if (init && t.isMemberExpression(init) && !init.computed) {
          const root = getMemberExpressionRootAndPath(init);
          if (root && kindOf(root.root) === "object") locals.set(id.name, "function");
        }
      } else if (t.isObjectPattern(id) && init && t.isIdentifier(init) && kindOf(init.name) === "object") {
        for (const prop of id.properties) {
          if (!t.isObjectProperty(prop)) continue;
          const value = t.isAssignmentPattern(prop.value) ? prop.value.left : prop.value;
          if (t.isIdentifier(value)) locals.set(value.name, "function");
        }
      }
    }
  };

  const body = (ast as { program?: { body?: t.Node[] } }).program?.body ?? [];
  for (const stmt of body) {
    if (t.isImportDeclaration(stmt)) {
      if ((stmt as { importKind?: string }).importKind === "type") continue;
      const source = t.moduleSourceValue(stmt.source);
      if (!source) continue;
      const factoryNames = REACTIVE_OBJECT_FACTORIES[source];
      const storeNames = STORE_FACTORIES[source];
      for (const spec of stmt.specifiers ?? []) {
        if (t.isImportSpecifier(spec)) {
          const imported = t.importedBindingName(spec.imported);
          if (!imported) continue;
          if (factoryNames?.has(imported)) factories.add(spec.local.name);
          else if (storeNames?.[imported]) storeFactories.set(spec.local.name, storeNames[imported]);
          else imports.set(spec.local.name, { source, imported });
        } else if (t.isImportDefaultSpecifier(spec)) {
          imports.set(spec.local.name, { source, imported: "default" });
        } else if (t.isImportNamespaceSpecifier(spec)) {
          imports.set(spec.local.name, { source, imported: "*" });
        }
      }
    } else if (stmt.type === "ExportNamedDeclaration") {
      const annotated = hasReactiveJSDoc(stmt);
      declare(stmt.declaration as t.Node | null, annotated);
      const source = t.moduleSourceValue(stmt.source);
      const nested = source ? moduleExports(source) : null;
      for (const spec of stmt.specifiers ?? []) {
        if (!t.isExportSpecifier(spec)) continue;
        const local = exportedName(spec.local as t.Node);
        const kind = source ? nested?.get(local) : kindOf(local);
        if (kind) exports.set(exportedName(spec.exported as t.Node), kind);
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      const source = t.moduleSourceValue(stmt.source);
      const nested = source ? moduleExports(source) : null;
      if (!nested) continue;
      const alias = (stmt as { exported?: t.Node | null }).exported;
      if (alias) {
        if (nested.size > 0) exports.set(exportedName(alias), "object");
        continue;
      }
      for (const [name, kind] of nested) {
        if (name !== "default") exports.set(name, kind);
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = t.unwrapParens(stmt.declaration as t.Node);
      if (t.isIdentifier(decl)) {
        const kind = kindOf(decl.name);
        if (kind) exports.set("default", kind);
      } else if (t.isCallExpression(decl) && t.isIdentifier(decl.callee) && factories.has(decl.callee.name)) {
        exports.set("default", "object");
      } else if (hasReactiveJSDoc(stmt)) {
        exports.set(
          "default",
          t.isClassDeclaration(decl) || t.isObjectExpression(decl) ? "object" : "function",
        );
      }
    } else {
      declare(stmt, false);
    }
  }

  // Exported declarations: `export const i18n = createI18n(...)`, `export const { t } = i18n`.
  for (const stmt of body) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.declaration) continue;
    const decl = stmt.declaration as t.Node;
    const names: string[] = [];
    if (t.isVariableDeclaration(decl)) {
      for (const d of decl.declarations) collectPatternNames(d.id as t.Node, names);
    } else if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && t.isIdentifier(decl.id)) {
      names.push(decl.id.name);
    }
    for (const name of names) {
      const kind = locals.get(name);
      if (kind) exports.set(name, kind);
    }
  }

  if (resolveAllImports) {
    for (const name of imports.keys()) {
      const kind = kindOf(name);
      if (kind) locals.set(name, kind);
    }
  }

  return { locals, exports };
}

function collectPatternNames(pattern: t.Node, into: string[]): void {
  if (t.isIdentifier(pattern)) {
    into.push(pattern.name);
  } else if (t.isArrayPattern(pattern)) {
    for (const element of pattern.elements) if (element) collectPatternNames(element as t.Node, into);
  } else if (t.isObjectPattern(pattern)) {
    for (const prop of pattern.properties) {
      if (t.isObjectProperty(prop)) {
        const value = t.isAssignmentPattern(prop.value) ? prop.value.left : prop.value;
        collectPatternNames(value as t.Node, into);
      }
    }
  }
}

function scanReactiveModule(
  filePath: string,
  resolveImport: ResolveImport,
  depth: number,
): FileScan<ReactiveModule> {
  const scan: FileScan<ReactiveModule> = {
    value: { locals: new Map(), exports: new Map() },
    stamps: ownStamp(filePath),
  };
  if (depth > 10) return scan; // re-export cycles
  let ast: t.Node;
  try {
    ast = parse(fs.readFileSync(filePath, "utf-8"), {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      sourceFilename: filePath,
    });
  } catch {
    return scan;
  }
  scan.value = analyzeReactiveModule(ast, filePath, resolveImport, depth, scan.stamps, false);
  return scan;
}

function reactiveModuleOf(
  filePath: string,
  resolveImport: ResolveImport,
  depth = 0,
): FileScan<ReactiveModule> {
  const cached = freshScan(reactiveModuleCache, filePath);
  if (cached) return cached;
  // Mark the file while it is scanned, so an import cycle reads it as empty.
  reactiveModuleCache.set(filePath, {
    value: { locals: new Map(), exports: new Map() },
    stamps: ownStamp(filePath),
  });
  const scan = scanReactiveModule(filePath, resolveImport, depth);
  reactiveModuleCache.set(filePath, scan);
  return scan;
}

const reactiveImportsByAst = new WeakMap<t.Node, ReactiveImports>();

/**
 * Module-level names of the file being compiled whose calls read signals:
 * imports of reactive exports from other modules, and same-file values made
 * by a known factory, annotated `@sinwan-reactive`, or taken from either.
 */
export function collectReactiveImports(
  ast: t.Node,
  filename: string | undefined,
  resolveImport: ResolveImport,
): ReactiveImports {
  const cached = reactiveImportsByAst.get(ast);
  if (cached) return cached;
  const { locals } = analyzeReactiveModule(
    ast,
    filename ? path.resolve(filename) : null,
    resolveImport,
    0,
    new Map(),
    true,
  );
  const result: ReactiveImports = { objects: new Set(), functions: new Set(), stores: new Set(), storeApis: new Set() };
  const setOf: Record<ReactiveExportKind, Set<string>> = {
    object: result.objects,
    function: result.functions,
    store: result.stores,
    storeApi: result.storeApis,
  };
  for (const [name, kind] of locals) setOf[kind].add(name);
  reactiveImportsByAst.set(ast, result);
  return result;
}

type BindingKind = "mutable" | "signal" | "computed" | "getter" | "function";

export interface MutableBinding {
  kind: "mutable";
  root: string;
  path: string[];
}

export interface SignalBinding {
  kind: "signal";
}

export interface ComputedBinding {
  kind: "computed";
}

export interface GetterBinding {
  kind: "getter";
}

/** Local helper that is not a useState-style getter. `{greet()}` stays eager. */
export interface FunctionBinding {
  kind: "function";
}

/**
 * Binding for a variable holding the object returned by `useFetch()` /
 * `createFetch()(...)`. Every property on that object is a `Signal` or
 * `Computed`, so a read like `f.data.value` (path `["data", "value"]`) is
 * reactive. The shell object itself (`f`) and a bare property (`f.data`, the
 * signal object) are NOT reactive reads — the runtime `resolve()` unwraps them
 * inside effects when forwarded to control-flow props such as `<Show when>`.
 */
export interface SignalObjectBinding {
  kind: "signalObject";
}

export interface PropBinding {
  kind: "prop";
  /**
   * For a props object (`props`): the props known to receive reactive
   * values (analyzer metadata, the local call graph). `props.<name>` is a
   * reactive read only for these; absent: every prop read is reactive.
   */
  names?: ReadonlySet<string>;
}

/** A module-level object whose member calls read signals (`i18n.t("x")`, any arguments). */
export interface ReactiveObjectBinding {
  kind: "reactiveObject";
}

/** A module-level function whose calls read signals (`t("x")`, any arguments). */
export interface ReactiveFunctionBinding {
  kind: "reactiveFunction";
}

/** A `createStore` handle (`const [, , api] = createStore(…)`): `api.store.<x>` reads are reactive. */
export interface StoreApiBinding {
  kind: "storeApi";
}

export type Binding =
  | MutableBinding
  | SignalBinding
  | ComputedBinding
  | GetterBinding
  | FunctionBinding
  | SignalObjectBinding
  | PropBinding
  | ReactiveObjectBinding
  | ReactiveFunctionBinding
  | StoreApiBinding;

export interface ReactiveScope {
  bindings: Map<string, Binding>;
}

function isReactiveSourceCall(
  expr: t.Expression,
  names: ImportNames,
): { kind: BindingKind; isArray: boolean } | null {
  if (!t.isCallExpression(expr)) return null;
  const callee = expr.callee;
  if (!t.isIdentifier(callee)) return null;

  if (names.createMutable.has(callee.name)) {
    return { kind: "mutable", isArray: false };
  }
  if (names.createStore.has(callee.name) || names.persistStore.has(callee.name)) {
    return { kind: "mutable", isArray: true };
  }
  if (names.signal.has(callee.name)) {
    return { kind: "signal", isArray: false };
  }
  if (names.computed.has(callee.name)) {
    return { kind: "computed", isArray: false };
  }
  if (names.useState.has(callee.name)) {
    return { kind: "getter", isArray: true };
  }
  return null;
}

/**
 * Methods on the `useFetch` shell that return another shell (so the result is
 * still a signal-bearing object). Used to recognize chained calls such as
 * `useFetch(url).json()` and `useFetch(url).get(payload)` as useFetch calls.
 */
const USEFETCH_CHAIN_METHODS = new Set([
  "json",
  "text",
  "blob",
  "arrayBuffer",
  "formData",
  "get",
  "put",
  "post",
  "delete",
  "patch",
  "head",
  "options",
]);

/**
 * True if `expr` is a call that produces a `useFetch` shell — either a direct
 * `useFetch(...)` call or a chained `useFetch(...).<method>(...)` where
 * `<method>` is one of the shell-returning methods (json/text/get/...).
 */
function isUseFetchCall(expr: t.Expression, names: ImportNames): boolean {
  if (!t.isCallExpression(expr)) return false;
  const callee = expr.callee;
  if (t.isIdentifier(callee)) {
    return names.useFetch.has(callee.name);
  }
  if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.property) &&
    USEFETCH_CHAIN_METHODS.has(callee.property.name)
  ) {
    return isUseFetchCall(callee.object as t.Expression, names);
  }
  return false;
}

/** Whether `name`, seen from `path`, is the module-level binding (not shadowed by a parameter or local). */
function resolvesToModuleLevel(path: NodePath, name: string): boolean {
  type LexicalScope = { bindings: Map<string, unknown>; parent: LexicalScope | null; path: { node: t.Node } };
  let scope = (path as { scope?: LexicalScope | null }).scope ?? null;
  while (scope && !scope.bindings.has(name)) scope = scope.parent;
  return scope?.path.node.type === "Program";
}

/**
 * The names a function declares itself: parameters, and declarations in its
 * body outside nested functions (`const cart = …` shadows a module-level
 * `cart`; the lexical scope of the function does not hold its body's block
 * declarations).
 */
function ownDeclaredNames(path: NodePath): Set<string> {
  const declared = new Set<string>();
  const fn = path.node as { params?: t.Node[] };
  const names: string[] = [];
  for (const param of fn.params ?? []) collectPatternNames(param, names);
  path.traverse({
    Function(p) {
      if (p.node !== path.node) p.skip();
    },
    VariableDeclarator(p: any) {
      collectPatternNames(p.node.id as t.Node, names);
    },
  });
  for (const name of names) declared.add(name);
  return declared;
}

/** Reactive imports and module-level reactive values, unless the function shadows them. */
function seedReactiveImports(path: NodePath, names: ImportNames, scope: ReactiveScope): void {
  if (
    names.reactiveObjects.size +
      names.reactiveFunctions.size +
      names.reactiveStores.size +
      names.reactiveStoreApis.size ===
    0
  ) {
    return;
  }
  const own = ownDeclaredNames(path);
  const visible = (name: string) => !own.has(name) && resolvesToModuleLevel(path, name);
  for (const name of names.reactiveObjects) {
    if (visible(name)) scope.bindings.set(name, { kind: "reactiveObject" });
  }
  for (const name of names.reactiveFunctions) {
    if (visible(name)) scope.bindings.set(name, { kind: "reactiveFunction" });
  }
  for (const name of names.reactiveStores) {
    if (visible(name)) scope.bindings.set(name, { kind: "mutable", root: name, path: [] });
  }
  for (const name of names.reactiveStoreApis) {
    if (visible(name)) scope.bindings.set(name, { kind: "storeApi" });
  }
}

function trackLocalScopeBindings(
  path: NodePath,
  names: ImportNames,
  scope: ReactiveScope,
  shallow = false,
): void {
  const collect = (visitors: TraverseOptions): void => {
    path.traverse(
      shallow
        ? {
            ...visitors,
            Function(p) {
              p.skip();
            },
          }
        : visitors,
    );
  };
  seedReactiveImports(path, names, scope);
  // First pass: collect reactive source bindings (signals, mutables, getters).
  collect({
    VariableDeclarator(p: any) {
      const id = p.node.id as t.Node;
      const init = p.node.init as t.Expression | undefined | null;
      if (!init) return;

      if (
        t.isIdentifier(id) &&
        t.isCallExpression(init) &&
        t.isIdentifier(init.callee) &&
        (init.callee.name === "_$createLiveRest" ||
          init.callee.name === "createLiveRest")
      ) {
        scope.bindings.set(id.name, { kind: "prop" });
        return;
      }

      const source = isReactiveSourceCall(init, names);
      if (source) {
        if (source.isArray) {
          if (t.isArrayPattern(id)) {
            const first = id.elements[0];
            if (first && t.isIdentifier(first)) {
              scope.bindings.set(
                first.name,
                source.kind === "mutable" ? { kind: "mutable", root: first.name, path: [] } : ({ kind: source.kind } as Binding),
              );
            }
            // `const [state, setState, api] = createStore(…)`: `api.store.x` is a store read.
            const third = id.elements[2];
            if (
              third &&
              t.isIdentifier(third) &&
              t.isCallExpression(init) &&
              t.isIdentifier(init.callee) &&
              names.createStore.has(init.callee.name)
            ) {
              scope.bindings.set(third.name, { kind: "storeApi" });
            }
          }
          return;
        }

        if (t.isIdentifier(id)) {
          if (source.kind === "mutable") {
            scope.bindings.set(id.name, {
              kind: "mutable",
              root: id.name,
              path: [],
            });
          } else {
            scope.bindings.set(id.name, { kind: source.kind } as Binding);
          }
        }
        return;
      }

      // useFetch() / createFetch()(...) return an object whose properties are
      // Signals/Computeds. Destructured properties become signal bindings; the
      // whole object becomes a signalObject binding (property accesses like
      // `f.data.value` are reactive).
      if (isUseFetchCall(init, names)) {
        if (t.isObjectPattern(id)) {
          for (const prop of id.properties) {
            if (
              t.isObjectProperty(prop) &&
              !prop.computed &&
              t.isIdentifier(prop.value)
            ) {
              scope.bindings.set(prop.value.name, {
                kind: "signal",
              } as Binding);
            }
          }
        } else if (t.isIdentifier(id)) {
          scope.bindings.set(id.name, { kind: "signalObject" } as Binding);
        }
        return;
      }
    },
  });

  // Second pass: collect destructured bindings that derive from tracked mutable
  // objects. These behave the same as direct property reads on the root.
  collect({
    VariableDeclarator(p: any) {
      const id = p.node.id as t.Node;
      const init = p.node.init as t.Expression | undefined | null;
      if (!init || !t.isIdentifier(init)) return;

      const initBinding = scope.bindings.get(init.name);
      if (!initBinding || initBinding.kind !== "mutable") return;

      if (t.isObjectPattern(id)) {
        for (const prop of id.properties) {
          if (!t.isObjectProperty(prop)) continue;
          const key = prop.key;
          const value = prop.value;
          if (!t.isIdentifier(key) || !t.isIdentifier(value)) continue;
          scope.bindings.set(value.name, {
            kind: "mutable",
            root: initBinding.root,
            path: [...initBinding.path, key.name],
          });
        }
      }
    },
  });

  // Third pass: collect local functions/arrow functions whose body contains
  // reactive reads. Calls to these functions in JSX should be wrapped too.
  collect({
    "FunctionDeclaration|VariableDeclarator"(p: any) {
      const node = p.node as t.FunctionDeclaration | t.VariableDeclarator;
      let fn: t.Function | null = null;
      let name: string | null = null;

      if (t.isFunctionDeclaration(node)) {
        fn = node;
        name = t.isIdentifier(node.id) ? node.id.name : null;
      } else if (t.isVariableDeclarator(node)) {
        const init = node.init;
        if (
          init &&
          (t.isArrowFunctionExpression(init) || t.isFunctionExpression(init))
        ) {
          fn = init;
        }
        if (t.isIdentifier(node.id)) {
          name = node.id.name;
        }
      }

      if (!fn || !name || scope.bindings.has(name)) return;

      const body = fn.body;
      if (body && containsReactiveRead(body as t.Expression, scope)) {
        scope.bindings.set(name, { kind: "getter" });
      } else {
        scope.bindings.set(name, { kind: "function" });
        recordLocalHelper(scope, name, fn);
      }
    },
  });
}

const localHelpers = new WeakMap<ReactiveScope, Map<string, t.Function>>();

/** Remembers a local helper classified as a plain function, so it can be checked again once props join its scope. */
function recordLocalHelper(scope: ReactiveScope, name: string, fn: t.Function): void {
  let helpers = localHelpers.get(scope);
  if (!helpers) {
    helpers = new Map();
    localHelpers.set(scope, helpers);
  }
  helpers.set(name, fn);
}

/**
 * Turns the local helpers recorded for `source` into getters in `scope` when their body reads a binding added after
 * they were classified, such as component props (`const small = () => props.size === "sm"`). Repeats until no helper
 * changes, so a helper that calls a promoted helper is promoted too.
 */
function promoteLocalHelpers(scope: ReactiveScope, source: ReactiveScope = scope): void {
  const helpers = localHelpers.get(source);
  if (!helpers) return;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, fn] of helpers) {
      if (scope.bindings.get(name)?.kind !== "function") continue;
      if (fn.body && containsReactiveRead(fn.body as t.Expression, scope)) {
        scope.bindings.set(name, { kind: "getter" });
        changed = true;
      }
    }
  }
}

function trackPropBindings(
  scope: ReactiveScope,
  params: t.Node | undefined,
  reactiveProps: Set<string>,
): void {
  if (!params) return;
  if (t.isIdentifier(params)) {
    scope.bindings.set(
      params.name,
      reactiveProps.has("*") ? { kind: "prop" } : { kind: "prop", names: reactiveProps },
    );
  } else if (t.isObjectPattern(params)) {
    for (const prop of params.properties) {
      if (t.isObjectProperty(prop) && t.isIdentifier(prop.value)) {
        const key = prop.key;
        if (t.isIdentifier(key) && reactiveProps.has(key.name)) {
          scope.bindings.set(prop.value.name, { kind: "prop" });
        }
      }
    }
  }
}

export function getAllPropNames(params: t.Node | undefined): Set<string> {
  if (!params) return new Set();
  if (t.isIdentifier(params)) return new Set(["*"]);
  if (t.isObjectPattern(params)) {
    const names = new Set<string>();
    for (const prop of params.properties) {
      if (t.isObjectProperty(prop) && t.isIdentifier(prop.key)) {
        names.add(prop.key.name);
      }
    }
    // Components may also receive children; include it in fallback sets so
    // exported components conservatively treat children as reactive too.
    names.add("children");
    return names;
  }
  return new Set();
}

export function resolveLocalObjectLiteral(
  fn: t.Function,
  name: string,
): t.ObjectExpression | null {
  const body = fn.body;
  if (!t.isBlockStatement(body)) return null;
  for (const stmt of body.body) {
    if (!t.isVariableDeclaration(stmt)) continue;
    for (const decl of stmt.declarations) {
      if (!t.isIdentifier(decl.id) || decl.id.name !== name) continue;
      const init = decl.init;
      if (!t.isObjectExpression(init)) continue;
      return init;
    }
  }
  return null;
}

function analyzeObjectLiteralSpread(
  spread: t.ObjectExpression,
  fullScope: ReactiveScope,
  calleeReactive: Set<string>,
): void {
  for (const prop of spread.properties) {
    if (t.isObjectProperty(prop) && !prop.computed) {
      const key = prop.key;
      const name = t.isIdentifier(key)
        ? key.name
        : t.isStringLiteral(key)
          ? key.value
          : null;
      if (
        name &&
        containsReactiveValue(prop.value as t.Expression, fullScope)
      ) {
        calleeReactive.add(name);
      }
    }
  }
}

// ─── Detect reactive reads inside an expression ────────────

/** True for `a.b`, optional `a?.b`, and ChainExpression wrapping them. */
function isMemberLike(node: any): boolean {
  if (t.isChainExpression(node)) return isMemberLike(t.unwrapChain(node));
  return t.isMemberExpression(node);
}

function isFunctionLike(
  node: t.Node,
): node is t.ArrowFunctionExpression | t.FunctionExpression {
  return t.isArrowFunctionExpression(node) || t.isFunctionExpression(node);
}

function isCallLike(node: t.Node): boolean {
  const inner = t.unwrapCall(node);
  return t.isCallExpression(inner);
}

const COMPILER_BINDING_CALLEES = new Set([
  "_$bindText",
  "_$bindAttr",
  "_$bindStyle",
  "_$bindClass",
  "_$unwrap",
]);

/**
 * `_$bindText(() => expr)` and friends are already lazy. Entering their
 * getter arguments would re-wrap the same JSX container forever.
 */
function isCompilerBindingCall(
  node: t.CallExpression | t.OptionalCallExpression | t.Node,
): boolean {
  const call = t.unwrapCall(node);
  if (!t.isCallExpression(call)) return false;
  const callee = t.unwrapParens((call as { callee: t.Node }).callee);
  return t.isIdentifier(callee) && COMPILER_BINDING_CALLEES.has(callee.name);
}

/**
 * Call arguments and IIFE callees run while the outer JSX expression is
 * evaluated (`.map` / `.filter` callbacks, `fn(...spread)`). Render props and
 * returned handlers do not.
 */
function visitCallCalleeAndArgs(
  node: t.CallExpression | t.OptionalCallExpression | t.Node,
  visitExpr: (expr: t.Node, enterFunction: boolean) => void,
): void {
  const call = t.unwrapCall(node);
  if (!t.isCallExpression(call)) return;
  if (isCompilerBindingCall(call)) return;
  const callee = t.unwrapParens((call as { callee: t.Node }).callee);
  visitExpr(callee, true);
  for (const arg of (call as { arguments: t.Node[] }).arguments) {
    if (t.isSpreadElement(arg)) {
      visitExpr(arg.argument as t.Node, true);
      continue;
    }
    visitExpr(arg, true);
  }
}

/**
 * Sinwan signal reads use `.value` on the signal (`theme.value`) or on a
 * property of a signal-bearing object (`api.theme.value`). Used when the root
 * identifier was not created by a local `signal()` / `useFetch()` call.
 */
function isSignalValuePath(path: string[]): boolean {
  return path[0] === "value" || (path.length >= 2 && path[1] === "value");
}

/**
 * `props.<name>…` path (without `props`) that reads `.value` on the prop or on
 * an object under it (`["visible", "value"]`, `["api", "flag", "value"]`): the
 * prop is the same object every render, but the signal's value is not.
 */
function readsSignalValueBelowProp(path: string[]): boolean {
  return path.indexOf("value", 1) !== -1;
}

/**
 * Walk a (possibly optional / non-null-asserted) member-expression chain to its
 * root identifier, returning the root name and the property path.
 *
 *   data?.value?.message          -> { root: "data", path: ["value", "message"] }
 *   user.data.value!.name         -> { root: "user", path: ["data", "value", "name"] }
 *   fetch.data.value               -> { root: "fetch", path: ["data", "value"] }
 *
 * `TSNonNullExpression` wrappers (`expr!`) are unwrapped. Computed member
 * access (`a[b]`) and non-identifier properties yield `null`.
 */
function getMemberExpressionRootAndPath(
  node: t.Node,
): { root: string; path: string[] } | null {
  const path: string[] = [];
  let current: t.Node = node;
  while (true) {
    current = t.unwrapParens(current);
    if (t.isTSNonNullExpression(current)) {
      current = current.expression as t.Node;
      continue;
    }
    if (t.isChainExpression(current)) {
      current = t.unwrapChain(current);
      continue;
    }
    if (isMemberLike(current)) {
      // Chains were unwrapped above, so `current` is the member itself.
      const member = current;
      if ((member as { computed?: boolean }).computed) return null;
      const property = (member as { property: t.Node }).property;
      if (!t.isIdentifier(property)) return null;
      path.push(property.name);
      current = (member as { object: t.Node }).object;
      continue;
    }
    break;
  }
  if (t.isIdentifier(current)) {
    return { root: current.name, path: path.reverse() };
  }
  return null;
}

function isReactiveRead(node: t.Node, scope: ReactiveScope): boolean {
  if (t.isTSNonNullExpression(node)) {
    return isReactiveRead(node.expression as t.Node, scope);
  }
  if (t.isChainExpression(node)) {
    return isReactiveRead(t.unwrapChain(node), scope);
  }

  if (t.isIdentifier(node)) {
    const binding = scope.bindings.get(node.name);
    if (!binding) return false;
    // Treat destructured mutable property values and prop values as reactive reads.
    // The root mutable object itself is not wrapped so it can be passed around.
    // A props object with known reactive `names` is such a root: its member
    // reads decide (`props.title`), not the bare identifier.
    if (binding.kind === "prop") {
      return !binding.names;
    }
    if (binding.kind === "mutable" && binding.path.length > 0) {
      return true;
    }
    return false;
  }

  if (!isMemberLike(node)) return false;
  const rootPath = getMemberExpressionRootAndPath(node);
  if (!rootPath) return false;
  const binding = scope.bindings.get(rootPath.root);
  if (!binding || binding.kind === "reactiveObject" || binding.kind === "reactiveFunction") {
    // Signals from inject / useTheme / other modules are not local `signal()`
    // bindings. `{theme.value}` and `{api.theme.value}` still need wrapping;
    // so does `{i18n.locale.value}` on a reactive import.
    return isSignalValuePath(rootPath.path);
  }

  // Prop reads (including nested member expressions like props.user.name) are
  // reactive, except props the analysis proved static (`names`). A static
  // prop can still hold a signal: `.value` below it is a reactive read.
  if (binding.kind === "prop") {
    const first = rootPath.path[0];
    if (!binding.names || first === undefined || binding.names.has(first)) return true;
    return readsSignalValueBelowProp(rootPath.path);
  }
  if (binding.kind === "mutable") {
    return true;
  }
  if (binding.kind === "storeApi") {
    return rootPath.path[0] === "store" && rootPath.path.length >= 2;
  }
  if (binding.kind === "signal" || binding.kind === "computed") {
    return rootPath.path[0] === "value";
  }
  // useFetch shell: `f.<prop>.value...` reads the underlying signal.
  // `f` alone or `f.<prop>` (the signal object) is not a reactive read — the
  // runtime resolve() unwraps it inside effects when forwarded to control flow.
  if (binding.kind === "signalObject") {
    return rootPath.path.length >= 2 && rootPath.path[1] === "value";
  }
  return false;
}

// ─── Store list items ──────────────────────────────────────

/** Array methods whose callback receives an item as its first argument. */
const ITEM_CALLBACK_METHODS = new Set(["map", "flatMap", "forEach", "filter", "find", "findLast", "some", "every"]);
/** Array methods that return (some of) the array's own items. */
const ITEM_PRESERVING_METHODS = new Set(["filter", "slice", "concat", "toSorted", "toReversed", "toSpliced"]);

/**
 * Whether `node` is a sinway store array (or a filtered/sliced view of one):
 * its items are store proxies, so reads on an item are reactive.
 */
function isStoreList(node: t.Node, scope: ReactiveScope): boolean {
  let current: t.Node = t.unwrapParens(node);
  for (;;) {
    if (t.isTSNonNullExpression(current)) {
      current = current.expression;
    } else if (t.isChainExpression(current)) {
      current = t.unwrapChain(current);
    } else if (
      t.isCallExpression(current) &&
      isMemberLike(current.callee) &&
      !(current.callee as { computed?: boolean }).computed &&
      t.isIdentifier((current.callee as { property: t.Node }).property) &&
      ITEM_PRESERVING_METHODS.has(((current.callee as { property: t.Identifier }).property).name)
    ) {
      current = (current.callee as { object: t.Node }).object;
    } else {
      break;
    }
  }
  if (t.isIdentifier(current)) return scope.bindings.get(current.name)?.kind === "mutable";
  if (!isMemberLike(current)) return false;
  const rootPath = getMemberExpressionRootAndPath(current);
  if (!rootPath) return false;
  const binding = scope.bindings.get(rootPath.root);
  if (binding?.kind === "mutable") return true;
  return binding?.kind === "storeApi" && rootPath.path[0] === "store" && rootPath.path.length >= 2;
}

/**
 * The list a render callback iterates: `each` of `<For each={list}>{(item) => …}</For>`,
 * or `list` of `list.map((item) => …)` (and the other item callbacks).
 */
function iteratedListOf(fnPath: NodePath): t.Node | null {
  const fn = fnPath.node;
  const parent = (fnPath as { parentPath?: NodePath | null }).parentPath;
  if (!parent) return null;
  if (t.isJSXExpressionContainer(parent.node)) {
    const element = (parent as { parentPath?: NodePath | null }).parentPath?.node;
    if (!element || !t.isJSXElement(element)) return null;
    const name = element.openingElement.name;
    if (!t.isJSXIdentifier(name) || name.name !== "For") return null;
    for (const attr of element.openingElement.attributes ?? []) {
      if (
        t.isJSXAttribute(attr) &&
        (attr.name as t.JSXIdentifier).name === "each" &&
        t.isJSXExpressionContainer(attr.value)
      ) {
        return attr.value.expression as t.Node;
      }
    }
    return null;
  }
  if (t.isCallExpression(parent.node) && parent.node.arguments[0] === fn) {
    const callee = t.unwrapParens(parent.node.callee as t.Node);
    if (
      isMemberLike(callee) &&
      !(callee as { computed?: boolean }).computed &&
      t.isIdentifier((callee as { property: t.Node }).property) &&
      ITEM_CALLBACK_METHODS.has((callee as { property: t.Identifier }).property.name)
    ) {
      return (callee as { object: t.Node }).object;
    }
  }
  return null;
}

/**
 * A render callback over a store list (`<For each={state.todos}>{(todo) => …}`,
 * `state.todos.map((todo) => …)`): its item parameter is a store value, so
 * `todo.title` in its JSX is a reactive read. `enclosing` is the scope of the
 * function that contains the callback. Destructured parameters are copies
 * and stay plain.
 */
function bindStoreItemParam(fnPath: NodePath, scope: ReactiveScope, enclosing: ReactiveScope | undefined): void {
  const param = (fnPath.node as { params?: t.Node[] }).params?.[0];
  if (!enclosing || !param || !t.isIdentifier(param)) return;
  const list = iteratedListOf(fnPath);
  if (list && isStoreList(list, enclosing)) {
    scope.bindings.set(param.name, { kind: "mutable", root: param.name, path: [] });
  }
}

/** `t("x")` or `i18n.t("x")` on a reactive import: a read of signals, without side effects. */
function isReactiveImportCall(node: t.Node, scope: ReactiveScope): boolean {
  const call = t.unwrapCall(node);
  if (!t.isCallExpression(call)) return false;
  const callee = t.unwrapParens((call as { callee: t.Node }).callee);
  if (t.isIdentifier(callee)) return scope.bindings.get(callee.name)?.kind === "reactiveFunction";
  if (!isMemberLike(callee)) return false;
  const rootPath = getMemberExpressionRootAndPath(callee);
  return !!rootPath && scope.bindings.get(rootPath.root)?.kind === "reactiveObject";
}

/**
 * A hook name (`use`, `useId`, `useTheme`): a call to it is setup work, never
 * a getter read, so it is not wrapped (`id={useId()}` runs during setup).
 */
function isHookName(name: string): boolean {
  return name === "use" || /^use[A-Z0-9]/.test(name);
}

function isGetterCall(
  node: t.CallExpression | t.OptionalCallExpression | t.Node,
  scope: ReactiveScope,
): boolean {
  const call = t.unwrapCall(node);
  if (!t.isCallExpression(call)) return false;
  const callee = t.unwrapParens((call as { callee: t.Node }).callee);
  if (t.isIdentifier(callee)) {
    const binding = scope.bindings.get(callee.name);
    if (binding?.kind === "getter" || binding?.kind === "reactiveFunction") return true;
    if (binding) return false;
    if (isHookName(callee.name)) return false;
    return (call as { arguments: unknown[] }).arguments.length === 0;
  }
  if (
    isMemberLike(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.property)
  ) {
    if (isHookName(callee.property.name)) return false;
    const rootPath = getMemberExpressionRootAndPath(callee);
    // `i18n.t("x")`: a method of a reactive object reads signals, whatever its arguments.
    if (rootPath && scope.bindings.get(rootPath.root)?.kind === "reactiveObject") return true;
    if ((call as { arguments: unknown[] }).arguments.length !== 0) return false;
    if (!rootPath) return false;
    const binding = scope.bindings.get(rootPath.root);
    if (binding?.kind === "prop" && binding.names) return true;
    if (
      binding?.kind === "mutable" ||
      binding?.kind === "function" ||
      binding?.kind === "signal" ||
      binding?.kind === "computed" ||
      binding?.kind === "prop" ||
      binding?.kind === "getter" ||
      binding?.kind === "signalObject" ||
      binding?.kind === "reactiveFunction"
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export function isReactiveValue(node: t.Node, scope: ReactiveScope): boolean {
  if (t.isParenthesizedExpression(node)) {
    return isReactiveValue(t.unwrapParens(node), scope);
  }
  if (t.isTSNonNullExpression(node)) {
    return isReactiveValue(node.expression, scope);
  }
  if (t.isChainExpression(node)) {
    return isReactiveValue(t.unwrapChain(node), scope);
  }

  if (t.isIdentifier(node)) {
    const binding = scope.bindings.get(node.name);
    if (!binding) return false;
    if (binding.kind === "prop") return !binding.names || binding.names.size > 0;
    return (
      binding.kind === "signal" ||
      binding.kind === "computed" ||
      binding.kind === "mutable"
    );
  }

  if (!isMemberLike(node)) return false;
  const rootPath = getMemberExpressionRootAndPath(node);
  if (!rootPath) return false;
  const binding = scope.bindings.get(rootPath.root);
  if (!binding || binding.kind === "reactiveObject" || binding.kind === "reactiveFunction") {
    return isSignalValuePath(rootPath.path);
  }

  if (binding.kind === "prop") {
    // Props the analysis proved static (`names`) are plain reads, unless a
    // signal under them is read (`props.visible.value`).
    const first = rootPath.path[0];
    if (!binding.names || first === undefined || binding.names.has(first)) return true;
    return readsSignalValueBelowProp(rootPath.path);
  }
  if (binding.kind === "mutable") {
    return true;
  }
  if (binding.kind === "storeApi") {
    return rootPath.path[0] === "store" && rootPath.path.length >= 2;
  }
  if (binding.kind === "signal" || binding.kind === "computed") {
    return rootPath.path[0] === "value";
  }
  if (binding.kind === "signalObject") {
    return rootPath.path.length >= 2 && rootPath.path[1] === "value";
  }
  return false;
}

export function containsReactiveValue(
  expr: t.Expression,
  scope: ReactiveScope,
): boolean {
  let found = false;

  function visit(node: any): void {
    if (found) return;
    if (!node || typeof node !== "object") return;

    if (node.type === "ParenthesizedExpression") {
      visit(node.expression);
      return;
    }

    if (t.isChainExpression(node)) {
      visit(t.unwrapChain(node));
      return;
    }

    if (
      isMemberLike(node) ||
      t.isTSNonNullExpression(node) ||
      t.isIdentifier(node)
    ) {
      if (isReactiveValue(node, scope)) {
        found = true;
        return;
      }
    }

    if (isCallLike(node) && isGetterCall(node, scope)) {
      found = true;
      return;
    }

    // Do not recurse into nested function bodies — those are separate scopes
    if (t.isArrowFunctionExpression(node) || t.isFunctionExpression(node)) {
      return;
    }

    for (const key of Object.keys(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "leadingComments" ||
        key === "trailingComments"
      )
        continue;
      const value = (node as any)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object") visit(item);
        }
      } else if (value && typeof value === "object") {
        visit(value);
      }
    }
  }

  visit(expr);
  return found;
}

function containsReactiveRead(
  expr: t.Expression,
  scope: ReactiveScope,
): boolean {
  let found = false;

  function visit(node: any, enterFunction: boolean): void {
    if (found) return;
    if (!node || typeof node !== "object") return;

    if (node.type === "ParenthesizedExpression") {
      visit(node.expression, enterFunction);
      return;
    }

    if (t.isChainExpression(node)) {
      visit(t.unwrapChain(node), enterFunction);
      return;
    }

    if (isFunctionLike(node)) {
      if (!enterFunction) return;
      for (const param of node.params) {
        visit(param, false);
      }
      visit(node.body, false);
      return;
    }

    // Nested JSX has its own expression containers; wrapping the outer
    // `.map()` would remount that tree instead of updating the inner slots.
    if (t.isJSXElement(node) || t.isJSXFragment(node)) {
      return;
    }

    if (
      isMemberLike(node) ||
      t.isTSNonNullExpression(node) ||
      t.isIdentifier(node)
    ) {
      if (isReactiveRead(node, scope)) {
        found = true;
        return;
      }
    }

    if (isCallLike(node) && isGetterCall(node, scope)) {
      found = true;
      return;
    }

    if (isCallLike(node)) {
      visitCallCalleeAndArgs(node, visit);
      return;
    }

    for (const key of Object.keys(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "leadingComments" ||
        key === "trailingComments"
      )
        continue;
      const value = (node as any)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object") visit(item, false);
        }
      } else if (value && typeof value === "object") {
        visit(value, false);
      }
    }
  }

  visit(expr, false);
  return found;
}

// ─── Wrap JSX expressions ──────────────────────────────────

export interface ComponentExpressionInfo {
  isComponent: boolean;
  componentName: string | null;
  attributeName: string | null;
}

export function getComponentExpressionInfo(exprPath: {
  parentPath?: unknown;
}): ComponentExpressionInfo {
  const parent = exprPath.parentPath as
    | {
        isJSXAttribute?: () => boolean;
        isJSXElement?: () => boolean;
        node: t.Node & { name?: t.Node };
        parentPath?: { parentPath?: unknown };
      }
    | null
    | undefined;
  if (!parent) {
    return { isComponent: false, componentName: null, attributeName: null };
  }

  let elementPath: any = null;
  let attributeName: string | null = null;

  if (parent.isJSXAttribute && parent.isJSXAttribute()) {
    const attrName = parent.node.name;
    if (t.isJSXIdentifier(attrName)) {
      attributeName = attrName.name;
    }
    const openingElementPath = parent.parentPath;
    elementPath = openingElementPath?.parentPath;
  } else if (parent.isJSXElement && parent.isJSXElement()) {
    elementPath = parent;
  }

  if (
    !elementPath ||
    !elementPath.isJSXElement ||
    !elementPath.isJSXElement()
  ) {
    return { isComponent: false, componentName: null, attributeName: null };
  }

  const name = elementPath.node.openingElement.name;
  let firstChar: string | null = null;
  let componentName: string | null = null;
  if (t.isJSXIdentifier(name)) {
    componentName = name.name;
    firstChar = name.name?.[0] ?? null;
  } else if (t.isJSXMemberExpression(name)) {
    let current: t.Node = name;
    while (t.isJSXMemberExpression(current)) {
      current = current.object;
    }
    if (t.isJSXIdentifier(current)) {
      componentName = current.name;
      firstChar = current.name?.[0] ?? null;
    }
  }

  if (
    !firstChar ||
    firstChar !== firstChar.toUpperCase() ||
    !/[A-Z]/.test(firstChar)
  ) {
    return { isComponent: false, componentName: null, attributeName };
  }

  return { isComponent: true, componentName, attributeName };
}

function isReactiveComponentProp(
  componentName: string,
  attributeName: string,
  componentNames: Map<string, t.Function>,
  reactiveProps: Map<t.Function, Set<string>>,
  importedReactiveProps: Map<string, Set<string>>,
): boolean {
  if (isBuiltinReactiveProp(componentName, attributeName)) {
    return true;
  }

  const componentFn = componentNames.get(componentName);
  if (componentFn) {
    const props = reactiveProps.get(componentFn);
    if (!props) return false;
    return props.has(attributeName);
  }

  // Component is imported from another module: consult cross-file metadata
  // resolved from analyzeMetadata. The localName used at the call site maps
  // to the reactive prop set computed for the imported component's export.
  const importedProps = importedReactiveProps.get(componentName);
  if (!importedProps) return false;
  return importedProps.has(attributeName);
}

/**
 * `(_$event) => { const _$handler = EXPR; return typeof _$handler === "function"
 * ? _$handler.call(_$event.currentTarget, _$event) : undefined; }`: evaluates
 * the handler expression on each event (delegation calls handlers with the
 * element as `this`, kept here).
 */
function eventDispatcher(expr: t.Expression): t.Expression {
  const event = t.identifier("_$event");
  const handler = t.identifier("_$handler");
  return t.arrowFunctionExpression(
    [event],
    t.blockStatement([
      t.variableDeclaration("const", [t.variableDeclarator(handler, expr)]),
      t.returnStatement(
        t.conditionalExpression(
          t.binaryExpression(
            "===",
            t.unaryExpression("typeof", t.identifier("_$handler")),
            t.stringLiteral("function"),
          ),
          t.callExpression(
            t.memberExpression(t.identifier("_$handler"), t.identifier("call")),
            [
              t.memberExpression(t.identifier("_$event"), t.identifier("currentTarget")),
              t.identifier("_$event"),
            ],
          ),
          t.identifier("undefined"),
        ),
      ),
    ]),
  );
}

function shouldWrap(expr: t.Expression, scope: ReactiveScope): boolean {
  const inner = t.unwrapParens(expr);
  // Already a function — leave event handlers and manual getters alone
  if (t.isArrowFunctionExpression(inner) || t.isFunctionExpression(inner))
    return false;
  // Empty JSX expression
  if (t.isJSXEmptyExpression(inner)) return false;
  return containsReactiveRead(inner, scope);
}

/**
 * Identifier used for the runtime `resolve` helper imported from
 * `sinwan/reactivity` when prop-rooted member expressions need unwrapping.
 * Prefixed with `_$` to avoid collisions with user code.
 */
const RESOLVE_HELPER = "_$unwrap";

/**
 * Walk an expression tree and replace the root identifier of every member
 * expression chain rooted at a **prop** binding with `resolve(root)`.
 *
 * This is necessary because reactive values forwarded through component props
 * arrive as zero-arity getter functions (the compiler wraps them at the call
 * site). A member access like `user.name` on a getter function returns
 * `Function.name` rather than the data. Wrapping the root in `resolve()`
 * unwraps the getter chain to the underlying value (e.g. a `createMutable`
 * proxy) before the member access, so reactivity is preserved.
 *
 * Member expressions rooted at non-prop bindings (local mutables, signals,
 * etc.) are left untouched — their roots are already the actual reactive
 * objects, not getters.
 *
 * Returns `{ changed: true }` when any replacement was made, so the caller
 * knows to emit the `resolve` import.
 */
function transformPropMemberAccess(
  expr: t.Expression,
  scope: ReactiveScope,
): boolean {
  let changed = false;

  function resolveRoot(rootName: string): t.Expression {
    return t.callExpression(t.identifier(RESOLVE_HELPER), [
      t.identifier(rootName),
    ]);
  }

  // Replace the innermost `.object` of a (possibly optional / non-null)
  // member-expression chain with `resolve(rootIdentifier)`. Mutates the chain
  // in place — safe because the expression is about to be wrapped and the
  // original JSX container replaced.
  function replaceMemberRoot(
    node: t.MemberExpression | t.OptionalMemberExpression,
    rootName: string,
  ): void {
    // `any` avoids brittle control-flow narrowing across the mixed
    // MemberExpression / OptionalMemberExpression / TSNonNullExpression chain.
    let current: any = node;
    let parent: any = null;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (t.isParenthesizedExpression(current)) {
        current = t.unwrapParens(current);
        continue;
      }
      if (t.isChainExpression(current)) {
        current = t.unwrapChain(current);
        continue;
      }
      if (t.isTSNonNullExpression(current)) {
        current = current.expression;
        continue;
      }
      if (!t.isMemberExpression(current)) break;
      parent = current;
      current = current.object;
    }
    if (parent && t.isIdentifier(current) && current.name === rootName) {
      parent.object = resolveRoot(rootName);
    }
  }

  function visit(node: any, enterFunction: boolean): void {
    if (!node || typeof node !== "object") return;

    if (node.type === "ParenthesizedExpression") {
      visit(node.expression, enterFunction);
      return;
    }

    if (isFunctionLike(node)) {
      if (!enterFunction) return;
      for (const param of node.params) {
        visit(param, false);
      }
      visit(node.body, false);
      return;
    }

    if (t.isJSXElement(node) || t.isJSXFragment(node)) {
      return;
    }

    if (isMemberLike(node)) {
      const rootPath = getMemberExpressionRootAndPath(node);
      if (rootPath) {
        const binding = scope.bindings.get(rootPath.root);
        if (binding && binding.kind === "prop") {
          replaceMemberRoot(node, rootPath.root);
          changed = true;
          // Don't recurse further into this chain — the root is already
          // resolved and intermediate members are on the resolved value.
          return;
        }
      }
      // Root is not a prop — member access is safe as-is. Nested call
      // arguments (`.map` callbacks) are visited from the CallExpression.
      return;
    }

    if (isCallLike(node)) {
      visitCallCalleeAndArgs(node, visit);
      return;
    }

    // Recurse into children of non-member-expression nodes.
    for (const key of Object.keys(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "leadingComments" ||
        key === "trailingComments"
      )
        continue;
      const value = (node as any)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object") visit(item, false);
        }
      } else if (value && typeof value === "object") {
        visit(value, false);
      }
    }
  }

  visit(expr, false);
  return changed;
}

function wrapExpression(expr: t.Expression): t.Expression {
  return t.arrowFunctionExpression([], expr);
}

/**
 * Build either a legacy zero-arity arrow function or a Phase 2 explicit
 * binding descriptor for a reactive JSX expression.
 */
function isPropRoot(expr: t.Expression, scope: ReactiveScope): boolean {
  if (t.isIdentifier(expr)) {
    return scope.bindings.get(expr.name)?.kind === "prop";
  }
  if (
    t.isCallExpression(expr) &&
    t.isIdentifier(expr.callee, { name: "_$unwrap" }) &&
    expr.arguments.length === 1 &&
    t.isIdentifier(expr.arguments[0])
  ) {
    return scope.bindings.get(expr.arguments[0].name)?.kind === "prop";
  }
  return false;
}

function isChildrenPropRead(expr: t.Expression, scope: ReactiveScope): boolean {
  let node: t.Node = t.unwrapParens(expr);
  if (t.isChainExpression(node)) node = t.unwrapParens(t.unwrapChain(node));
  if (t.isIdentifier(node, { name: "children" })) return true;
  if (!t.isMemberExpression(node) || node.computed) return false;
  if (!t.isIdentifier(node.property, { name: "children" })) return false;
  return isPropRoot(node.object as t.Expression, scope);
}

/**
 * `<form action>` and `<input>`/`<button formAction>` also take a function to
 * run on submit, so the runtime cannot tell a bare getter from one. A live read
 * there is always emitted as `_$bindAttr`.
 */
function isActionAttribute(exprPath: {
  parentPath?: { node: t.Node; parentPath?: { node: t.Node } };
}): boolean {
  const attribute = exprPath.parentPath?.node;
  const opening = exprPath.parentPath?.parentPath?.node;
  if (!t.isJSXAttribute(attribute) || !t.isJSXOpeningElement(opening)) return false;
  const tag = opening.name;
  if (!t.isJSXIdentifier(attribute.name) || !t.isJSXIdentifier(tag)) return false;
  if (attribute.name.name === "action") return tag.name === "form";
  return attribute.name.name === "formAction" && (tag.name === "input" || tag.name === "button");
}

function createBindingDescriptor(
  expr: t.Expression,
  exprPath: any,
  options: { explicitBindings?: boolean },
  scope: ReactiveScope,
  childrenGetter: boolean,
): t.Expression {
  if (!options.explicitBindings) {
    return wrapExpression(expr);
  }

  const parent = exprPath.parentPath;
  if (parent && parent.isJSXAttribute && parent.isJSXAttribute()) {
    const compInfo = getComponentExpressionInfo(exprPath);
    // Control-flow and user components call `resolve(prop)`. A bindAttr
    // descriptor is not an array/boolean, so `<For each>` would render empty.
    if (compInfo.isComponent) {
      return wrapExpression(expr);
    }
    const attrName = parent.node.name.name as string;
    if (attrName === "style") {
      return t.callExpression(t.identifier("_$bindStyle"), [
        wrapExpression(expr),
      ]);
    }
    if (attrName === "class") {
      return t.callExpression(t.identifier("_$bindClass"), [
        wrapExpression(expr),
      ]);
    }
    return t.callExpression(t.identifier("_$bindAttr"), [
      t.stringLiteral(attrName),
      wrapExpression(expr),
    ]);
  }

  // Component children (and a `children` / `props.children` read on native
  // hosts) are a node tree, not a string. `_$bindText` stringifies vnodes as
  // `[object Object]`. Keep a getter so the runtime can render text *or* nodes.
  const compInfo = getComponentExpressionInfo(exprPath);
  if (
    isChildrenPropRead(expr, scope) ||
    childrenGetter ||
    (compInfo.isComponent && compInfo.attributeName === null)
  ) {
    return wrapExpression(expr);
  }

  // Native element text children default to a reactive text binding.
  return t.callExpression(t.identifier("_$bindText"), [wrapExpression(expr)]);
}

// ─── Main entry point ──────────────────────────────────────

export function collectComponentFunctions(
  ast: t.Node,
  ccNames: Set<string>,
): {
  functions: Set<t.Function>;
  names: Map<string, t.Function>;
  exported: Set<t.Function>;
} {
  const functions = new Set<t.Function>();
  const names = new Map<string, t.Function>();
  const exported = new Set<t.Function>();
  if (ccNames.size === 0) return { functions, names, exported };

  // First pass: collect component functions and their binding names.
  traverse(ast, {
    CallExpression(path: any) {
      const callee = path.node.callee;
      if (!t.isIdentifier(callee) || !ccNames.has(callee.name)) return;

      const firstArg = path.node.arguments[0];
      if (!firstArg || !t.isFunction(firstArg)) return;

      const componentFn = firstArg as t.Function;
      functions.add(componentFn);

      const parent = path.parentPath;
      if (
        parent &&
        parent.isVariableDeclarator &&
        parent.isVariableDeclarator()
      ) {
        const id = parent.node.id;
        if (t.isIdentifier(id)) {
          names.set(id.name, componentFn);
        }
      }
    },
  });

  // Second pass: determine which component functions are exported.
  traverse(ast, {
    ExportNamedDeclaration(path: any) {
      const declaration = path.node.declaration;
      if (!t.isVariableDeclaration(declaration)) return;
      for (const decl of declaration.declarations) {
        const init = decl.init;
        if (!init || !t.isCallExpression(init)) continue;
        const callee = init.callee;
        if (!t.isIdentifier(callee) || !ccNames.has(callee.name)) continue;
        const firstArg = init.arguments[0];
        if (!firstArg || !t.isFunction(firstArg)) continue;
        exported.add(firstArg as t.Function);
      }
    },
    ExportDefaultDeclaration(path: any) {
      const decl = path.node.declaration;
      if (t.isIdentifier(decl)) {
        const componentFn = names.get(decl.name);
        if (componentFn) {
          exported.add(componentFn);
        }
      } else if (t.isCallExpression(decl)) {
        const callee = decl.callee;
        if (t.isIdentifier(callee) && ccNames.has(callee.name)) {
          const firstArg = decl.arguments[0];
          if (firstArg && t.isFunction(firstArg)) {
            exported.add(firstArg as t.Function);
          }
        }
      }
    },
  });

  return { functions, names, exported };
}

export function computeLocalScopes(
  ast: t.Node,
  names: ImportNames,
): Map<t.Function, ReactiveScope> {
  const scopes = new Map<t.Function, ReactiveScope>();
  traverse(ast, {
    Function(path: any) {
      const scope: ReactiveScope = { bindings: new Map() };
      trackLocalScopeBindings(path, names, scope);
      scopes.set(path.node, scope);
    },
  });
  return scopes;
}

export type CallSite = {
  callee: t.Function;
  props: { name: string; value: t.Expression }[];
  /** Spread expressions forwarded to the child. */
  spreads: t.Expression[];
};

export function collectComponentCallGraph(
  ast: t.Node,
  componentNames: Map<string, t.Function>,
): Map<t.Function, CallSite[]> {
  const callGraph = new Map<t.Function, CallSite[]>();
  if (componentNames.size === 0) return callGraph;

  traverse(ast, {
    JSXElement(path: any) {
      const name = path.node.openingElement.name;
      if (!t.isJSXIdentifier(name)) return;

      const callee = componentNames.get(name.name);
      if (!callee) return;

      const callerPath = path.findParent((p: any) => p.isFunction());
      const callerFn = callerPath ? callerPath.node : null;
      if (!callerFn) return;

      const props: { name: string; value: t.Expression }[] = [];
      const spreads: t.Expression[] = [];
      for (const attr of path.node.openingElement.attributes) {
        if (t.isJSXSpreadAttribute(attr)) {
          if (attr.argument) {
            spreads.push(attr.argument as t.Expression);
          }
          continue;
        }
        if (t.isJSXAttribute(attr)) {
          const attrName = (attr.name as t.JSXIdentifier).name;
          if (!attrName) continue;
          if (t.isJSXExpressionContainer(attr.value)) {
            const expr = attr.value.expression;
            if (!expr || t.isJSXEmptyExpression(expr)) continue;
            props.push({ name: attrName, value: expr as t.Expression });
          }
        }
      }

      const childExprs: t.Expression[] = [];
      for (const child of path.node.children) {
        if (t.isJSXExpressionContainer(child)) {
          const expr = child.expression;
          if (!expr || t.isJSXEmptyExpression(expr)) continue;
          childExprs.push(expr as t.Expression);
        }
      }
      if (childExprs.length === 1) {
        props.push({ name: "children", value: childExprs[0]! });
      } else if (childExprs.length > 1) {
        props.push({ name: "children", value: t.arrayExpression(childExprs) });
      }

      const sites = callGraph.get(callerFn) ?? [];
      sites.push({ callee, props, spreads });
      callGraph.set(callerFn, sites);
    },
  });

  return callGraph;
}

export function buildFullScope(
  localScopes: Map<t.Function, ReactiveScope>,
  fn: t.Function,
  reactiveProps: Set<string>,
): ReactiveScope | null {
  const localScope = localScopes.get(fn);
  if (!localScope) return null;
  const fullScope: ReactiveScope = { bindings: new Map(localScope.bindings) };
  trackPropBindings(fullScope, fn.params[0], reactiveProps);
  promoteLocalHelpers(fullScope, localScope);
  return fullScope;
}

/**
 * Which props of each component can receive reactive values, from the JSX
 * call sites in `callGraph`. A component no call site in the graph renders
 * (used through a map, `<Dynamic>`, a registry, or only from other files)
 * may get reactive values from callers this graph cannot see, so it starts
 * with all its props reactive, as the transform treats its own props; so do
 * the components in `entries` (exports whose callers are elsewhere), with
 * the props given there. Without this, such a component passed every prop
 * on to its children as static.
 */
export function propagateReactiveProps(
  localScopes: Map<t.Function, ReactiveScope>,
  callGraph: Map<t.Function, CallSite[]>,
  componentFunctions: Set<t.Function>,
  entries: Map<t.Function, Set<string>> = new Map(),
): Map<t.Function, Set<string>> {
  const reactiveProps = new Map<t.Function, Set<string>>();

  const rendered = new Set<t.Function>();
  for (const sites of callGraph.values()) {
    for (const site of sites) rendered.add(site.callee);
  }
  for (const fn of componentFunctions) {
    if (!rendered.has(fn)) reactiveProps.set(fn, getAllPropNames(fn.params[0]));
  }
  for (const [fn, props] of entries) {
    reactiveProps.set(fn, new Set([...(reactiveProps.get(fn) ?? []), ...props]));
  }

  // Initial pass: mark props reactive when passed from a local reactive source.
  for (const [callerFn, sites] of callGraph) {
    const localScope = localScopes.get(callerFn);
    if (!localScope) continue;
    for (const site of sites) {
      const calleeReactive =
        reactiveProps.get(site.callee) ?? new Set<string>();
      for (const prop of site.props) {
        if (containsReactiveValue(prop.value, localScope)) {
          calleeReactive.add(prop.name);
        }
      }
      reactiveProps.set(site.callee, calleeReactive);
    }
  }

  // Fixed-point propagation: if a caller's prop is reactive, it stays reactive
  // in the callee. Worklist terminates because sets only grow.
  const worklist = new Set<t.Function>(componentFunctions);
  while (worklist.size > 0) {
    const callerFn = worklist.values().next().value as t.Function;
    worklist.delete(callerFn);

    const callerReactive = reactiveProps.get(callerFn) ?? new Set<string>();
    const fullScope = buildFullScope(localScopes, callerFn, callerReactive);
    if (!fullScope) continue;

    const sites = callGraph.get(callerFn) ?? [];
    for (const site of sites) {
      const calleeReactive =
        reactiveProps.get(site.callee) ?? new Set<string>();
      const initialSize = calleeReactive.size;
      for (const prop of site.props) {
        if (containsReactiveValue(prop.value, fullScope)) {
          calleeReactive.add(prop.name);
        }
      }
      for (const spread of site.spreads) {
        const resolved = t.isObjectExpression(spread)
          ? spread
          : t.isIdentifier(spread)
            ? resolveLocalObjectLiteral(callerFn, spread.name)
            : null;
        if (resolved) {
          analyzeObjectLiteralSpread(resolved, fullScope, calleeReactive);
        } else {
          // Unknown spread: conservatively mark all known callee props as reactive.
          const allCalleeProps = getAllPropNames(site.callee.params[0]);
          for (const propName of allCalleeProps) {
            calleeReactive.add(propName);
          }
        }
      }
      if (calleeReactive.size > initialSize) {
        reactiveProps.set(site.callee, calleeReactive);
        worklist.add(site.callee);
      }
    }
  }

  return reactiveProps;
}

interface DerivedLocalOptions {
  derivedLocals?: boolean;
  dev?: boolean;
  filename?: string;
  /** Diagnostic sink; `transformJSX` passes one bound to the source text. */
  report?: Reporter;
  resolveImport?: (source: string, fromFile: string) => string | null;
}

interface DerivedLocal {
  declaration: NodePath<t.VariableDeclarator>;
  binding: AstBinding;
  promotion: DerivedPromotion;
}

function hasSnapshotPragma(node: t.Node): boolean {
  return (
    node.leadingComments?.some((comment) =>
      /\bsinwan-snapshot\b/.test(comment.value),
    ) ?? false
  );
}

function isTypePosition(ref: NodePath): boolean {
  return ref.findParent((parent) => parent.isTSType()) != null;
}

function hasPureJSDoc(node: t.Node | null | undefined): boolean {
  return (
    node?.leadingComments?.some(
      (comment) =>
        comment.type === "CommentBlock" &&
        comment.value.includes("@sinwan-pure"),
    ) ?? false
  );
}

function canRewriteDerivedReference(ref: NodePath): boolean {
  if (!ref.isIdentifier() || !ref.isReferencedIdentifier()) return false;
  if (isTypePosition(ref)) return true;
  if (isPureArrayReadReceiver(ref)) return true;
  let target: NodePath = ref;
  while (
    ((target.parentPath?.isMemberExpression() ||
      target.parentPath?.isOptionalMemberExpression()) &&
      target.key === "object") ||
    ((target.parentPath?.isTSNonNullExpression() ||
      target.parentPath?.isTSAsExpression() ||
      target.parentPath?.isTSTypeAssertion() ||
      target.parentPath?.isTSSatisfiesExpression() ||
      target.parentPath?.isParenthesizedExpression()) &&
      target.key === "expression")
  ) {
    target = target.parentPath;
  }
  const parent = target.parentPath;
  return !(
    (parent?.isAssignmentExpression() && target.key === "left") ||
    parent?.isUpdateExpression() ||
    parent?.isUnaryExpression({ operator: "delete" }) ||
    ((parent?.isForInStatement() || parent?.isForOfStatement()) &&
      target.key === "left") ||
    (target !== ref &&
      (parent?.isCallExpression() || parent?.isOptionalCallExpression()) &&
      target.key === "callee")
  );
}

/** Array reads that return a new array, so their result is a known array too. */
const ARRAY_RESULT_READS = new Set(["map", "filter", "flatMap", "flat", "slice", "concat"]);

/** Array reads whose first argument is a callback the array calls. */
const CALLBACK_ARRAY_READS = new Set([
  "map",
  "filter",
  "flatMap",
  "find",
  "findIndex",
  "some",
  "every",
  "reduce",
]);

/** Non-mutating array reads. `list.push` stays a snapshot; `list.map` can re-read. */
const PURE_ARRAY_READS = new Set([
  ...ARRAY_RESULT_READS,
  ...CALLBACK_ARRAY_READS,
  "join",
  "at",
  "includes",
  "indexOf",
  "entries",
  "keys",
  "values",
]);

/** Non-mutating `Date` reads. `setFullYear` stays a snapshot. */
const DATE_READS = new Set([
  "getFullYear",
  "getMonth",
  "getDate",
  "getDay",
  "getTime",
  "getHours",
  "getMinutes",
  "getSeconds",
  "getMilliseconds",
  "valueOf",
]);

/** Array reads with a callback argument that are accepted by name on any receiver. */
const WELL_KNOWN_CALLBACK_READS = new Set([
  ...CALLBACK_ARRAY_READS,
  "findLast",
  "findLastIndex",
  "reduceRight",
  "toSorted",
]);

/**
 * Non-mutating string, array and number reads accepted by name on a receiver
 * the compiler cannot type (`name.value.trim()`, `props.items.filter(…)`,
 * `phones.filter(…)` on an import). The derived local becomes a cached
 * `computed`, so a same-named method with side effects runs once per change.
 */
const WELL_KNOWN_READS = new Set([
  ...PURE_ARRAY_READS,
  ...WELL_KNOWN_CALLBACK_READS,
  "lastIndexOf",
  "toReversed",
  "toSpliced",
  "with",
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "startsWith",
  "endsWith",
  "padStart",
  "padEnd",
  "substring",
  "split",
  "replace",
  "replaceAll",
  "charAt",
  "repeat",
  "normalize",
  "localeCompare",
  "toFixed",
  "toPrecision",
  "toLocaleString",
  "toString",
]);

/** Reads that do not mutate the receiver. */
const PURE_METHOD_READS = new Set([...PURE_ARRAY_READS, ...DATE_READS, ...WELL_KNOWN_READS]);

/** Local name of the `computed` import added for cached derived locals. */
const COMPUTED_HELPER = "_$computed";

type BuiltinKind = "array" | "date";

function builtinKindOfType(node: t.Node | null | undefined): BuiltinKind | null {
  const typeNode = unwrapTypeNode(node);
  if (typeNode?.type === "TSArrayType") return "array";
  if (typeNode?.type !== "TSTypeReference") return null;
  const name = (typeNode as { typeName?: t.Node }).typeName;
  if (!t.isIdentifier(name)) return null;
  if (name.name === "Array" || name.name === "ReadonlyArray") return "array";
  return name.name === "Date" ? "date" : null;
}

function isGlobalArrayFrom(callee: t.Node, scope: NodePath["scope"]): boolean {
  return (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.object, { name: "Array" }) &&
    t.isIdentifier(callee.property, { name: "from" }) &&
    !scope.getBinding("Array")
  );
}

/**
 * Whether `node` is known to be a built-in array or `Date`: an array literal,
 * `Array.from(...)`, an array read that returns a new array, a `const` typed or
 * initialized as one, or a call to a same-file function with that return type.
 * Anything else (props, imports, arbitrary objects) is unknown.
 */
function builtinKindOf(
  node: t.Node,
  scope: NodePath["scope"],
  seen: Set<t.Node> = new Set(),
): BuiltinKind | null {
  const expr = t.unwrapParens(node);
  if (expr.type === "ArrayExpression") return "array";
  if (t.isCallExpression(expr)) {
    const callee = t.unwrapParens(expr.callee as t.Node);
    if (isGlobalArrayFrom(callee, scope)) return "array";
    if (t.isMemberExpression(callee)) {
      return !callee.computed &&
        t.isIdentifier(callee.property) &&
        ARRAY_RESULT_READS.has(callee.property.name) &&
        builtinKindOf(callee.object as t.Node, scope, seen) === "array"
        ? "array"
        : null;
    }
    const fn = t.isIdentifier(callee) ? scope.getBinding(callee.name)?.path : undefined;
    const declared = fn?.isVariableDeclarator() ? fn.node.init : fn?.node;
    return functionParamCount(declared) === null
      ? null
      : builtinKindOfType(declared?.returnType);
  }
  if (!t.isIdentifier(expr)) return null;
  const binding = scope.getBinding(expr.name);
  if (
    !binding ||
    binding.kind !== "const" ||
    !binding.path.isVariableDeclarator() ||
    seen.has(binding.path.node)
  ) {
    return null;
  }
  seen.add(binding.path.node);
  const declarator = binding.path.node;
  return (
    builtinKindOfType(declarator.id?.typeAnnotation) ??
    (declarator.init ? builtinKindOf(declarator.init, binding.path.scope, seen) : null)
  );
}

function functionParamCount(node: t.Node | null | undefined): number | null {
  if (
    !node ||
    (!t.isFunctionDeclaration(node) &&
      !t.isFunctionExpression(node) &&
      !t.isArrowFunctionExpression(node))
  ) {
    return null;
  }
  return node.params.length;
}

function isPureArrayReadReceiver(ref: NodePath): boolean {
  const member = ref.parentPath;
  if (
    !member ||
    (!member.isMemberExpression() && !member.isOptionalMemberExpression()) ||
    ref.key !== "object" ||
    member.node.computed ||
    !t.isIdentifier(member.node.property) ||
    !PURE_METHOD_READS.has(member.node.property.name)
  ) {
    return false;
  }
  const call = member.parentPath;
  return (
    !!call &&
    (call.isCallExpression() || call.isOptionalCallExpression()) &&
    member.key === "callee"
  );
}

interface DerivedSafetyContext {
  scope: ReactiveScope;
  names: ImportNames;
  derived: Map<AstBinding, DerivedLocal>;
  pureImports: PureImports;
  /** Inline callbacks of a known array read. Their bodies are inspected. */
  callbacks: Set<t.Node>;
  /** Local getters being inspected, so recursive getters stay eager. */
  visiting: Set<t.Node>;
  /** Set when a read was accepted by name only: the local becomes a cached `computed`. */
  cached: boolean;
}

interface DerivedSafety {
  safe: boolean;
  reactive: boolean;
}

function callParts(path: NodePath): { callee: t.Node; args: t.Node[] } {
  const call = t.unwrapCall(path.node) as { callee: t.Node; arguments?: t.Node[] };
  return { callee: t.unwrapParens(call.callee), args: call.arguments ?? [] };
}

/** A same-file function annotated `/** @sinwan-pure *\/`, directly or on its `export`. */
function isSameFilePureFunction(binding: AstBinding): boolean {
  const owner = binding.path.parentPath?.node;
  if (binding.path.isFunctionDeclaration()) {
    return (
      hasPureJSDoc(binding.path.node) ||
      (owner?.type === "ExportNamedDeclaration" && hasPureJSDoc(owner))
    );
  }
  if (!binding.path.isVariableDeclarator()) return false;
  const declarator = binding.path.node;
  const exported = binding.path.parentPath?.parentPath?.node;
  return (
    functionParamCount(declarator.init) != null &&
    (hasPureJSDoc(declarator) ||
      hasPureJSDoc(declarator.init) ||
      hasPureJSDoc(owner) ||
      (exported?.type === "ExportNamedDeclaration" && hasPureJSDoc(exported)))
  );
}

/** A same-file or imported `@sinwan-pure` function referenced by name. */
function isPureFunctionReference(
  node: t.Node | undefined,
  path: NodePath,
  pureImports: PureImports,
): boolean {
  if (!t.isIdentifier(node)) return false;
  const binding = path.scope.getBinding(node.name);
  if (!binding) return false;
  return (
    isSameFilePureFunction(binding) ||
    ((binding.path.isImportSpecifier() ||
      binding.path.isImportDefaultSpecifier()) &&
      pureImports.direct.has(node.name))
  );
}

/**
 * An array read's callback is safe inline, where its body is inspected, or as
 * a reference to a `@sinwan-pure` function. Any other function may have side
 * effects that would re-run on every read.
 */
function acceptCallback(
  arg: t.Node | undefined,
  path: NodePath,
  ctx: DerivedSafetyContext,
): boolean {
  if (t.isArrowFunctionExpression(arg) || t.isFunctionExpression(arg)) {
    ctx.callbacks.add(arg);
    return true;
  }
  return isPureFunctionReference(arg, path, ctx.pureImports);
}

/**
 * `Array.from(...)`, a non-mutating read on a known array, or a `Date` getter
 * on a known `Date`. A method name alone is not enough: `query.filter(...)` on
 * an unknown object may mutate it.
 */
function isBuiltinReadCall(
  path: NodePath,
  callee: t.Node,
  args: t.Node[],
  ctx: DerivedSafetyContext,
): boolean {
  if (isGlobalArrayFrom(callee, path.scope)) {
    return args.length < 2 || acceptCallback(args[1], path, ctx);
  }
  if (!t.isMemberExpression(callee) || callee.computed || !t.isIdentifier(callee.property)) {
    return false;
  }
  const method = callee.property.name;
  const kind = builtinKindOf(callee.object as t.Node, path.scope);
  if (kind === "date") return DATE_READS.has(method);
  if (kind === "array" && PURE_ARRAY_READS.has(method)) {
    return !CALLBACK_ARRAY_READS.has(method) || acceptCallback(args[0], path, ctx);
  }
  return isWellKnownRead(path, method, args, ctx);
}

/**
 * A call of a `WELL_KNOWN_READS` method on any receiver. Callbacks must be
 * inline or `@sinwan-pure`; `replace`'s replacement must be a literal, a
 * template or such a callback. Marks the local as cached.
 */
function isWellKnownRead(
  path: NodePath,
  method: string,
  args: t.Node[],
  ctx: DerivedSafetyContext,
): boolean {
  if (!WELL_KNOWN_READS.has(method)) return false;
  if (
    WELL_KNOWN_CALLBACK_READS.has(method) &&
    !(method === "toSorted" && args.length === 0) &&
    !acceptCallback(args[0], path, ctx)
  ) {
    return false;
  }
  if (method === "replace" || method === "replaceAll") {
    const replacement = args[1];
    if (
      !t.isLiteral(replacement) &&
      !t.isTemplateLiteral(replacement) &&
      !acceptCallback(replacement, path, ctx)
    ) {
      return false;
    }
  }
  ctx.cached = true;
  return true;
}

/**
 * `yearNow()` where `const yearNow = () => expr` is a local zero-arity getter.
 * The call is as safe, and as reactive, as `expr`. Returns `null` when the
 * callee is not such a getter.
 */
function inspectLocalGetterCall(
  path: NodePath,
  ctx: DerivedSafetyContext,
): DerivedSafety | null {
  const { callee, args } = callParts(path);
  if (args.length !== 0 || !t.isIdentifier(callee)) return null;
  const binding = path.scope.getBinding(callee.name);
  if (!binding?.path.isVariableDeclarator() || isSameFilePureFunction(binding)) {
    return null;
  }
  const declarator = binding.path;
  const getter = declarator.node.init;
  if (functionParamCount(getter) !== 0) return null;
  if (
    !t.isArrowFunctionExpression(getter) ||
    getter.async ||
    t.isBlockStatement(getter.body) ||
    ctx.visiting.has(getter)
  ) {
    return { safe: false, reactive: false };
  }
  ctx.visiting.add(getter);
  const result = inspectDerivedExpression(
    singlePath(declarator.get("init.body")),
    declarator.node.start ?? Infinity,
    ctx,
  );
  ctx.visiting.delete(getter);
  return result;
}

function isPureDerivedCall(path: NodePath, ctx: DerivedSafetyContext): boolean {
  const { callee, args } = callParts(path);
  if (isBuiltinReadCall(path, callee, args, ctx)) return true;

  // Member expression calls: Utils.merge(...), ns.cn(...), ns.Utils.merge(...)
  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    // Walk the member chain to collect the root identifier and all property names.
    // e.g. ns.Utils.merge → root="ns", props=["Utils", "merge"]
    // e.g. ns.cn → root="ns", props=["cn"]
    // e.g. helpers.merge → root="helpers", props=["merge"]
  const props: string[] = [];
  let node: t.Node = t.unwrapParens(callee);
  while (true) {
    node = t.unwrapParens(node);
    if (t.isChainExpression(node)) {
      node = t.unwrapChain(node);
      continue;
    }
    if (!t.isMemberExpression(node)) break;
    const prop = node.property;
    if (t.isIdentifier(prop)) {
      props.unshift(prop.name);
    } else if (t.isStringLiteral(prop)) {
      props.unshift(prop.value);
    } else {
      return false;
    }
    node = node.object as t.Node;
  }
    if (!t.isIdentifier(node)) return false;
    const root = node.name;

    // Class/object member call: Utils.merge(...) where Utils is a pure import
    if (ctx.pureImports.member.has(root)) {
      return true;
    }
    // Namespace call: ns.cn(...) or ns.Utils.merge(...)
    // If ANY property in the chain is in the pure set, the call is pure.
    // - ns.cn() → cn is a pure function → pure call
    // - ns.Utils.merge() → Utils is a pure class → any static method is pure
    const nsMembers = ctx.pureImports.namespace.get(root);
    if (nsMembers && props.some((p) => nsMembers.has(p))) {
      return true;
    }
    return false;
  }

  if (!t.isIdentifier(callee)) return false;
  const binding = path.scope.getBinding(callee.name);
  if (!binding) {
    return (
      ["Boolean", "Number", "String"].includes(callee.name) &&
      args.length === 1
    );
  }
  // Same-file and imported `/** @sinwan-pure */` helpers. Argument count is
  // not restricted.
  if (isPureFunctionReference(callee, path, ctx.pureImports)) return true;
  if (args.length !== 0 || !binding.path.isVariableDeclarator())
    return false;
  const { id, init } = binding.path.node;
  return (
    t.isArrayPattern(id) &&
    id.elements[0] === binding.identifier &&
    t.isCallExpression(init) &&
    t.isIdentifier(init.callee) &&
    ctx.names.useState.has(init.callee.name) &&
    binding.path.scope
      .getBinding(init.callee.name)
      ?.path.isImportSpecifier() === true
  );
}

function inspectDerivedExpression(
  root: NodePath,
  before: number,
  ctx: DerivedSafetyContext,
): DerivedSafety {
  let safe = true;
  let reactive = false;
  const inspect = (path: NodePath): void => {
    if (!safe || path.isTSType()) {
      path.skip();
      return;
    }
    const node = path.node;
    if (path.isReferencedIdentifier()) {
      const binding = path.scope.getBinding(path.node.name);
      if (
        binding &&
        (!binding.constant ||
          binding.kind === "let" ||
          binding.kind === "var" ||
          (binding.path.isVariableDeclarator() &&
            (binding.path.node.start ?? -1) >= before))
      ) {
        safe = false;
        return;
      }
      if (binding && ctx.derived.has(binding)) reactive = true;
      if (isReactiveRead(node, ctx.scope)) reactive = true;
    } else if (path.isMemberExpression() || path.isOptionalMemberExpression()) {
      if (isReactiveRead(node, ctx.scope)) reactive = true;
    } else if (path.isCallExpression() || path.isOptionalCallExpression()) {
      const getter = isReactiveImportCall(path.node, ctx.scope)
        ? { safe: true, reactive: true }
        : inspectLocalGetterCall(path, ctx);
      if (getter) {
        if (!getter.safe) safe = false;
        if (getter.reactive) reactive = true;
      } else if (!isPureDerivedCall(path, ctx)) {
        safe = false;
      }
      if (isGetterCall(path.node, ctx.scope)) reactive = true;
    } else if (
      (path.isArrowFunctionExpression() || path.isFunctionExpression()) &&
      ctx.callbacks.has(path.node)
    ) {
      // Callback of a known array read. Its body is inspected.
    } else if (path.isSpreadElement()) {
      // Spread elements inside object/array literals are safe only if the
      // spread argument itself is a safe expression; the traverse will
      // visit and validate the argument separately.
    } else if (
      !(
        path.isIdentifier() ||
        path.isLiteral() ||
        path.isTemplateLiteral() ||
        path.isTemplateElement() ||
        path.isBinaryExpression() ||
        path.isLogicalExpression() ||
        path.isConditionalExpression() ||
        path.isObjectExpression() ||
        path.isObjectProperty() ||
        path.isArrayExpression() ||
        path.isParenthesizedExpression() ||
        path.node.type === "ChainExpression" ||
        (path.isUnaryExpression() && path.node.operator !== "delete") ||
        path.isTSAsExpression() ||
        path.isTSSatisfiesExpression() ||
        path.isTSNonNullExpression() ||
        path.isTSTypeAssertion()
      )
    ) {
      safe = false;
    }
  };
  inspect(root);
  if (safe) root.traverse({ enter: inspect });
  return { safe, reactive };
}

/** How a component-body `const` can be promoted: not at all, as a getter, or as a cached `computed`. */
type DerivedPromotion = "none" | "getter" | "computed";

function derivedPromotion(
  declaration: NodePath<t.VariableDeclarator>,
  scope: ReactiveScope,
  names: ImportNames,
  derived: Map<AstBinding, DerivedLocal>,
  pureImports: PureImports,
): DerivedPromotion {
  const init = singlePath(declaration.get("init"));
  init.assertExpression();
  const ctx: DerivedSafetyContext = {
    scope,
    names,
    derived,
    pureImports,
    callbacks: new Set(),
    visiting: new Set(),
    cached: false,
  };
  const { safe, reactive } = inspectDerivedExpression(
    init,
    declaration.node.start ?? Infinity,
    ctx,
  );
  if (!safe || !reactive) return "none";
  return ctx.cached ? "computed" : "getter";
}

/**
 * Whether an unpromoted `const` should get SW110 while derived locals are on:
 * its initializer reads reactive state outside nested functions, and it is not
 * an explicit getter, a reactive source (`computed(…)`, `signal(…)`), a hook
 * (`use…`) or a factory (`create…`), which run once by design.
 */
function isSilentSnapshotInitializer(
  init: t.Expression,
  scope: ReactiveScope,
  names: ImportNames,
): boolean {
  if (isFunctionLike(init) || isReactiveContainer(init, scope, names)) return false;
  if (t.isCallExpression(init)) {
    const callee = t.unwrapParens(init.callee as t.Node);
    const name = t.isIdentifier(callee)
      ? callee.name
      : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
        ? callee.property.name
        : "";
    if (/^(use|create)[A-Z]/.test(name) || RAW_PROPS_READERS.has(name)) return false;
  }
  return containsReactiveRead(init, scope);
}

/** `getRawProps(props)` and `getSpreadProps(props)` return props with their getters kept, so destructuring them is not a snapshot. */
const RAW_PROPS_READERS: ReadonlySet<string> = new Set(["getRawProps", "getSpreadProps"]);

/**
 * Whether `expr` evaluates to a reactive container rather than a value: a
 * `signal`/`computed`/store call, a local bound to one, or a choice between
 * containers (`controlled ? computed(() => props.open) : openLocal`). The
 * choice is made once on purpose; reads of the container (`open.value`) stay
 * live, so it is not a silent snapshot.
 */
function isReactiveContainer(expr: t.Expression, scope: ReactiveScope, names: ImportNames): boolean {
  const node = t.unwrapParens(expr) as t.Expression;
  if (isReactiveSourceCall(node, names)) return true;
  if (t.isIdentifier(node)) {
    const kind = scope.bindings.get(node.name)?.kind;
    return kind === "signal" || kind === "computed" || kind === "mutable";
  }
  if (node.type === "ConditionalExpression") {
    return [node.consequent, node.alternate].every(
      (branch) => branch != null && isReactiveContainer(branch as t.Expression, scope, names),
    );
  }
  if (node.type === "LogicalExpression") {
    return [node.left, node.right].every(
      (side) => side != null && isReactiveContainer(side as t.Expression, scope, names),
    );
  }
  return false;
}

/** Adds `import { computed as _$computed } from "sinwan/reactivity"` once. */
function ensureComputedImport(ast: t.Node): void {
  const body = (ast as t.File).program.body;
  const present = body.some(
    (statement) =>
      t.isImportDeclaration(statement) &&
      statement.source.value === "sinwan/reactivity" &&
      statement.specifiers.some(
        (spec) => t.isImportSpecifier(spec) && spec.local.name === COMPUTED_HELPER,
      ),
  );
  if (present) return;
  body.unshift(
    t.importDeclaration(
      [t.importSpecifier(t.identifier(COMPUTED_HELPER), t.identifier("computed"))],
      t.stringLiteral("sinwan/reactivity"),
    ),
  );
}

function promoteReactiveConstInitializers(
  ast: t.Node,
  options: DerivedLocalOptions,
): void {
  if (!options.derivedLocals && !options.dev) return;
  const report =
    options.report ??
    createReporter("", options.filename ?? "<module>", warnDiagnostic);
  const names = trackReactiveImports(ast, options);
  const pureImports = collectPureImports(
    ast,
    options.filename,
    options.resolveImport,
  );
  const { functions } = collectComponentFunctions(ast, names.cc);
  let usesComputed = false;
  // Re-crawl the program scope so bindings injected by autoWrapComponents
  // (e.g. the `cc` import) are visible to the module-kind guard below.
  traverse(ast, {
    Program(p) {
      p.scope.crawl();
    },
  });
  traverse(ast, {
    Function(fnPath) {
      if (!t.isFunction(fnPath.node) || !functions.has(fnPath.node)) return;
      const factory = fnPath.parentPath;
      if (
        !factory ||
        !factory.isCallExpression() ||
        !t.isIdentifier(factory.node.callee) ||
        factory.scope.getBinding(factory.node.callee.name)?.kind !== "module"
      )
        return;
      const body = singlePath(fnPath.get("body"));
      if (!body.isBlockStatement()) return;
      let hasDirectEval = false;
      fnPath.traverse({
        CallExpression(p) {
          if (
            t.isIdentifier(p.node.callee, { name: "eval" }) &&
            !p.scope.getBinding("eval")
          )
            hasDirectEval = true;
        },
      });
      if (hasDirectEval) return;
      const scope: ReactiveScope = { bindings: new Map() };
      trackPropBindings(
        scope,
        fnPath.node.params[0],
        getAllPropNames(fnPath.node.params[0]),
      );
      trackLocalScopeBindings(fnPath, names, scope, true);
      const derived = new Map<AstBinding, DerivedLocal>();
      const statements = body.get("body");
      // A block body is always a statement list.
      if (!Array.isArray(statements)) return;
      for (const statement of statements) {
        if (
          !statement.isVariableDeclaration({ kind: "const" }) ||
          hasSnapshotPragma(statement.node)
        )
          continue;
        for (const declaration of (() => {
          const decls = statement.get("declarations");
          return Array.isArray(decls) ? decls : [decls];
        })()) {
          const { id, init } = declaration.node;
          if (
            !id ||
            !init ||
            hasSnapshotPragma(declaration.node) ||
            hasSnapshotPragma(init)
          )
            continue;
          if (!t.isIdentifier(id)) {
            if (!options.derivedLocals || !options.dev) continue;
            const bound: string[] = [];
            collectPatternNames(id, bound);
            const used = bound.filter((name) => {
              const local = declaration.scope.getBinding(name);
              return local !== undefined && isUsedInJsx(local);
            });
            if (used.length > 0 && isSilentSnapshotInitializer(init, scope, names)) {
              report(
                "SW110",
                id.start,
                `destructured local${used.length > 1 ? "s" : ""} ${used.map((name) => `"${name}"`).join(", ")} ${used.length > 1 ? "are" : "is"} read once: derived locals do not cover destructuring.`,
                "Keep the whole value live, as computed(() => …) or a getter, and read its parts in JSX; use /* sinwan-snapshot */ for an intentional snapshot.",
              );
            }
            continue;
          }
          const binding = declaration.scope.getBinding(id.name)!;
          if (!binding.constant || !binding.referenced) continue;
          const promotion = binding.referencePaths.every(canRewriteDerivedReference)
            ? derivedPromotion(declaration, scope, names, derived, pureImports)
            : "none";
          if (promotion !== "none") {
            derived.set(binding, { declaration, binding, promotion });
          } else if (
            options.derivedLocals &&
            options.dev &&
            isUsedInJsx(binding) &&
            isSilentSnapshotInitializer(init, scope, names)
          ) {
            report(
              "SW110",
              id.start,
              `derived local "${id.name}" is read once: its initializer is not a read the compiler can re-run.`,
              "Use computed(() => …) or inline it in JSX; mark a pure helper /** @sinwan-pure */; use /* sinwan-snapshot */ for an intentional snapshot.",
            );
          }
        }
      }
      for (const { declaration, binding, promotion } of derived.values()) {
        const { id, init } = declaration.node;
        if (!t.isIdentifier(id) || !t.isExpression(init)) continue;
        if (!options.derivedLocals) {
          if (isUsedInJsx(binding)) {
            report(
              "SW110",
              id.start,
              `derived local "${id.name}" snapshots a reactive read used in JSX.`,
              "Enable derivedLocals or use a getter/computed; use /* sinwan-snapshot */ for an intentional snapshot.",
            );
          }
          continue;
        }
        const cached = promotion === "computed";
        const getter = t.arrowFunctionExpression([], init);
        if (t.isTSTypeAnnotation(id.typeAnnotation)) {
          getter.returnType = id.typeAnnotation;
          id.typeAnnotation = null;
        }
        declaration.node.init = cached
          ? t.callExpression(t.identifier(COMPUTED_HELPER), [getter])
          : getter;
        if (cached) usesComputed = true;
        for (const ref of binding.referencePaths) {
          if (isTypePosition(ref)) continue;
          if (
            options.dev &&
            ref.parentPath?.isIfStatement() &&
            ref.key === "test" &&
            ref.getFunctionParent()?.node === fnPath.node
          ) {
            report(
              "SW111",
              ref.node.start,
              `derived local "${id.name}" in a setup if is read once, not a reactive branch.`,
              "The compiler calls its getter to preserve boolean semantics; use Show for reactive control flow.",
            );
          }
          if (ref.parentPath?.isObjectProperty({ shorthand: true })) {
            ref.parentPath.node.shorthand = false;
          }
          ref.replaceWith(
            cached
              ? t.memberExpression(t.identifier(id.name), t.identifier("value"))
              : t.callExpression(t.identifier(id.name), []),
          );
        }
      }
      fnPath.scope.crawl();
    },
  });
  if (usesComputed) ensureComputedImport(ast);
}

/** Whether any reference to `binding` sits inside a JSX expression. */
function isUsedInJsx(binding: AstBinding): boolean {
  return binding.referencePaths.some((ref) =>
    ref.findParent((p) => p.isJSXExpressionContainer()),
  );
}

const readerParamCache = new Map<string, FileScan<Map<string, number[]>>>();

function unwrapTypeNode(node: t.Node | null | undefined): t.Node | null {
  if (!node) return null;
  if (node.type === "TSTypeAnnotation" || node.type === "TSParenthesizedType") {
    return unwrapTypeNode(
      (node as { typeAnnotation?: t.Node }).typeAnnotation ?? null,
    );
  }
  return node;
}

/** `LiveRead<T>` marks a parameter that re-reads its argument from a getter. */
function typeReferencesLiveRead(node: t.Node | null | undefined): boolean {
  const typeNode = unwrapTypeNode(node);
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeReference") {
    const name = (typeNode as { typeName?: t.Node }).typeName;
    return t.isIdentifier(name) && name.name === "LiveRead";
  }
  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    const types = (typeNode as { types?: t.Node[] }).types ?? [];
    return types.some((part) => typeReferencesLiveRead(part));
  }
  return false;
}

function readerParamIndexes(params: readonly t.Node[] | undefined): number[] {
  const indexes: number[] = [];
  for (const [index, param] of (params ?? []).entries()) {
    if (!param || param.type === "RestElement") continue;
    const annotated =
      param.type === "AssignmentPattern"
        ? (param as { left?: t.Node }).left
        : param;
    const annotation =
      (param as { typeAnnotation?: t.Node }).typeAnnotation ??
      (annotated as { typeAnnotation?: t.Node } | undefined)?.typeAnnotation;
    if (typeReferencesLiveRead(annotation)) indexes.push(index);
  }
  return indexes;
}

function functionParamsOf(node: t.Node | null | undefined): readonly t.Node[] | null {
  if (
    !node ||
    (!t.isFunctionDeclaration(node) &&
      !t.isFunctionExpression(node) &&
      !t.isArrowFunctionExpression(node))
  ) {
    return null;
  }
  return node.params;
}

function scanReaderExports(
  filePath: string,
  resolveImport?:
    | ((source: string, fromFile: string) => string | null)
    | undefined,
  depth = 0,
): FileScan<Map<string, number[]>> {
  const cached = freshScan(readerParamCache, filePath);
  if (cached) return cached;
  const found = new Map<string, number[]>();
  const scan = { value: found, stamps: ownStamp(filePath) };
  readerParamCache.set(filePath, scan);
  if (depth > 10) return scan;
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf-8");
  } catch {
    return scan;
  }
  let ast: t.Node;
  try {
    ast = parse(code, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      sourceFilename: filePath,
    });
  } catch {
    return scan;
  }
  const record = (name: string, params: readonly t.Node[] | null) => {
    if (!params) return;
    const indexes = readerParamIndexes(params);
    if (indexes.length > 0) found.set(name, indexes);
  };
  traverse(ast, {
    ExportNamedDeclaration(p) {
      const decl = p.node.declaration;
      if (t.isFunctionDeclaration(decl) && decl.id && t.isIdentifier(decl.id)) {
        record(decl.id.name, decl.params);
      } else if (decl && t.isVariableDeclaration(decl)) {
        for (const declarator of decl.declarations) {
          if (!t.isIdentifier(declarator.id)) continue;
          record(declarator.id.name, functionParamsOf(declarator.init));
        }
      }
      const source = t.moduleSourceValue(p.node.source);
      if (!source) return;
      const resolved = resolveAnyImport(source, filePath, resolveImport);
      if (!resolved) return;
      const nested = scanReaderExports(resolved, resolveImport, depth + 1);
      mergeStamps(scan.stamps, nested.stamps);
      for (const spec of p.node.specifiers ?? []) {
        if (!t.isExportSpecifier(spec)) continue;
        const exported = t.importedBindingName(spec.exported);
        const local = t.importedBindingName(spec.local);
        if (!exported || !local) continue;
        const indexes = nested.value.get(local);
        if (indexes) found.set(exported, indexes);
      }
    },
  });
  return scan;
}

function readerIndexesForCallee(
  path: NodePath,
  imported: Map<string, number[]>,
): number[] {
  const callee = t.unwrapParens(path.node.callee as t.Node);
  if (!t.isIdentifier(callee)) return [];
  const binding = path.scope.getBinding(callee.name);
  if (!binding) return [];
  if (
    binding.path.isImportSpecifier() ||
    binding.path.isImportDefaultSpecifier()
  ) {
    return imported.get(callee.name) ?? [];
  }
  if (binding.path.isFunctionDeclaration()) {
    return readerParamIndexes(binding.path.node.params);
  }
  if (binding.path.isVariableDeclarator()) {
    return readerParamIndexes(functionParamsOf(binding.path.node.init) ?? []);
  }
  return [];
}

/**
 * `createLiveState(..., props.selected)` passes a value into `LiveRead<T>`.
 * Wrap reactive arguments so the reader re-reads props instead of snapshotting.
 * Arguments that are already functions stay as written.
 */
function wrapLiveReadArguments(
  ast: t.Node,
  options: DerivedLocalOptions,
): void {
  const names = trackReactiveImports(ast, options);
  const imported = new Map<string, number[]>();
  const filename = options.filename ? path.resolve(options.filename) : "";
  traverse(ast, {
    ImportDeclaration(p) {
      const source = t.moduleSourceValue(p.node.source);
      if (!source || !filename) return;
      const resolved = resolveAnyImport(source, filename, options.resolveImport);
      if (!resolved) return;
      const exports = scanReaderExports(resolved, options.resolveImport).value;
      for (const spec of p.node.specifiers ?? []) {
        if (t.isImportSpecifier(spec)) {
          const exported = t.importedBindingName(spec.imported);
          const indexes = exported ? exports.get(exported) : undefined;
          if (indexes) imported.set(spec.local.name, indexes);
        } else if (t.isImportDefaultSpecifier(spec)) {
          const indexes = exports.get("default");
          if (indexes) imported.set(spec.local.name, indexes);
        }
      }
    },
  });

  const { functions } = collectComponentFunctions(ast, names.cc);
  const scopes = new Map<t.Function, ReactiveScope>();
  traverse(ast, {
    CallExpression(callPath) {
      const indexes = readerIndexesForCallee(callPath, imported);
      if (indexes.length === 0) return;
      const fnPath = callPath.getFunctionParent();
      const fn = fnPath?.node;
      if (!fnPath || !fn || !t.isFunction(fn) || !functions.has(fn)) return;
      let scope = scopes.get(fn);
      if (!scope) {
        scope = { bindings: new Map() };
        trackPropBindings(
          scope,
          fn.params[0],
          getAllPropNames(fn.params[0]),
        );
        trackLocalScopeBindings(fnPath, names, scope, true);
        scopes.set(fn, scope);
      }
      const argPaths = callPath.get("arguments");
      const args = Array.isArray(argPaths) ? argPaths : [argPaths];
      for (const index of indexes) {
        const argPath = args[index];
        if (!argPath || argPath.node.type === "SpreadElement") continue;
        const expr = t.unwrapParens(argPath.node as t.Expression);
        if (!t.isExpression(expr) || isFunctionLike(expr)) continue;
        if (!containsReactiveRead(expr, scope)) continue;
        argPath.replaceWith(t.arrowFunctionExpression([], argPath.node));
      }
    },
  });
}

export function wrapReactiveExpressions(
  ast: t.Node,
  input: {
    derivedLocals?: boolean;
    dev?: boolean;
    explicitBindings?: boolean;
    analyze?: string;
    analyzeMetadata?: Map<string, Map<string, Set<string>>>;
    resolveImport?: (source: string, fromFile: string) => string | null;
    filename?: string;
    report?: Reporter;
  } = {},
): void {
  const options = { ...input, derivedLocals: input.derivedLocals ?? true };
  promoteReactiveConstInitializers(ast, options);
  wrapLiveReadArguments(ast, options);

  // ─── Load metadata (not a traverse) ───────────────────────
  let metadata: Map<string, Map<string, Set<string>>> | null = null;
  if (options.analyzeMetadata) {
    metadata = options.analyzeMetadata;
  } else if (options.analyze && options.filename) {
    try {
      metadata = loadMetadata(options.analyze);
    } catch {
      metadata = null;
    }
  }
  const absoluteFilename = options.filename
    ? path.resolve(options.filename)
    : null;
  const resolveImport = options.resolveImport;

  // ─── Pass 1: Fused collection (single traverse) ──────────
  // Collects: reactive imports, component functions, exports, local scopes,
  // call graph, cross-module prop metadata, and existing `unwrap` import.
  // Previously 5-7 separate traverses; now one.
  const reactiveImports = collectReactiveImports(ast, options.filename, resolveImport);
  const names: ImportNames = {
    createMutable: new Set(),
    createStore: new Set(),
    persistStore: new Set(),
    signal: new Set(),
    computed: new Set(),
    useState: new Set(),
    useFetch: new Set(),
    cc: new Set(),
    reactHooks: new Set(),
    reactiveObjects: reactiveImports.objects,
    reactiveStores: reactiveImports.stores,
    reactiveStoreApis: reactiveImports.storeApis,
    reactiveFunctions: reactiveImports.functions,
  };
  const componentFunctions = new Set<t.Function>();
  const componentNames = new Map<string, t.Function>();
  const exported = new Set<t.Function>();
  const localScopes = new Map<t.Function, ReactiveScope>();
  const callGraph = new Map<t.Function, CallSite[]>();
  // Raw call graph stores callee names before resolution (see JSXElement visitor).
  const rawCallGraph = new Map<
    t.Function,
    {
      calleeName: string;
      props: { name: string; value: t.Expression }[];
      spreads: t.Expression[];
    }[]
  >();
  const importedReactiveProps = new Map<string, Set<string>>();
  const exportNameByFn = new Map<t.Function, string>();
  let hasUnwrapImport = false;

  traverse(ast, {
    ImportDeclaration(p) {
      const source = t.moduleSourceValue(p.node.source);
      if (!source) return;
      const reactiveAllowed = REACTIVE_SOURCE_MODULES[source];
      const componentAllowed = COMPONENT_FACTORY_MODULES[source];
      if (reactiveAllowed || componentAllowed) {
        for (const spec of p.node.specifiers ?? []) {
          if (!t.isImportSpecifier(spec)) continue;
          const imported = t.importedBindingName(spec.imported);
          if (imported && reactiveAllowed?.has(imported)) {
            addImportLocal(names, imported, spec.local.name);
          } else if (imported && componentAllowed?.has(imported)) {
            names.cc.add(spec.local.name);
          }
        }
      }

      // Check for existing `_$unwrap` local from `sinwan/reactivity`.
      // `import { unwrap }` is a different binding; generated code always
      // calls `_$unwrap`, so only skip inject when that alias already exists.
      if (source === "sinwan/reactivity") {
        for (const spec of p.node.specifiers ?? []) {
          if (
            t.isImportSpecifier(spec) &&
            t.isIdentifier(spec.imported) &&
            spec.imported.name === "unwrap" &&
            spec.local.name === RESOLVE_HELPER
          ) {
            hasUnwrapImport = true;
          }
        }
      }

      // Cross-module reactive prop metadata for imported components
      if (
        metadata &&
        absoluteFilename &&
        resolveImport &&
        source.startsWith(".")
      ) {
        const resolved = resolveImport(source, absoluteFilename);
        if (resolved) {
          const fileProps = metadata.get(resolved);
          if (fileProps) {
            for (const spec of p.node.specifiers ?? []) {
              if (!t.isImportSpecifier(spec)) continue;
              const imported = t.importedBindingName(spec.imported);
              if (!imported || !/^[A-Z]/.test(imported)) continue;
              const props = fileProps.get(imported);
              if (props && props.size > 0) {
                importedReactiveProps.set(spec.local.name, new Set(props));
              }
            }
          }
        }
      }
    },

    CallExpression(p: any) {
      // Collect cc() component functions
      const callee = p.node.callee;
      if (!t.isIdentifier(callee) || !names.cc.has(callee.name)) return;
      const firstArg = p.node.arguments[0];
      if (!firstArg || !t.isFunction(firstArg)) return;
      const componentFn = firstArg as t.Function;
      componentFunctions.add(componentFn);
      const parent = p.parentPath;
      if (
        parent &&
        parent.isVariableDeclarator &&
        parent.isVariableDeclarator()
      ) {
        const id = parent.node.id;
        if (t.isIdentifier(id)) {
          componentNames.set(id.name, componentFn);
        }
      }
    },

    ExportNamedDeclaration(p: any) {
      // Mark component functions as exported
      const declaration = p.node.declaration;
      if (!t.isVariableDeclaration(declaration)) return;
      for (const decl of declaration.declarations) {
        const init = decl.init;
        if (!init || !t.isCallExpression(init)) continue;
        const callee = init.callee;
        if (!t.isIdentifier(callee) || !names.cc.has(callee.name)) continue;
        const firstArg = init.arguments[0];
        if (!firstArg || !t.isFunction(firstArg)) continue;
        exported.add(firstArg as t.Function);
      }
    },

    ExportDefaultDeclaration(p: any) {
      const decl = p.node.declaration;
      if (t.isIdentifier(decl)) {
        const fn = componentNames.get(decl.name);
        if (fn) {
          exported.add(fn);
          exportNameByFn.set(fn, "default");
        }
      } else if (t.isCallExpression(decl)) {
        const callee = decl.callee;
        if (t.isIdentifier(callee) && names.cc.has(callee.name)) {
          const firstArg = decl.arguments[0];
          if (firstArg && t.isFunction(firstArg)) {
            exported.add(firstArg as t.Function);
            exportNameByFn.set(firstArg as t.Function, "default");
          }
        }
      }
    },

    Function(p: any) {
      // Compute local scope bindings for this function
      const scope: ReactiveScope = { bindings: new Map() };
      trackLocalScopeBindings(
        p,
        names,
        scope,
        options.derivedLocals === true && componentFunctions.has(p.node),
      );
      const enclosingFn = p.findParent((pp: any) => pp.isFunction());
      bindStoreItemParam(p, scope, enclosingFn ? localScopes.get(enclosingFn.node) : undefined);
      localScopes.set(p.node, scope);
    },

    JSXElement(p: any) {
      // Build component call graph entry — store raw callee name and resolve
      // after the traverse (component names may not be collected yet during
      // a single fused pass, since `const Child = cc(...)` may appear after
      // `<Child />` in the AST).
      const name = p.node.openingElement.name;
      if (!t.isJSXIdentifier(name)) return;
      const callerPath = p.findParent((pp: any) => pp.isFunction());
      const callerFn = callerPath ? callerPath.node : null;
      if (!callerFn) return;

      const props: { name: string; value: t.Expression }[] = [];
      const spreads: t.Expression[] = [];
      for (const attr of p.node.openingElement.attributes) {
        if (t.isJSXSpreadAttribute(attr)) {
          if (attr.argument) {
            spreads.push(attr.argument as t.Expression);
          }
          continue;
        }
        if (t.isJSXAttribute(attr)) {
          const attrName = (attr.name as t.JSXIdentifier).name;
          if (!attrName) continue;
          if (t.isJSXExpressionContainer(attr.value)) {
            const expr = attr.value.expression;
            if (!expr || t.isJSXEmptyExpression(expr)) continue;
            props.push({ name: attrName, value: expr as t.Expression });
          }
        }
      }

      const childExprs: t.Expression[] = [];
      for (const child of p.node.children) {
        if (t.isJSXExpressionContainer(child)) {
          const expr = child.expression;
          if (!expr || t.isJSXEmptyExpression(expr)) continue;
          childExprs.push(expr as t.Expression);
        }
      }
      if (childExprs.length === 1) {
        props.push({ name: "children", value: childExprs[0]! });
      } else if (childExprs.length > 1) {
        props.push({ name: "children", value: t.arrayExpression(childExprs) });
      }

      // Store with raw name — resolved to callee function after traverse
      const sites = rawCallGraph.get(callerFn) ?? [];
      sites.push({ calleeName: name.name, props, spreads });
      rawCallGraph.set(callerFn, sites);
    },
  });

  // Resolve raw call graph names to component functions (after all
  // CallExpression visitors have populated componentNames).
  for (const [callerFn, sites] of rawCallGraph) {
    const resolved: CallSite[] = [];
    for (const site of sites) {
      const callee = componentNames.get(site.calleeName);
      if (callee) {
        resolved.push({ callee, props: site.props, spreads: site.spreads });
      }
    }
    if (resolved.length > 0) {
      callGraph.set(callerFn, resolved);
    }
  }

  // Build exportNameByFn for named exports (after componentNames is populated)
  for (const [localName, fn] of componentNames) {
    if (exported.has(fn)) {
      if (!exportNameByFn.has(fn)) {
        exportNameByFn.set(fn, localName);
      }
    }
  }

  const hasAnyImport = Object.values(names).some((s) => s.size > 0);
  if (!hasAnyImport) return;

  /** Props of an exported component that may be reactive: the analysis metadata's list, or all of them (callers in other files are unknown). */
  const exportedProps = (fn: t.Function): Set<string> => {
    const exportName = exportNameByFn.get(fn);
    const listed =
      metadata && absoluteFilename && exportName
        ? metadata.get(absoluteFilename)?.get(exportName)
        : undefined;
    return listed ?? getAllPropNames(fn.params[0]);
  };
  const entries = new Map<t.Function, Set<string>>();
  for (const fn of componentFunctions) {
    if (exported.has(fn)) entries.set(fn, exportedProps(fn));
  }

  // ─── Fixed-point: propagate reactive props (not a traverse) ───
  const reactiveProps = propagateReactiveProps(
    localScopes,
    callGraph,
    componentFunctions,
    entries,
  );

  // ─── Pass 2: Transform (single traverse) ─────────────────
  // Track whether any expression needed the `resolve` runtime helper.
  let needsResolve = false;
  let needsBindAttr = false;

  traverse(ast, {
    Function(path: any) {
      // Build a reactive scope for this function
      const scope = localScopes.get(path.node);
      if (!scope) return;
      const isComponent = componentFunctions.has(path.node);
      if (isComponent) {
        const isExported = exported.has(path.node);
        if (isExported) {
          trackPropBindings(scope, path.node.params[0], exportedProps(path.node));
        } else {
          trackPropBindings(scope, path.node.params[0], reactiveProps.get(path.node) ?? getAllPropNames(path.node.params[0]));
        }
        promoteLocalHelpers(scope);
      }

      // Wrap reactive JSX expressions inside this function
      path.traverse({
        JSXExpressionContainer(exprPath: any) {
          const expr = exprPath.node.expression as t.Expression;
          const compInfo = getComponentExpressionInfo(exprPath);
          if (compInfo.attributeName?.startsWith("on")) {
            // An intrinsic element's handler that depends on reactive state
            // (`onclick={mode.value === "a" ? save : cancel}`): handlers are
            // bound once, so pick the handler when the event fires.
            if (!compInfo.isComponent && shouldWrap(expr, scope)) {
              exprPath.replaceWith(t.jsxExpressionContainer(eventDispatcher(expr)));
            }
            return;
          }
          if (compInfo.isComponent && compInfo.attributeName !== null) {
            const knownProp =
              !!compInfo.componentName &&
              isReactiveComponentProp(
                compInfo.componentName,
                compInfo.attributeName,
                componentNames,
                reactiveProps,
                importedReactiveProps,
              );
            // Known reactive props (Show.when, inferred call-graph props) wrap
            // below. Unknown imported components still wrap *derived reads*
            // (`title={n.value}`) so styled wrappers like <Label> stay live.
            // Do not wrap a bare signal/store identifier — the child owns it.
            if (
              !knownProp &&
              (!shouldWrap(expr, scope) ||
                isReactiveContainerPassThrough(expr, scope))
            ) {
              return;
            }
          }
          if (shouldWrap(expr, scope)) {
            // Before wrapping, replace prop-rooted member expressions (e.g.
            // `user.name`) with `resolve(user).name` so that getter-valued
            // props are unwrapped before member access at runtime.
            const childrenGetter = isChildrenPropRead(expr, scope);
            if (transformPropMemberAccess(expr, scope)) {
              needsResolve = true;
            }
            const markRead = !options.explicitBindings && isActionAttribute(exprPath);
            if (markRead) needsBindAttr = true;
            exprPath.replaceWith(
              t.jsxExpressionContainer(
                createBindingDescriptor(
                  expr,
                  exprPath,
                  markRead ? { explicitBindings: true } : options,
                  scope,
                  childrenGetter,
                ),
              ),
            );
          }
        },
      });
    },
  });

  if (needsBindAttr) {
    (ast as t.File).program.body.unshift(
      t.importDeclaration(
        [t.importSpecifier(t.identifier("_$bindAttr"), t.identifier("_$bindAttr"))],
        t.stringLiteral("sinwan/renderer/web"),
      ),
    );
  }

  // If any prop-rooted member expression was transformed, add the runtime
  // `resolve` import so `_$resolve` is in scope at runtime. `hasUnwrapImport`
  // was tracked during Pass 1's ImportDeclaration visit — no extra traverse.
  if (needsResolve && !hasUnwrapImport) {
    (ast as t.File).program.body.unshift(
      t.importDeclaration(
        [
          t.importSpecifier(
            t.identifier(RESOLVE_HELPER),
            t.identifier("unwrap"),
          ),
        ],
        t.stringLiteral("sinwan/reactivity"),
      ),
    );
  }
}
