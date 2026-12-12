/**
 * SinwanJS Compiler — parallel transforms.
 *
 * Runs `transformJSX` (or a `TransformCache`) in Bun workers so a bundler
 * that loads many files at once compiles them on every core.
 */

import { AnalyzerCache, snapshotModule, type ModuleSnapshot, type WorkspacesConfig } from "./analyze";
import { warnDiagnostic, type SinwanDiagnostic } from "./diagnostics";
import type { ImageTransformOptions } from "./image/transform-pass";
import { TransformCache, type CachedTransform } from "./transform-cache";
import { transformJSX, type TransformOptions } from "./transform";

/** How a worker resolves imports to files: the settings of the app's `AnalyzerCache`. */
export type TransformResolverOptions = {
  root: string;
  tsConfigPath?: string;
  bunfigPath?: string;
  workspaces?: WorkspacesConfig;
};

/** The options of a pooled transform that can be sent to a worker (no functions). */
type PortableOptions = {
  hoist?: boolean;
  derivedLocals?: boolean;
  dev?: boolean;
  explicitBindings?: boolean;
  analyze?: string;
  images?: ImageTransformOptions;
};

/** One compile, as sent to a worker. Internal: {@link handlePoolRequest}. */
export type TransformRequest = {
  kind: "transform";
  id: number;
  code: string;
  filename: string;
  options: PortableOptions;
  metadata?: Map<string, Map<string, Set<string>>>;
  resolver?: TransformResolverOptions;
  cacheDir?: string;
};

/** One file to analyze, as sent to a worker. Internal: {@link handlePoolRequest}. */
export type AnalyzeRequest = {
  kind: "analyze";
  id: number;
  filePath: string;
  resolver?: TransformResolverOptions;
};

/** What a pool worker receives. */
export type PoolRequest = TransformRequest | AnalyzeRequest;

/** What a worker posts once it listens: requests are held until then, since a message sent earlier would be lost. */
export type PoolReady = { ready: true };

/** A worker's answer: the output and its diagnostics, a module's snapshot, or the compile error's message. */
export type PoolResponse =
  | { id: number; ok: true; kind: "transform"; code: string; map?: unknown; cached: boolean; diagnostics: SinwanDiagnostic[] }
  | { id: number; ok: true; kind: "analyze"; snapshot: ModuleSnapshot | null }
  | { id: number; ok: false; message: string };

const resolvers = new Map<string, (source: string, fromFile: string) => string | null>();
const caches = new Map<string, TransformCache>();

function resolverFor(options: TransformResolverOptions): (source: string, fromFile: string) => string | null {
  const key = JSON.stringify(options);
  let resolve = resolvers.get(key);
  if (!resolve) {
    resolve = new AnalyzerCache(options).resolve;
    resolvers.set(key, resolve);
  }
  return resolve;
}

function cacheFor(dir: string): TransformCache {
  let cache = caches.get(dir);
  if (!cache) {
    cache = new TransformCache({ dir });
    caches.set(dir, cache);
  }
  return cache;
}

/**
 * Answers one request the way a pool worker does. A compile uses the request's metadata, a resolver built from its
 * resolver settings (kept per settings), and a `TransformCache` when it names a folder; an analysis returns the file's
 * `snapshotModule`. Internal: the worker's body.
 */
export function handlePoolRequest(request: PoolRequest): PoolResponse {
  if (request.kind === "analyze") {
    const resolve = request.resolver ? resolverFor(request.resolver) : undefined;
    return { id: request.id, ok: true, kind: "analyze", snapshot: snapshotModule(request.filePath, resolve) };
  }
  const diagnostics: SinwanDiagnostic[] = [];
  const options: TransformOptions = {
    ...request.options,
    analyzeMetadata: request.metadata,
    resolveImport: request.resolver ? resolverFor(request.resolver) : undefined,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  };
  try {
    const result = request.cacheDir
      ? cacheFor(request.cacheDir).transform(request.code, request.filename, options)
      : { ...transformJSX(request.code, request.filename, options), cached: false };
    return { id: request.id, ok: true, kind: "transform", code: result.code, map: result.map, cached: result.cached, diagnostics };
  } catch (error) {
    return { id: request.id, ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Settings of a {@link TransformPool}. */
export type TransformPoolOptions = {
  /** Number of workers. Default: {@link defaultPoolSize} of the CPU count. */
  size?: number;
  /** Import resolution in the workers; without it, imported components get no metadata (as `transformJSX` without `resolveImport`). */
  resolver?: TransformResolverOptions;
  /** Keep each file's output in this folder (a `TransformCache` in each worker). */
  cacheDir?: string;
  /**
   * The worker entry to start instead of this package's `transform-worker`: it must post {@link PoolReady} once it
   * listens, then answer each request with {@link handlePoolRequest}.
   */
  workerUrl?: URL;
};

/**
 * The worker count a pool uses by default on a machine with `cpus` cores: one less than the cores, at most 4. Each
 * worker warms its own caches, and on an 8-core laptop (4 performance cores) 4 workers compile faster than 7.
 */
export function defaultPoolSize(cpus: number): number {
  return Math.max(1, Math.min(cpus - 1, 4));
}

type Pending = { settle: (response: PoolResponse) => void; reject: (error: Error) => void };

type PoolWorker = { worker: Worker; pending: Map<number, Pending>; ready: boolean; queue: PoolRequest[] };

/** Lets an idle worker leave the process free to exit (Bun's `unref`), or keeps it alive while it compiles (`ref`). */
function keepAlive(worker: Worker, keep: boolean): void {
  const method: unknown = Reflect.get(worker, keep ? "ref" : "unref");
  if (typeof method === "function") Reflect.apply(method, worker, []);
}

/** Path of the worker entry next to this module: `.ts` from the sources, `.js` from `dist/`. */
function workerUrl(): URL {
  return new URL(import.meta.url.endsWith(".ts") ? "./transform-worker.ts" : "./transform-worker.js", import.meta.url);
}

/**
 * `transformJSX` on a pool of Bun workers, for bundlers that load many files at once: each call goes to the worker
 * with the fewest compiles in progress. `analyzeMetadata` is copied to the worker with each call, `resolveImport` is
 * replaced by the workers' own resolver (`resolver`), and diagnostics are reported on the calling thread through
 * `onDiagnostic`. Workers are created on first use and do not keep the process alive while idle. Bun only.
 */
export class TransformPool {
  readonly size: number;
  private readonly options: TransformPoolOptions;
  private workers: PoolWorker[] = [];
  private nextId = 0;

  constructor(options: TransformPoolOptions = {}) {
    this.options = options;
    this.size = Math.max(1, Math.floor(options.size ?? defaultPoolSize(navigator.hardwareConcurrency)));
  }

  transform(code: string, filename: string, options: TransformOptions = {}): Promise<CachedTransform> {
    const report = options.onDiagnostic ?? warnDiagnostic;
    return this.send<CachedTransform>((id) => ({
      kind: "transform",
      id,
      code,
      filename,
      options: {
        hoist: options.hoist,
        derivedLocals: options.derivedLocals,
        dev: options.dev,
        explicitBindings: options.explicitBindings,
        analyze: options.analyze,
        images: options.images,
      },
      metadata: options.analyzeMetadata,
      resolver: this.options.resolver,
      cacheDir: this.options.cacheDir,
    }), (response, resolve) => {
      if (response.kind !== "transform") return;
      for (const diagnostic of response.diagnostics) report(diagnostic);
      resolve({ code: response.code, map: response.map, cached: response.cached });
    });
  }

  /** {@link snapshotModule} of `filePath` in a worker, with the pool's resolver: pass it to `AnalyzerCache.scanWith`. */
  analyze(filePath: string): Promise<ModuleSnapshot | null> {
    return this.send<ModuleSnapshot | null>(
      (id) => ({ kind: "analyze", id, filePath, resolver: this.options.resolver }),
      (response, resolve) => {
        if (response.kind === "analyze") resolve(response.snapshot);
      },
    );
  }

  private send<T>(
    build: (id: number) => PoolRequest,
    read: (response: Extract<PoolResponse, { ok: true }>, resolve: (value: T) => void) => void,
  ): Promise<T> {
    const target = this.pick();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      target.pending.set(id, {
        settle: (response) => (response.ok ? read(response, resolve) : reject(new Error(response.message))),
        reject,
      });
      keepAlive(target.worker, true);
      const request = build(id);
      if (target.ready) target.worker.postMessage(request);
      else target.queue.push(request);
    });
  }

  /** Stops every worker; compiles in progress are rejected. */
  close(): void {
    for (const { worker, pending } of this.workers) {
      worker.terminate();
      for (const entry of pending.values()) entry.reject(new Error("TransformPool closed"));
      pending.clear();
    }
    this.workers = [];
  }

  private pick(): PoolWorker {
    if (this.workers.length < this.size && this.workers.every((entry) => entry.pending.size > 0)) {
      return this.spawn();
    }
    let best = this.workers[0] ?? this.spawn();
    for (const entry of this.workers) {
      if (entry.pending.size < best.pending.size) best = entry;
    }
    return best;
  }

  private spawn(): PoolWorker {
    const worker = new Worker(this.options.workerUrl ?? workerUrl());
    const entry: PoolWorker = { worker, pending: new Map(), ready: false, queue: [] };
    worker.onmessage = (event: MessageEvent<PoolResponse | PoolReady>) => {
      const response = event.data;
      if ("ready" in response) {
        entry.ready = true;
        for (const request of entry.queue.splice(0)) worker.postMessage(request);
        return;
      }
      const pending = entry.pending.get(response.id);
      if (!pending) return;
      entry.pending.delete(response.id);
      if (entry.pending.size === 0) keepAlive(worker, false);
      pending.settle(response);
    };
    worker.onerror = (event: ErrorEvent) => {
      for (const pending of entry.pending.values()) pending.reject(new Error(event.message));
      entry.pending.clear();
      keepAlive(worker, false);
    };
    keepAlive(worker, false);
    this.workers.push(entry);
    return entry;
  }
}
