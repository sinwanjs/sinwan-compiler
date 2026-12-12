/**
 * SinwanJS Compiler — Project-wide reactive prop analyzer.
 *
 * Scans a project for JSX/TSX files, builds a global component call graph,
 * and computes which exported component props are actually reactive across
 * modules. The result is written to a JSON metadata file consumed by the
 * per-file transform.
 */

import { parse } from "./ast/parse";
import * as t from "./ast/types";
import { traverse } from "./ast/traverse";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";


import {
  collectComponentFunctions,
  collectComponentCallGraph,
  computeLocalScopes,
  getAllPropNames,
  propagateReactiveProps,
  containsReactiveValue,
  trackReactiveImports,
  withStampMemo,
  type ReactiveScope,
  type CallSite,
} from "./reactive-wrap";
import { autoWrapComponents } from "./auto-cc";
import { loadTsConfigPaths, type TsConfigPaths } from "./tsconfig";

export type ImportInfo = {
  source: string;
  importedName: string;
};

export type ImportedCallSite = {
  caller: t.Function;
  source: string;
  name: string;
  props: { name: string; value: t.Expression }[];
  /** Spread expressions forwarded to the child. */
  spreads: t.Expression[];
};

/**
 * A name this module re-exports from another one: `export { a as b } from "./x"`
 * is `{ exported: "b", source: "./x", imported: "a" }`; `export * from "./x"`
 * is `{ exported: "*", source: "./x", imported: "*" }`.
 */
export type ReExport = {
  exported: string;
  source: string;
  imported: string;
};

export type ModuleAnalysis = {
  filePath: string;
  imports: Map<string, ImportInfo>;
  exports: Map<string, t.Function>;
  defaultExport: t.Function | null;
  /** Re-exports, followed when an importer's call site resolves to this (barrel) module. */
  reExports: ReExport[];
  componentFunctions: Set<t.Function>;
  localScopes: Map<t.Function, ReactiveScope>;
  localCallGraph: Map<t.Function, CallSite[]>;
  importedCallSites: ImportedCallSite[];
  /** Hash of the source the analysis was made from: an update with the same source is skipped. */
  hash: string;
};

export type ProjectAnalysis = {
  modules: Map<string, ModuleAnalysis>;
  reactiveProps: Map<string, Map<string, Set<string>>>;
};

export type WorkspacesConfig =
  | string
  | string[]
  | { file?: string; include?: string[] };

export type AnalyzeOptions = {
  /** Project root directory to scan. */
  root: string;
  /** Output file path for the metadata JSON. */
  outFile: string;
  /** File extensions to scan. */
  extensions?: string[];
  /** Custom import resolver: returns absolute file path or null. */
  resolve?: (source: string, fromFile: string) => string | null;
  /** Path to tsconfig.json used to resolve path aliases. */
  tsConfigPath?: string;
  /** Path to bunfig.toml used to resolve Bun aliases. */
  bunfigPath?: string;
  /** Workspace package discovery: path to a workspace file, list of package paths/globs, or both. */
  workspaces?: WorkspacesConfig;
};

// ─── Cache persistence serialization ───────────────────────────

type FunctionRef = { start: number; end: number };

type SerializedScope = {
  bindings: Record<string, import("./reactive-wrap").Binding>;
};

type SerializedCallSite = {
  callee: FunctionRef;
  props: { name: string; value: t.Expression }[];
  spreads: t.Expression[];
};

type SerializedImportedCallSite = {
  caller: FunctionRef;
  source: string;
  name: string;
  props: { name: string; value: t.Expression }[];
  spreads: t.Expression[];
};

/**
 * A module's analysis as plain data (what the cache file stores, and what a worker sends back): the functions are
 * source ranges, found again when the module is parsed on the thread that uses it.
 */
export type ModuleSnapshot = SerializedModule;

type SerializedModule = {
  imports: Record<string, ImportInfo>;
  exports: Record<string, FunctionRef>;
  defaultExport: FunctionRef | null;
  reExports: ReExport[];
  componentFunctions: FunctionRef[];
  localScopes: Record<string, SerializedScope>;
  localCallGraph: Record<string, SerializedCallSite[]>;
  importedCallSites: SerializedImportedCallSite[];
  hash: string;
};

/** Bumped when `SerializedModule` changes: older caches are ignored, not misread. */
const CACHE_VERSION = 3;

/** How long the cache waits after the last update before writing its file: a cold start updates every file once. */
const SAVE_DELAY_MS = 500;

/** Hash of a module's source, to tell an unchanged file from an edited one. */
function contentHash(code: string): string {
  return createHash("sha1").update(code).digest("base64");
}

/** {@link contentHash} of the file on disk, or `null` when it cannot be read. */
function sourceHash(filePath: string): string | null {
  try {
    return contentHash(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

/** What the cache follows between modules: the sources of a module's imported call sites and re-exports. */
type ModuleLinks = { importedCallSites: { source: string }[]; reExports: { source: string }[] };

type SerializedCache = {
  version: typeof CACHE_VERSION;
  modules: Record<string, SerializedModule>;
  reactiveProps: Record<string, Record<string, string[]>>;
  /** Files whose reactive props were computed when the cache was written. */
  fresh: string[];
};

function functionRef(fn: t.Function): FunctionRef {
  return { start: fn.start ?? -1, end: fn.end ?? -1 };
}

function refKey(ref: FunctionRef): string {
  return `${ref.start}:${ref.end}`;
}

/** Every function of `ast` by its source range ({@link refKey}), built in one traversal. */
function indexFunctions(ast: t.Node): Map<string, t.Function> {
  const index = new Map<string, t.Function>();
  traverse(ast, {
    Function(path: any) {
      const node = path.node as t.Function;
      const key = refKey(functionRef(node));
      if (!index.has(key)) index.set(key, node);
    },
  });
  return index;
}

function serializeReactiveProps(
  reactiveProps: Map<string, Map<string, Set<string>>>,
): Record<string, Record<string, string[]>> {
  const result: Record<string, Record<string, string[]>> = {};
  for (const [filePath, fileMap] of reactiveProps) {
    const entry: Record<string, string[]> = {};
    for (const [exportName, props] of fileMap) {
      entry[exportName] = Array.from(props);
    }
    result[filePath] = entry;
  }
  return result;
}

function serializeModule(mod: ModuleAnalysis): SerializedModule {
  const localScopes: Record<string, SerializedScope> = {};
  for (const [fn, scope] of mod.localScopes) {
    localScopes[refKey(functionRef(fn))] = {
      bindings: Object.fromEntries(scope.bindings),
    };
  }

  const localCallGraph: Record<string, SerializedCallSite[]> = {};
  for (const [callerFn, sites] of mod.localCallGraph) {
    localCallGraph[refKey(functionRef(callerFn))] = sites.map((s) => ({
      callee: functionRef(s.callee),
      props: s.props,
      spreads: s.spreads,
    }));
  }

  return {
    imports: Object.fromEntries(mod.imports),
    exports: Object.fromEntries(
      Array.from(mod.exports.entries()).map(([name, fn]) => [
        name,
        functionRef(fn),
      ]),
    ),
    defaultExport: mod.defaultExport ? functionRef(mod.defaultExport) : null,
    reExports: mod.reExports,
    componentFunctions: Array.from(mod.componentFunctions).map(functionRef),
    localScopes,
    localCallGraph,
    importedCallSites: mod.importedCallSites.map((s) => ({
      caller: functionRef(s.caller),
      source: s.source,
      name: s.name,
      props: s.props,
      spreads: s.spreads,
    })),
    hash: mod.hash,
  };
}

/**
 * Reads and analyzes `filePath` and returns its {@link ModuleSnapshot}, or `null` when it cannot be read or parsed.
 * Used by `TransformPool` workers to analyze a project's files in parallel (`AnalyzerCache.scanWith`).
 */
export function snapshotModule(
  filePath: string,
  resolveImport?: (source: string, fromFile: string) => string | null,
): ModuleSnapshot | null {
  try {
    return serializeModule(analyzeModule(fs.readFileSync(filePath, "utf-8"), filePath, resolveImport));
  } catch {
    return null;
  }
}

function restoreModule(
  filePath: string,
  serialized: SerializedModule,
): ModuleAnalysis | null {
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  const hash = contentHash(code);
  if (serialized.hash !== hash) return null;

  const ast = parse(code, {
    sourceType: "module",
    plugins: ["jsx", "typescript"],
  });
  const functions = indexFunctions(ast);
  const findFunctionByRef = (ref: FunctionRef): t.Function | null => functions.get(refKey(ref)) ?? null;

  const imports = new Map<string, ImportInfo>(
    Object.entries(serialized.imports),
  );
  const exports = new Map<string, t.Function>();
  for (const [name, ref] of Object.entries(serialized.exports)) {
    const fn = findFunctionByRef(ref);
    if (!fn) return null;
    exports.set(name, fn);
  }
  const defaultExport = serialized.defaultExport
    ? findFunctionByRef(serialized.defaultExport)
    : null;
  if (serialized.defaultExport && !defaultExport) return null;

  const componentFunctions = new Set<t.Function>();
  for (const ref of serialized.componentFunctions) {
    const fn = findFunctionByRef(ref);
    if (!fn) return null;
    componentFunctions.add(fn);
  }

  const localScopes = new Map<t.Function, ReactiveScope>();
  for (const [key, scope] of Object.entries(serialized.localScopes)) {
    const ref = parseRefKey(key);
    if (!ref) return null;
    const fn = findFunctionByRef(ref);
    if (!fn) return null;
    localScopes.set(fn, {
      bindings: new Map(Object.entries(scope.bindings)),
    });
  }

  const localCallGraph = new Map<t.Function, CallSite[]>();
  for (const [key, sites] of Object.entries(serialized.localCallGraph)) {
    const ref = parseRefKey(key);
    if (!ref) return null;
    const callerFn = findFunctionByRef(ref);
    if (!callerFn) return null;
    const restored: CallSite[] = [];
    for (const s of sites) {
      const callee = findFunctionByRef(s.callee);
      if (!callee) return null;
      restored.push({
        callee,
        props: s.props,
        spreads: s.spreads,
      });
    }
    localCallGraph.set(callerFn, restored);
  }

  const importedCallSites: ImportedCallSite[] = [];
  for (const s of serialized.importedCallSites) {
    const caller = findFunctionByRef(s.caller);
    if (!caller) return null;
    importedCallSites.push({
      caller,
      source: s.source,
      name: s.name,
      props: s.props,
      spreads: s.spreads,
    });
  }

  return {
    filePath,
    imports,
    exports,
    defaultExport,
    reExports: serialized.reExports,
    componentFunctions,
    localScopes,
    localCallGraph,
    importedCallSites,
    hash,
  };
}

function parseRefKey(key: string): FunctionRef | null {
  const parts = key.split(":");
  if (parts.length !== 2) return null;
  const startStr = parts[0];
  const endStr = parts[1];
  if (!startStr || !endStr) return null;
  const start = Number(startStr);
  const end = Number(endStr);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return { start, end };
}

function collectImports(ast: t.Node): Map<string, ImportInfo> {
  const imports = new Map<string, ImportInfo>();
  traverse(ast, {
    ImportDeclaration(path: any) {
      const source = t.moduleSourceValue(path.node.source);
      if (!source) return;
      for (const spec of path.node.specifiers) {
        if (t.isImportSpecifier(spec)) {
          const localName = spec.local.name;
          const importedName = t.importedBindingName(spec.imported);
          if (!importedName) continue;
          imports.set(localName, { source, importedName });
        } else if (t.isImportDefaultSpecifier(spec)) {
          imports.set(spec.local.name, { source, importedName: "default" });
        }
      }
    },
  });
  return imports;
}

function collectImportedCallSites(
  ast: t.Node,
  componentNames: Map<string, t.Function>,
  imports: Map<string, ImportInfo>,
): ImportedCallSite[] {
  const sites: ImportedCallSite[] = [];
  traverse(ast, {
    JSXElement(path: any) {
      const name = path.node.openingElement.name;
      if (!t.isJSXIdentifier(name)) return;
      const tagName = name.name;
      if (!/^[A-Z]/.test(tagName)) return;
      if (componentNames.has(tagName)) return;

      const importInfo = imports.get(tagName);
      if (!importInfo) return;

      const callerPath = path.findParent((p: any) => p.isFunction());
      if (!callerPath) return;
      const callerFn = callerPath.node as t.Function;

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

      sites.push({
        caller: callerFn,
        source: importInfo.source,
        name: importInfo.importedName,
        props,
        spreads,
      });
    },
  });
  return sites;
}

export function analyzeModule(
  code: string,
  filePath: string,
  resolveImport?: (source: string, fromFile: string) => string | null,
): ModuleAnalysis {
  const ast = parse(code, {
    sourceType: "module",
    plugins: ["jsx", "typescript"],
  });

  // Mirror the transform: auto-wrap exported component-like functions with
  // `cc(...)` before analysis so the analyzer sees the same component set the
  // runtime will see. Must run before `trackReactiveImports` so the injected
  // `cc` import is picked up as a component factory.
  autoWrapComponents(ast, filePath);

  // Reactive imports (`i18n.t("x")`) make the props they feed reactive too.
  const names = trackReactiveImports(ast, { filename: filePath, resolveImport });
  const {
    functions,
    names: componentNames,
    exported,
  } = collectComponentFunctions(ast, names.cc);
  const localScopes = computeLocalScopes(ast, names);
  const localCallGraph = collectComponentCallGraph(ast, componentNames);
  const imports = collectImports(ast);
  const importedCallSites = collectImportedCallSites(
    ast,
    componentNames,
    imports,
  );

  const exports = new Map<string, t.Function>();
  let defaultExport: t.Function | null = null;

  for (const [localName, fn] of componentNames) {
    if (exported.has(fn)) {
      exports.set(localName, fn);
    }
  }

  const reExports: ReExport[] = [];
  traverse(ast, {
    ExportNamedDeclaration(path: any) {
      const source = moduleSourceOf(path.node);
      for (const spec of path.node.specifiers ?? []) {
        if (!t.isExportSpecifier(spec)) continue;
        const exportedName = t.importedBindingName(spec.exported);
        const localName = t.importedBindingName(spec.local);
        if (!exportedName || !localName) continue;
        if (source) {
          reExports.push({ exported: exportedName, source, imported: localName });
          continue;
        }
        // `export { Card }` / `export { Card as default }` of a local component.
        const fn = componentNames.get(localName);
        if (!fn) continue;
        if (exportedName === "default") defaultExport = fn;
        else exports.set(exportedName, fn);
      }
    },
    ExportAllDeclaration(path: any) {
      // `export * as ns from` exports a namespace object, not components by name.
      if (path.node.exported) return;
      const source = moduleSourceOf(path.node);
      if (source) reExports.push({ exported: "*", source, imported: "*" });
    },
    ExportDefaultDeclaration(path: any) {
      // An ExportDefaultDeclaration always has a declaration node.
      const decl = t.unwrapParens(path.node.declaration);
      if (t.isIdentifier(decl)) {
        const fn = componentNames.get(decl.name);
        if (fn) defaultExport = fn;
      } else if (t.isCallExpression(decl)) {
        const callee = decl.callee;
        if (t.isIdentifier(callee) && names.cc.has(callee.name)) {
          const firstArg = decl.arguments[0];
          const fnArg =
            firstArg && t.isNode(firstArg) ? t.unwrapParens(firstArg) : firstArg;
          if (fnArg && t.isFunction(fnArg)) {
            defaultExport = fnArg;
          }
        }
      }
    },
  });

  return {
    filePath,
    imports,
    exports,
    defaultExport,
    reExports,
    componentFunctions: functions,
    localScopes,
    localCallGraph,
    importedCallSites,
    hash: contentHash(code),
  };
}

function moduleSourceOf(node: { source?: t.Node | null }): string | null {
  return node.source ? t.moduleSourceValue(node.source) : null;
}

/**
 * The component function an import of `name` from `filePath` refers to,
 * following re-exports through barrel modules (`export { X } from`,
 * `export * from`). `null` when it is not a component or cannot be resolved.
 */
function resolveExportedComponent(
  filePath: string,
  name: string,
  getModule: (filePath: string) => ModuleAnalysis | undefined,
  resolve: (source: string, fromFile: string) => string | null,
  visited: Set<string> = new Set(),
): t.Function | null {
  const key = `${filePath}#${name}`;
  if (visited.has(key)) return null;
  visited.add(key);
  const mod = getModule(filePath);
  if (!mod) return null;
  const own = name === "default" ? mod.defaultExport : mod.exports.get(name);
  if (own) return own;
  for (const reExport of mod.reExports) {
    const named = reExport.exported === name;
    // `export *` never re-exports `default`.
    const star = reExport.exported === "*" && name !== "default";
    if (!named && !star) continue;
    const target = resolve(reExport.source, filePath);
    if (!target) continue;
    const found = resolveExportedComponent(
      target,
      named ? reExport.imported : name,
      getModule,
      resolve,
      visited,
    );
    if (found) return found;
  }
  return null;
}

function matchTsConfigPath(
  source: string,
  paths: TsConfigPaths,
): string | null {
  for (const [pattern, mappings] of paths) {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (source.startsWith(prefix)) {
        const rest = source.slice(prefix.length);
        for (const mapping of mappings) {
          if (mapping.endsWith("/*")) {
            return mapping.slice(0, -1) + rest;
          }
        }
      }
    } else if (pattern === source) {
      return mappings[0] ?? null;
    }
  }
  return null;
}

function resolveRelativeImport(
  source: string,
  fromFile: string,
  extensions: string[],
): string | null {
  if (!source.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), source);
  const candidates = [
    ...extensions.map((ext) => base + ext),
    ...extensions.map((ext) => path.join(base, "index" + ext)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function parseTomlString(value: string): string | null {
  value = value.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseAliasObject(content: string, aliases: Map<string, string>): void {
  // Split by comma, but ignore commas inside quoted strings.
  const pairs: string[] = [];
  let current = "";
  let inQuotes: string | null = null;
  for (const char of content) {
    if (char === '"' || char === "'") {
      if (inQuotes === char) {
        inQuotes = null;
      } else if (!inQuotes) {
        inQuotes = char;
      }
    }
    if (char === "," && !inQuotes) {
      pairs.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) pairs.push(current);

  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const key = parseTomlString(pair.slice(0, eq));
    const value = parseTomlString(pair.slice(eq + 1));
    if (key && value) aliases.set(key, value);
  }
}

function loadBunfigAliases(bunfigPath: string): Map<string, string> | null {
  try {
    const content = fs.readFileSync(bunfigPath, "utf-8");
    const aliases = new Map<string, string>();
    const lines = content.split("\n");
    let section: string | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        section = line.slice(1, -1);
        continue;
      }
      if (section === "install" && line.startsWith("alias")) {
        const start = line.indexOf("{");
        const end = line.lastIndexOf("}");
        if (start >= 0 && end > start) {
          parseAliasObject(line.slice(start + 1, end), aliases);
        }
        continue;
      }
      if (section === "install.alias") {
        const eq = line.indexOf("=");
        if (eq >= 0) {
          const key = parseTomlString(line.slice(0, eq));
          const value = parseTomlString(line.slice(eq + 1));
          if (key && value) aliases.set(key, value);
        }
      }
    }
    return aliases.size > 0 ? aliases : null;
  } catch {
    return null;
  }
}

function matchBunfigAlias(
  source: string,
  aliases: Map<string, string>,
  root: string,
): string | null {
  for (const [alias, target] of aliases) {
    if (source === alias) {
      return path.resolve(root, target);
    }
    if (source.startsWith(alias + "/")) {
      return path.resolve(root, target, source.slice(alias.length + 1));
    }
  }
  return null;
}

function resolveWithExtensions(
  mapped: string,
  extensions: string[],
): string | null {
  const candidates = [
    ...extensions.map((ext) => mapped + ext),
    ...extensions.map((ext) => path.join(mapped, "index" + ext)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

interface WorkspacePackageJson {
  name?: string;
  source?: string;
}

/** A workspace package's `package.json`, or `null` when missing or invalid. */
function readPackageJson(pkgDir: string): WorkspacePackageJson | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf-8")) as WorkspacePackageJson;
  } catch {
    return null;
  }
}

function resolveWorkspacePackage(
  source: string,
  packages: string[],
  extensions: string[],
): string | null {
  if (packages.length === 0) return null;
  if (source.startsWith(".") || source.startsWith("/")) return null;

  let matched: { dir: string; name: string; json: WorkspacePackageJson } | null = null;
  for (const pkg of packages) {
    const json = readPackageJson(pkg);
    const pkgName = json?.name;
    if (!json || !pkgName) continue;
    if (source === pkgName || source.startsWith(pkgName + "/")) {
      if (!matched || pkgName.length > matched.name.length) {
        matched = { dir: pkg, name: pkgName, json };
      }
    }
  }
  if (!matched) return null;

  const subpath = source.slice(matched.name.length + 1);
  // `source` points at the package's entry file; without it, sources live in `src/`.
  const sourceDir = matched.json.source
    ? path.dirname(path.resolve(matched.dir, matched.json.source))
    : path.join(matched.dir, "src");
  const targetBase = subpath
    ? path.join(sourceDir, subpath)
    : path.join(sourceDir, "index");
  return resolveWithExtensions(targetBase, extensions);
}

function loadPackageJsonWorkspaces(filePath: string): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      workspaces?: string[];
    };
    return pkg.workspaces ?? [];
  } catch {
    return [];
  }
}

function loadPnpmWorkspaces(filePath: string): string[] {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split("\n");
    const patterns: string[] = [];
    let inPackages = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("packages:")) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        if (!line.startsWith("-") && !line.startsWith("  ")) {
          inPackages = false;
          continue;
        }
        const match = line.match(/^-\s*["']?([^"']+)["']?$/);
        if (match) patterns.push(match[1]!);
      }
    }
    return patterns;
  } catch {
    return [];
  }
}

function expandGlob(pattern: string, cwd: string): string[] {
  const fullPattern = path.resolve(cwd, pattern);
  const parts = fullPattern.split(path.sep);
  const wildcardIndex = parts.findIndex((p) => p.includes("*"));
  if (wildcardIndex === -1) {
    return fs.existsSync(fullPattern) ? [fullPattern] : [];
  }

  const prefix = parts.slice(0, wildcardIndex).join(path.sep);
  const suffixParts = parts.slice(wildcardIndex + 1);
  const suffix = suffixParts.join(path.sep);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(prefix, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(prefix, entry.name, suffix);
    results.push(...expandGlob(candidate, cwd));
  }
  return results;
}

export function loadWorkspacePackages(
  workspaces: WorkspacesConfig,
  root: string,
): string[] {
  const patternEntries: { pattern: string; base: string }[] = [];

  if (typeof workspaces === "string") {
    const resolved = path.resolve(root, workspaces);
    if (fs.existsSync(resolved)) {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        patternEntries.push({ pattern: workspaces, base: root });
      } else if (resolved.endsWith("package.json")) {
        const base = path.dirname(resolved);
        for (const p of loadPackageJsonWorkspaces(resolved)) {
          patternEntries.push({ pattern: p, base });
        }
      } else if (resolved.endsWith("pnpm-workspace.yaml")) {
        const base = path.dirname(resolved);
        for (const p of loadPnpmWorkspaces(resolved)) {
          patternEntries.push({ pattern: p, base });
        }
      } else {
        patternEntries.push({ pattern: workspaces, base: root });
      }
    } else {
      patternEntries.push({ pattern: workspaces, base: root });
    }
  } else if (Array.isArray(workspaces)) {
    for (const p of workspaces) {
      patternEntries.push({ pattern: p, base: root });
    }
  } else if (workspaces && typeof workspaces === "object") {
    if (workspaces.file) {
      const resolved = path.resolve(root, workspaces.file);
      if (resolved.endsWith("package.json")) {
        const base = path.dirname(resolved);
        for (const p of loadPackageJsonWorkspaces(resolved)) {
          patternEntries.push({ pattern: p, base });
        }
      } else if (resolved.endsWith("pnpm-workspace.yaml")) {
        const base = path.dirname(resolved);
        for (const p of loadPnpmWorkspaces(resolved)) {
          patternEntries.push({ pattern: p, base });
        }
      }
    }
    if (workspaces.include) {
      for (const p of workspaces.include) {
        patternEntries.push({ pattern: p, base: root });
      }
    }
  }

  const packages = new Set<string>();
  for (const { pattern, base } of patternEntries) {
    for (const dir of expandGlob(pattern, base)) {
      const pkgJson = path.join(dir, "package.json");
      if (fs.existsSync(pkgJson)) {
        packages.add(dir);
      }
    }
  }
  return Array.from(packages);
}

function createResolver(
  root: string,
  extensions: string[],
  tsConfigPath?: string,
  bunfigPath?: string,
  workspaces?: WorkspacesConfig,
): (source: string, fromFile: string) => string | null {
  const paths = tsConfigPath ? loadTsConfigPaths(tsConfigPath) : null;
  const aliases = bunfigPath ? loadBunfigAliases(bunfigPath) : null;
  const packages = workspaces ? loadWorkspacePackages(workspaces, root) : [];
  return (source: string, fromFile: string) => {
    if (paths) {
      const mapped = matchTsConfigPath(source, paths);
      if (mapped) {
        const resolved = resolveWithExtensions(mapped, extensions);
        if (resolved) return resolved;
      }
    }
    if (aliases) {
      const mapped = matchBunfigAlias(source, aliases, root);
      if (mapped) {
        const resolved = resolveWithExtensions(mapped, extensions);
        if (resolved) return resolved;
      }
    }
    const pkgResolved = resolveWorkspacePackage(source, packages, extensions);
    if (pkgResolved) return pkgResolved;
    return resolveRelativeImport(source, fromFile, extensions);
  };
}

/** Folders the project scan never enters: dependencies, build output, coverage reports and dot-folders (`.git`, `.sinwan`, `.next`, …). */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage"]);

/** Whether the scan skips a folder of this name: its files are no app source, so no caller of a component lives there. */
function isSkippedDir(name: string): boolean {
  return SKIPPED_DIRS.has(name) || name.startsWith(".");
}

function findFiles(root: string, extensions: string[]): string[] {
  const files: string[] = [];
  function walk(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (isSkippedDir(entry.name)) continue;
        walk(fullPath);
      } else if (
        entry.isFile() &&
        extensions.some((ext) => entry.name.endsWith(ext))
      ) {
        files.push(fullPath);
      }
    }
  }
  walk(root);
  return files;
}

/**
 * A resolver that tries in-memory modules first (`has(path)`), for relative
 * imports, then `fallback`: modules that exist only in memory (dev/HMR
 * updates, `analyzeProject({ files })`) can import each other.
 */
function withInMemoryModules(
  fallback: (source: string, fromFile: string) => string | null,
  has: (filePath: string) => boolean,
  extensions: string[],
): (source: string, fromFile: string) => string | null {
  return (source, fromFile) => {
    if (source.startsWith(".")) {
      const base = path.resolve(path.dirname(fromFile), source);
      if (has(base)) return base;
      for (const ext of extensions) {
        if (has(base + ext)) return base + ext;
        const indexCandidate = path.join(base, "index" + ext);
        if (has(indexCandidate)) return indexCandidate;
      }
    }
    return fallback(source, fromFile);
  };
}

export function analyzeProject(options: {
  root: string;
  extensions?: string[];
  resolve?: (source: string, fromFile: string) => string | null;
  files?: Record<string, string>;
  tsConfigPath?: string;
  bunfigPath?: string;
  workspaces?: WorkspacesConfig;
}): ProjectAnalysis {
  const extensions = options.extensions ?? [".tsx", ".ts", ".jsx", ".js"];
  const providedFiles = options.files;
  const diskResolve =
    options.resolve ??
    createResolver(
      options.root,
      extensions,
      options.tsConfigPath,
      options.bunfigPath,
      options.workspaces,
    );
  // In-memory `files` resolve to each other before the disk is consulted.
  const resolve = providedFiles
    ? withInMemoryModules(diskResolve, (file) => Object.hasOwn(providedFiles, file), extensions)
    : diskResolve;

  const modules = new Map<string, ModuleAnalysis>();
  const dirs = [options.root, ...(options.workspaces ? loadWorkspacePackages(options.workspaces, options.root) : [])];
  if (providedFiles) {
    for (const [filePath, code] of Object.entries(providedFiles)) {
      modules.set(filePath, analyzeModule(code, filePath, resolve));
    }
  } else {
    for (const dir of dirs) {
      for (const file of findFiles(dir, extensions)) {
        if (modules.has(file)) continue;
        const code = fs.readFileSync(file, "utf-8");
        modules.set(file, analyzeModule(code, file, resolve));
      }
    }
  }

  // Lazily analyze imported workspace files so only reachable packages are
  // included in the module graph.
  function ensureAnalyzed(filePath: string): ModuleAnalysis | undefined {
    if (modules.has(filePath)) return modules.get(filePath);
    try {
      const code = fs.readFileSync(filePath, "utf-8");
      const mod = analyzeModule(code, filePath, resolve);
      modules.set(filePath, mod);
      return mod;
    } catch {
      return undefined;
    }
  }

  // Combine per-file scopes/call graphs into a single global structure so the
  // existing fixed-point propagation can run across modules.
  const globalLocalScopes = new Map<t.Function, ReactiveScope>();
  const globalCallGraph = new Map<t.Function, CallSite[]>();
  const globalComponentFunctions = new Set<t.Function>();

  for (const mod of modules.values()) {
    for (const [fn, scope] of mod.localScopes) {
      globalLocalScopes.set(fn, scope);
    }
    for (const fn of mod.componentFunctions) {
      globalComponentFunctions.add(fn);
    }
    for (const [callerFn, sites] of mod.localCallGraph) {
      const list = globalCallGraph.get(callerFn) ?? [];
      list.push(...sites);
      globalCallGraph.set(callerFn, list);
    }
  }

  const reactiveProps = buildProjectReactiveProps(
    modules,
    resolve,
    globalLocalScopes,
    globalCallGraph,
    globalComponentFunctions,
    (filePath) => dirs.some((dir) => isScannedPath(dir, filePath)),
    ensureAnalyzed,
  );

  return { modules, reactiveProps };
}

/**
 * Whether `file` is inside `dir` and not under a folder the scan skips
 * (`node_modules`, build output, dot-folders). The analyses scan such files,
 * so they know every call site in them.
 */
function isScannedPath(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return !relative.split(path.sep).slice(0, -1).some(isSkippedDir);
}

/**
 * The reactive props of every exported component in `modules`. A component
 * may lose props (read once) only when every file that could render it was
 * analyzed: components in files `isComplete` rejects (reached outside the
 * scanned root and workspaces) start the propagation with all their props
 * reactive and keep them all.
 */
function buildProjectReactiveProps(
  modules: Map<string, ModuleAnalysis>,
  resolve: (source: string, fromFile: string) => string | null,
  globalLocalScopes: Map<t.Function, ReactiveScope>,
  globalCallGraph: Map<t.Function, CallSite[]>,
  globalComponentFunctions: Set<t.Function>,
  isComplete: (filePath: string) => boolean,
  ensureAnalyzed?: (filePath: string) => ModuleAnalysis | undefined,
): Map<string, Map<string, Set<string>>> {
  // Map imported call sites to target component functions and add them to the
  // global call graph. Lazily analyze workspace files that are not in the
  // initial project scan, and follow re-exports through barrel modules.
  const getModule = (filePath: string): ModuleAnalysis | undefined => {
    const known = modules.get(filePath);
    if (known || !ensureAnalyzed) return known;
    const added = ensureAnalyzed(filePath);
    if (!added) return undefined;
    modules.set(filePath, added);
    for (const [fn, scope] of added.localScopes) {
      globalLocalScopes.set(fn, scope);
    }
    for (const fn of added.componentFunctions) {
      globalComponentFunctions.add(fn);
    }
    for (const [callerFn, sites] of added.localCallGraph) {
      const list = globalCallGraph.get(callerFn) ?? [];
      list.push(...sites);
      globalCallGraph.set(callerFn, list);
    }
    return added;
  };
  const called = new Set<t.Function>();
  // Live iteration: modules analyzed lazily on the way are visited too.
  for (const mod of modules.values()) {
    for (const site of mod.importedCallSites) {
      const resolvedFile = resolve(site.source, mod.filePath);
      if (!resolvedFile) continue;
      const targetFn = resolveExportedComponent(resolvedFile, site.name, getModule, resolve);
      if (!targetFn) continue;
      called.add(targetFn);

      const list = globalCallGraph.get(site.caller) ?? [];
      list.push({
        callee: targetFn,
        props: site.props,
        spreads: site.spreads,
      });
      globalCallGraph.set(site.caller, list);
    }
  }
  for (const sites of globalCallGraph.values()) {
    for (const site of sites) called.add(site.callee);
  }

  const openFunctions = new Set<t.Function>();
  for (const mod of modules.values()) {
    if (isComplete(mod.filePath)) continue;
    for (const fn of mod.componentFunctions) openFunctions.add(fn);
  }
  const entries = new Map<t.Function, Set<string>>();
  for (const fn of openFunctions) entries.set(fn, getAllPropNames(fn.params[0]));

  // Run the existing fixed-point propagation over the global graph.
  const globalReactiveProps = propagateReactiveProps(
    globalLocalScopes,
    globalCallGraph,
    globalComponentFunctions,
    entries,
  );

  // Extract reactive props for exported components only. A component with no
  // call site this graph resolves may be used by modules outside it (other
  // chunks, dynamic tags, tests): an empty set would make the transform treat
  // every prop as static, so fall back to all its props, like the transform
  // does without metadata.
  const exportedProps = (fn: t.Function): Set<string> => {
    if (!called.has(fn) || openFunctions.has(fn)) return getAllPropNames(fn.params[0]);
    const props = globalReactiveProps.get(fn);
    return props ? new Set(props) : new Set();
  };
  const reactiveProps = new Map<string, Map<string, Set<string>>>();
  for (const mod of modules.values()) {
    const fileMap = new Map<string, Set<string>>();
    for (const [exportName, fn] of mod.exports) {
      fileMap.set(exportName, exportedProps(fn));
    }
    if (mod.defaultExport) {
      fileMap.set("default", exportedProps(mod.defaultExport));
    }
    reactiveProps.set(mod.filePath, fileMap);
  }

  return reactiveProps;
}

export class AnalyzerCache {
  root: string;
  extensions: string[];
  tsConfigPath?: string;
  bunfigPath?: string;
  workspaces?: WorkspacesConfig;
  cachePath?: string;
  resolve: (source: string, fromFile: string) => string | null;
  reactiveProps: Map<string, Map<string, Set<string>>> = new Map();
  private analyzed: Map<string, ModuleAnalysis> = new Map();
  /** Modules restored from the cache file and not parsed yet: their source matched, and a recompute parses them when it reaches them. */
  private pending: Map<string, SerializedModule> = new Map();
  // filePath -> set of files that import it (for targeted recompute).
  private importers: Map<string, Set<string>> = new Map();
  /** The root and the workspace packages: scanned once, so every caller in them is known before props are narrowed. */
  private scanDirs: string[];
  private scanned = false;
  /** Files whose reactive props were computed against the current graph: an unchanged update of one of them is a no-op. */
  private fresh: Set<string> = new Set();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    root: string;
    extensions?: string[];
    tsConfigPath?: string;
    bunfigPath?: string;
    workspaces?: WorkspacesConfig;
    resolve?: (source: string, fromFile: string) => string | null;
    cachePath?: string;
  }) {
    this.root = options.root;
    this.extensions = options.extensions ?? [".tsx", ".ts", ".jsx", ".js"];
    this.tsConfigPath = options.tsConfigPath;
    this.bunfigPath = options.bunfigPath;
    this.workspaces = options.workspaces;
    this.cachePath = options.cachePath;
    this.scanDirs = [this.root, ...(this.workspaces ? loadWorkspacePackages(this.workspaces, this.root) : [])];
    const bunfigPath = options.bunfigPath;
    const diskResolver =
      options.resolve ??
      createResolver(
        this.root,
        this.extensions,
        this.tsConfigPath,
        bunfigPath,
        this.workspaces,
      );
    // Resolve against in-memory modules first so dev/HMR updates do not
    // require files to exist on disk yet.
    this.resolve = withInMemoryModules(diskResolver, (file) => this.isKnown(file), this.extensions);

    if (this.cachePath) {
      this.restore();
    }
  }

  /** Every module known so far, by file; reading it parses the modules still waiting from the cache file. */
  get modules(): Map<string, ModuleAnalysis> {
    for (const filePath of Array.from(this.pending.keys())) this.materialize(filePath);
    return this.analyzed;
  }

  /**
   * Analyzes `code` as the new source of `filePath` and recomputes the reactive props of the files it affects. The
   * same source as last time does nothing once its props are computed (a cold start loads every file, and the first
   * recompute already covers the files it reaches). The cache file is written shortly after the last update.
   */
  update(filePath: string, code: string): void {
    withStampMemo(() => this.apply(filePath, code));
  }

  private apply(filePath: string, code: string): void {
    const oldMod = this.analyzed.get(filePath) ?? this.pending.get(filePath);
    if (oldMod?.hash === contentHash(code)) {
      if (this.fresh.has(filePath)) return;
      this.recomputeFor([filePath]);
      this.scheduleSave();
      return;
    }
    const newMod = analyzeModule(code, filePath, this.resolve);
    if (oldMod) this.removeImporters(filePath, oldMod);
    this.pending.delete(filePath);
    this.analyzed.set(filePath, newMod);
    this.addImporters(filePath, newMod);
    this.recomputeFor([filePath]);
    this.scheduleSave();
  }

  remove(filePath: string): void {
    const oldMod = this.analyzed.get(filePath) ?? this.pending.get(filePath);
    const affected = new Set(this.importers.get(filePath) ?? []);
    if (oldMod) {
      for (const site of oldMod.importedCallSites) {
        const resolved = this.resolve(site.source, filePath);
        if (resolved) affected.add(resolved);
      }
    }
    this.analyzed.delete(filePath);
    this.pending.delete(filePath);
    this.importers.delete(filePath);
    if (oldMod) this.removeImporters(filePath, oldMod);
    this.fresh.delete(filePath);
    this.recomputeFor(affected);
    this.scheduleSave();
  }

  /** Writes the cache file now (and cancels a pending write). */
  save(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.cachePath) return;
    const data: SerializedCache = {
      version: CACHE_VERSION,
      modules: Object.fromEntries([
        ...this.pending,
        ...Array.from(this.analyzed, ([filePath, mod]): [string, SerializedModule] => [filePath, serializeModule(mod)]),
      ]),
      reactiveProps: serializeReactiveProps(this.reactiveProps),
      fresh: Array.from(this.fresh),
    };
    const dir = path.dirname(this.cachePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.cachePath, JSON.stringify(data));
  }

  private scheduleSave(): void {
    if (!this.cachePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  private restore(): void {
    if (!this.cachePath || !fs.existsSync(this.cachePath)) return;
    let data: SerializedCache;
    try {
      data = JSON.parse(
        fs.readFileSync(this.cachePath, "utf-8"),
      ) as SerializedCache;
    } catch {
      return;
    }
    if (data.version !== CACHE_VERSION) return;

    let complete = true;
    for (const [filePath, serialized] of Object.entries(data.modules)) {
      if (sourceHash(filePath) === serialized.hash) {
        this.pending.set(filePath, serialized);
      } else {
        complete = false;
      }
    }

    // Rebuild reverse importer index from restored modules.
    this.importers = new Map();
    for (const [filePath, serialized] of this.pending) {
      this.addImporters(filePath, serialized);
    }

    this.reactiveProps = new Map();
    for (const [filePath, fileMap] of Object.entries(data.reactiveProps)) {
      const map = new Map<string, Set<string>>();
      for (const [exportName, props] of Object.entries(fileMap)) {
        map.set(exportName, new Set(props));
      }
      this.reactiveProps.set(filePath, map);
    }
    if (complete) {
      for (const filePath of data.fresh) {
        if (this.pending.has(filePath)) this.fresh.add(filePath);
      }
    }
  }

  private isKnown(filePath: string): boolean {
    return this.analyzed.has(filePath) || this.pending.has(filePath);
  }

  /** The analysis of `filePath` if known, parsing it when it is still waiting from the cache file. */
  private known(filePath: string): ModuleAnalysis | undefined {
    return this.analyzed.get(filePath) ?? this.materialize(filePath);
  }

  /** Parses a module restored from the cache file; one whose source changed since is analyzed from disk instead. */
  private materialize(filePath: string): ModuleAnalysis | undefined {
    const serialized = this.pending.get(filePath);
    if (!serialized) return undefined;
    this.pending.delete(filePath);
    const restored = restoreModule(filePath, serialized);
    if (restored) {
      this.analyzed.set(filePath, restored);
      return restored;
    }
    this.removeImporters(filePath, serialized);
    const mod = this.ensureAnalyzed(filePath);
    if (mod) this.addImporters(filePath, mod);
    return mod;
  }

  /** Files a module depends on for analysis: modules its JSX imports from, and modules it re-exports. */
  private dependencies(filePath: string, mod: ModuleLinks): string[] {
    const sources = [
      ...mod.importedCallSites.map((site) => site.source),
      ...mod.reExports.map((reExport) => reExport.source),
    ];
    const files: string[] = [];
    for (const source of sources) {
      const resolvedFile = this.resolve(source, filePath);
      if (resolvedFile) files.push(resolvedFile);
    }
    return files;
  }

  private addImporters(filePath: string, mod: ModuleLinks): void {
    for (const resolvedFile of this.dependencies(filePath, mod)) {
      let set = this.importers.get(resolvedFile);
      if (!set) {
        set = new Set();
        this.importers.set(resolvedFile, set);
      }
      set.add(filePath);
    }
  }

  private removeImporters(filePath: string, mod: ModuleLinks): void {
    for (const resolvedFile of this.dependencies(filePath, mod)) {
      this.importers.get(resolvedFile)?.delete(filePath);
    }
  }

  private ensureAnalyzed(filePath: string): ModuleAnalysis | undefined {
    const known = this.analyzed.get(filePath);
    if (known) return known;
    try {
      const code = fs.readFileSync(filePath, "utf-8");
      const mod = analyzeModule(code, filePath, this.resolve);
      this.analyzed.set(filePath, mod);
      return mod;
    } catch {
      return undefined;
    }
  }

  private collectAffected(filePaths: Iterable<string>): Set<string> {
    const affected = new Set<string>();
    const queue = Array.from(filePaths);
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (affected.has(current)) continue;

      // Lazily analyze workspace files so they are included in the subgraph.
      let mod = this.known(current);
      if (!mod) {
        mod = this.ensureAnalyzed(current);
        if (mod) this.addImporters(current, mod);
      }
      if (!mod) continue;
      affected.add(current);

      // Add transitive importers.
      for (const importer of this.importers.get(current) ?? []) {
        if (!affected.has(importer)) queue.push(importer);
      }

      // Add imported and re-exported modules so the subgraph has enough
      // context to propagate (a barrel's re-exports lead to the component).
      for (const resolved of this.dependencies(current, mod)) {
        if (!affected.has(resolved)) queue.push(resolved);
      }
    }
    return affected;
  }

  /**
   * Analyzes the source files of the root and workspaces that are not known yet with `analyze` (for example
   * `TransformPool.analyze`, which runs in workers), all at once, before the first recompute: `update` then only parses
   * the modules a recompute reaches. Afterwards the scan `update` would run is done. Call it once, before the first
   * `update`.
   */
  async scanWith(analyze: (filePath: string) => Promise<ModuleSnapshot | null>): Promise<void> {
    if (this.scanned) return;
    const unique = new Set<string>();
    for (const dir of this.scanDirs) {
      for (const file of findFiles(dir, this.extensions)) {
        if (!this.isKnown(file)) unique.add(file);
      }
    }
    const files = Array.from(unique);
    const snapshots = await Promise.all(files.map((file) => analyze(file)));
    files.forEach((file, index) => {
      const snapshot = snapshots[index];
      if (!snapshot || this.isKnown(file)) return;
      this.pending.set(file, snapshot);
      this.addImporters(file, snapshot);
    });
    this.scanned = true;
  }

  /** Analyzes every source file of the root and workspaces once, so their call sites are in the graph before the first recompute. */
  private scan(): void {
    if (this.scanned) return;
    this.scanned = true;
    for (const dir of this.scanDirs) {
      for (const file of findFiles(dir, this.extensions)) {
        if (this.isKnown(file)) continue;
        const mod = this.ensureAnalyzed(file);
        if (mod) this.addImporters(file, mod);
      }
    }
  }

  private recomputeFor(filePaths: Iterable<string>): void {
    this.scan();
    const affected = this.collectAffected(filePaths);

    const subgraphModules = new Map<string, ModuleAnalysis>();
    for (const filePath of affected) {
      const mod = this.analyzed.get(filePath);
      if (mod) subgraphModules.set(filePath, mod);
      this.fresh.add(filePath);
    }

    const globalLocalScopes = new Map<t.Function, ReactiveScope>();
    const globalCallGraph = new Map<t.Function, CallSite[]>();
    const globalComponentFunctions = new Set<t.Function>();
    for (const mod of subgraphModules.values()) {
      for (const [fn, scope] of mod.localScopes) {
        globalLocalScopes.set(fn, scope);
      }
      for (const fn of mod.componentFunctions) {
        globalComponentFunctions.add(fn);
      }
      for (const [callerFn, sites] of mod.localCallGraph) {
        const list = globalCallGraph.get(callerFn) ?? [];
        list.push(...sites);
        globalCallGraph.set(callerFn, list);
      }
    }

    const subgraphReactiveProps = buildProjectReactiveProps(
      subgraphModules,
      this.resolve,
      globalLocalScopes,
      globalCallGraph,
      globalComponentFunctions,
      (filePath) => this.scanDirs.some((dir) => isScannedPath(dir, filePath)),
    );

    for (const filePath of affected) {
      const map = subgraphReactiveProps.get(filePath);
      if (map) {
        this.reactiveProps.set(filePath, map);
      }
    }
  }
}

export function analyze(options: AnalyzeOptions): void {
  const tsConfigPath =
    options.tsConfigPath ?? path.join(options.root, "tsconfig.json");
  const bunfigPath =
    options.bunfigPath ?? path.join(options.root, "bunfig.toml");
  const project = analyzeProject({
    root: options.root,
    extensions: options.extensions,
    resolve: options.resolve,
    tsConfigPath: fs.existsSync(tsConfigPath) ? tsConfigPath : undefined,
    bunfigPath: fs.existsSync(bunfigPath) ? bunfigPath : undefined,
    workspaces: options.workspaces,
  });

  const serialized: Record<string, Record<string, string[]>> = {};
  for (const [filePath, fileMap] of project.reactiveProps) {
    const entry: Record<string, string[]> = {};
    for (const [exportName, props] of fileMap) {
      entry[exportName] = Array.from(props);
    }
    serialized[filePath] = entry;
  }

  const dir = path.dirname(options.outFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(options.outFile, JSON.stringify(serialized, null, 2));
}

export function loadMetadata(
  filePath: string,
): Map<string, Map<string, Set<string>>> {
  if (!fs.existsSync(filePath)) {
    return new Map();
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<
    string,
    Record<string, string[]>
  >;
  const result = new Map<string, Map<string, Set<string>>>();
  for (const [filePath, fileMap] of Object.entries(raw)) {
    const map = new Map<string, Set<string>>();
    for (const [exportName, props] of Object.entries(fileMap)) {
      map.set(exportName, new Set(props));
    }
    result.set(filePath, map);
  }
  return result;
}
