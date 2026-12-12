/**
 * SinwanJS Compiler — persistent transform cache.
 *
 * Keeps each file's compiled output on disk so a restarted dev server skips
 * the compile of every file whose inputs did not change.
 */

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { warnDiagnostic, type SinwanDiagnostic } from "./diagnostics";
import { captureStamps, fileStamp } from "./reactive-wrap";
import { transformJSX, type TransformOptions } from "./transform";

type Metadata = Map<string, Map<string, Set<string>>>;

/** The result of {@link TransformCache.transform}: `transformJSX`'s, and whether it came from the cache. */
export type CachedTransform = { code: string; map?: unknown; cached: boolean };

/** Bumped when {@link TransformEntry} changes: older entries are recompiled, not misread. */
const ENTRY_VERSION = 1;

/** One file's cached compile and everything it depended on. */
type TransformEntry = {
  version: typeof ENTRY_VERSION;
  /** Hash of the compiler version, the options, the file name and the source. */
  input: string;
  code: string;
  map?: unknown;
  /** Modification times of the other files the compile read (scans of imported modules). */
  stamps: [string, number][];
  /** The reactive-props metadata of each file the compile looked up, as {@link propsKey}. */
  props: [string, string | null][];
  /** The diagnostics the compile reported, replayed on a hit. */
  diagnostics: SinwanDiagnostic[];
};

/** A copy of the reactive-props metadata that records which files the compile looked up (the transform reads it with `get`). */
class MetadataReads extends Map<string, Map<string, Set<string>>> {
  readonly files = new Set<string>();

  override get(file: string): Map<string, Set<string>> | undefined {
    this.files.add(file);
    return super.get(file);
  }
}

/** A comparable form of one file's reactive-props metadata, or `null` when it has none. */
function propsKey(props: Map<string, Set<string>> | undefined): string | null {
  if (!props) return null;
  const entries = Array.from(props, ([name, set]): [string, string[]] => [name, Array.from(set).sort()]);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(entries);
}

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** The `version` of the `package.json` at `url`, or `"unknown"` when it cannot be read. Internal (exported for tests). */
export function manifestVersion(url: URL): string {
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(url, "utf-8"));
    const version = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : undefined;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/** The installed compiler's version: output from another version is never reused. */
const COMPILER_VERSION = manifestVersion(new URL("../package.json", import.meta.url));

function isEntry(value: unknown): value is TransformEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "version") === ENTRY_VERSION &&
    typeof Reflect.get(value, "input") === "string" &&
    typeof Reflect.get(value, "code") === "string" &&
    Array.isArray(Reflect.get(value, "stamps")) &&
    Array.isArray(Reflect.get(value, "props")) &&
    Array.isArray(Reflect.get(value, "diagnostics"))
  );
}

/**
 * `transformJSX` with its output kept in `dir`, one file per source file. A cached output is reused only when the
 * compiler version, the options, the source, the reactive-props metadata the compile looked up and the modification
 * time of every other file it read are all unchanged; otherwise the file is compiled and its entry replaced. The
 * diagnostics of a reused compile are reported again. With `analyze` (a metadata file) it compiles every time.
 */
export class TransformCache {
  readonly dir: string;

  constructor(options: { dir: string }) {
    this.dir = options.dir;
  }

  transform(code: string, filename: string, options: TransformOptions = {}): CachedTransform {
    if (options.analyze) return { ...transformJSX(code, filename, options), cached: false };
    const report = options.onDiagnostic ?? warnDiagnostic;
    const input = hash(
      JSON.stringify([
        COMPILER_VERSION,
        filename,
        options.hoist ?? null,
        options.derivedLocals ?? null,
        options.dev ?? null,
        options.explicitBindings ?? null,
        options.images ?? null,
        code,
      ]),
    );
    const entryPath = path.join(this.dir, `${hash(filename)}.json`);
    const entry = this.read(entryPath);
    if (entry && this.isValid(entry, input, options.analyzeMetadata)) {
      for (const diagnostic of entry.diagnostics) report(diagnostic);
      return { code: entry.code, map: entry.map, cached: true };
    }

    const diagnostics: SinwanDiagnostic[] = [];
    const reads = options.analyzeMetadata ? new MetadataReads(options.analyzeMetadata) : undefined;
    const { value, stamps } = captureStamps(() =>
      transformJSX(code, filename, {
        ...options,
        analyzeMetadata: reads,
        onDiagnostic: (diagnostic) => {
          diagnostics.push(diagnostic);
          report(diagnostic);
        },
      }),
    );
    const metadata = options.analyzeMetadata;
    this.write(entryPath, {
      version: ENTRY_VERSION,
      input,
      code: value.code,
      map: value.map,
      stamps: Array.from(stamps),
      props: Array.from(reads?.files ?? [], (file): [string, string | null] => [file, propsKey(metadata?.get(file))]),
      diagnostics,
    });
    return { code: value.code, map: value.map, cached: false };
  }

  private isValid(entry: TransformEntry, input: string, metadata: Metadata | undefined): boolean {
    if (entry.input !== input) return false;
    for (const [file, stamp] of entry.stamps) {
      if (fileStamp(file) !== stamp) return false;
    }
    for (const [file, props] of entry.props) {
      if (propsKey(metadata?.get(file)) !== props) return false;
    }
    return true;
  }

  private read(entryPath: string): TransformEntry | null {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(entryPath, "utf-8"));
      return isEntry(value) ? value : null;
    } catch {
      return null;
    }
  }

  private write(entryPath: string, entry: TransformEntry): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(entryPath, JSON.stringify(entry));
    } catch {
      return;
    }
  }
}
