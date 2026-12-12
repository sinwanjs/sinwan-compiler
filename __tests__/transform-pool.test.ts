import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AnalyzerCache, analyzeModule } from "../src/analyze";
import type { SinwanDiagnostic } from "../src/diagnostics";
import { transformJSX } from "../src/transform";
import { defaultPoolSize, handlePoolRequest, TransformPool } from "../src/transform-pool";

/**
 * The message of a pooled call's rejection, or "resolved". `expect(promise).rejects` waits without running the event
 * loop, so a rejection that arrives as a worker message would never be seen.
 */
function rejection(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error: Error) => error.message,
  );
}

/** Workers load the compiler from its TypeScript sources: slow next to the rest of the suite. */
const WORKER_TIMEOUT_MS = 30_000;

const pools: TransformPool[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sinwan-pool-"));
  dirs.push(dir);
  return dir;
}

function pool(options: ConstructorParameters<typeof TransformPool>[0] = {}): TransformPool {
  const created = new TransformPool(options);
  pools.push(created);
  return created;
}

/** A small app: a page passing a reactive value to a card in another file. */
function app(): { dir: string; card: string; page: string; pageCode: string } {
  const dir = tempDir();
  const card = path.join(dir, "Card.tsx");
  const page = path.join(dir, "Page.tsx");
  fs.writeFileSync(card, `import { cc } from "sinwan/component";\nexport const Card = cc((props) => <p>{props.label}{props.size}</p>);\n`);
  const pageCode = `import { cc } from "sinwan/component";\nimport { signal } from "sinwan/reactivity";\nimport { Card } from "./Card";\nexport const Page = cc(() => {\n  const title = signal("a");\n  return <Card label={title.value} size={2} />;\n});\n`;
  fs.writeFileSync(page, pageCode);
  return { dir, card, page, pageCode };
}

const EDGE = `import { cc } from "sinwan/component";
import { getBezierPath } from "sinflow";
export const Edge = cc((props) => {
  const [line] = getBezierPath(props);
  return <path d={line} />;
});
`;

describe("defaultPoolSize", () => {
  it("uses one less than the cores, between 1 and 4", () => {
    expect(defaultPoolSize(1)).toBe(1);
    expect(defaultPoolSize(3)).toBe(2);
    expect(defaultPoolSize(8)).toBe(4);
    expect(new TransformPool().size).toBe(defaultPoolSize(navigator.hardwareConcurrency));
    expect(new TransformPool({ size: 0 }).size).toBe(1);
  });
});

describe("handlePoolRequest", () => {
  it("compiles like transformJSX, with the request's metadata and resolver", () => {
    const { dir, page, pageCode } = app();
    const cache = new AnalyzerCache({ root: dir });
    cache.update(page, pageCode);
    const response = handlePoolRequest({
      kind: "transform",
      id: 1,
      code: pageCode,
      filename: page,
      options: { dev: true },
      metadata: cache.reactiveProps,
      resolver: { root: dir },
    });
    const direct = transformJSX(pageCode, page, { dev: true, analyzeMetadata: cache.reactiveProps, resolveImport: cache.resolve });
    expect(response).toEqual({ id: 1, ok: true, kind: "transform", code: direct.code, map: direct.map, cached: false, diagnostics: [] });
  });

  it("uses a transform cache when the request names a folder, and returns diagnostics and compile errors", () => {
    const dir = tempDir();
    const request = { kind: "transform" as const, id: 2, code: EDGE, filename: "/app/edge.tsx", options: { dev: true }, cacheDir: path.join(dir, "t") };
    const first = handlePoolRequest(request);
    const second = handlePoolRequest(request);
    expect(first.ok && first.kind === "transform" && first.cached).toBe(false);
    expect(second.ok && second.kind === "transform" ? [second.cached, second.diagnostics.map((d) => d.code)] : null).toEqual([true, ["SW110"]]);
    expect(handlePoolRequest({ kind: "transform", id: 3, code: "const x = (<div></span>);", filename: "/app/bad.tsx", options: {} })).toMatchObject({ id: 3, ok: false });
  });

  it("analyzes a file into a snapshot, or null when it cannot be read", () => {
    const { dir, page } = app();
    const response = handlePoolRequest({ kind: "analyze", id: 4, filePath: page, resolver: { root: dir } });
    expect(response.ok && response.kind === "analyze" ? response.snapshot?.importedCallSites.map((site) => site.name) : null).toEqual(["Card"]);
    expect(handlePoolRequest({ kind: "analyze", id: 5, filePath: path.join(dir, "missing.tsx") })).toEqual({ id: 5, ok: true, kind: "analyze", snapshot: null });
  });
});

describe("TransformPool", () => {
  it("compiles in workers with the same output, reports diagnostics on the calling thread and rejects compile errors", async () => {
    const workers = pool({ size: 2 });
    const seen: SinwanDiagnostic[] = [];
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) => workers.transform(EDGE, `/app/edge${index}.tsx`, { dev: true, onDiagnostic: (d) => seen.push(d) })),
    );
    expect(results.map((result) => result.code)).toEqual(
      Array.from({ length: 6 }, (_, index) => transformJSX(EDGE, `/app/edge${index}.tsx`, { dev: true, onDiagnostic: () => {} }).code),
    );
    expect(seen).toHaveLength(6);
    expect(await rejection(workers.transform("const x = (<div></span>);", "/app/bad.tsx"))).toContain("closing tag");
  }, WORKER_TIMEOUT_MS);

  it("analyzes a project in workers for AnalyzerCache.scanWith, with the same reactive props", async () => {
    const { dir, page, pageCode, card } = app();
    const workers = pool({ size: 2, resolver: { root: dir } });
    const parallel = new AnalyzerCache({ root: dir });
    await parallel.scanWith((file) => workers.analyze(file));
    await parallel.scanWith((file) => workers.analyze(file));
    parallel.update(page, pageCode);
    const serial = new AnalyzerCache({ root: dir });
    serial.update(page, pageCode);
    expect(parallel.reactiveProps.get(card)).toEqual(serial.reactiveProps.get(card));
    expect(parallel.reactiveProps.get(card)?.get("Card")).toEqual(new Set(["label"]));
    expect(parallel.modules.get(card)?.exports.has("Card")).toBe(true);
    expect(analyzeModule(fs.readFileSync(card, "utf8"), card).hash).toBe(parallel.modules.get(card)!.hash);
  }, WORKER_TIMEOUT_MS);

  it("keeps outputs in its cache folder", async () => {
    const dir = tempDir();
    const workers = pool({ size: 1, cacheDir: path.join(dir, "t") });
    expect((await workers.transform(EDGE, "/app/edge.tsx", { dev: true, onDiagnostic: () => {} })).cached).toBe(false);
    expect((await workers.transform(EDGE, "/app/edge.tsx", { dev: true, onDiagnostic: () => {} })).cached).toBe(true);
  }, WORKER_TIMEOUT_MS);

  it("rejects the compiles of a worker that crashes, and those in progress when closed", async () => {
    const dir = tempDir();
    const crashing = path.join(dir, "crash.ts");
    fs.writeFileSync(crashing, `self.onmessage = () => { throw new Error("worker crashed"); };\nself.postMessage({ ready: true });\n`);
    const broken = pool({ size: 1, workerUrl: new URL(`file://${crashing}`) });
    expect(await rejection(broken.transform(EDGE, "/app/edge.tsx"))).toContain("worker crashed");

    const closing = new TransformPool({ size: 1 });
    const pending = closing.transform(EDGE, "/app/edge.tsx", { onDiagnostic: () => {} });
    closing.close();
    expect(await rejection(pending)).toBe("TransformPool closed");
  }, WORKER_TIMEOUT_MS);
});
