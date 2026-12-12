import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { SinwanDiagnostic } from "../src/diagnostics";
import { AnalyzerCache } from "../src/analyze";
import { fileStamp } from "../src/reactive-wrap";
import { manifestVersion, TransformCache } from "../src/transform-cache";
import { transformJSX } from "../src/transform";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sinwan-transform-cache-"));
}

const APP = `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
export const App = cc(() => {
  const count = signal(0);
  return <p>{count.value}</p>;
});
`;

describe("TransformCache", () => {
  it("reuses the output of an unchanged file and compiles again when the source or the options change", () => {
    const dir = tempDir();
    try {
      const cache = new TransformCache({ dir: path.join(dir, "transform") });
      const first = cache.transform(APP, "/app/App.tsx", { dev: true });
      expect(first.cached).toBe(false);
      expect(first.code).toBe(transformJSX(APP, "/app/App.tsx", { dev: true }).code);

      const again = new TransformCache({ dir: path.join(dir, "transform") }).transform(APP, "/app/App.tsx", { dev: true });
      expect(again).toEqual({ code: first.code, map: first.map, cached: true });

      expect(cache.transform(APP, "/app/App.tsx", { dev: false }).cached).toBe(false);
      expect(cache.transform(`${APP}\n`, "/app/App.tsx", { dev: false }).cached).toBe(false);
      expect(cache.transform(`${APP}\n`, "/app/App.tsx", { dev: false }).cached).toBe(true);
      expect(fs.readdirSync(path.join(dir, "transform"))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the diagnostics of a reused compile again", () => {
    const dir = tempDir();
    try {
      const code = `import { cc } from "sinwan/component";
import { getBezierPath } from "sinflow";
export const Edge = cc((props) => {
  const [line] = getBezierPath(props);
  return <path d={line} />;
});
`;
      const seen: SinwanDiagnostic[] = [];
      const cache = new TransformCache({ dir });
      const options = { dev: true, onDiagnostic: (diagnostic: SinwanDiagnostic) => seen.push(diagnostic) };
      expect(cache.transform(code, "/app/edge.tsx", options).cached).toBe(false);
      expect(seen.map((diagnostic) => diagnostic.code)).toEqual(["SW110"]);
      expect(cache.transform(code, "/app/edge.tsx", options).cached).toBe(true);
      expect(seen.map((diagnostic) => diagnostic.code)).toEqual(["SW110", "SW110"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles again when the metadata of a file the compile looked up changes", () => {
    const dir = tempDir();
    try {
      const code = `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { Card } from "./Card";
export const Page = cc(() => {
  const title = signal("a");
  return <Card label={title.value} size={2} />;
});
`;
      const metadata = new Map([["/app/Card.tsx", new Map([["Card", new Set(["label"])]])]]);
      const options = { analyzeMetadata: metadata, resolveImport: () => "/app/Card.tsx" };
      const cache = new TransformCache({ dir });
      expect(cache.transform(code, "/app/Page.tsx", options).cached).toBe(false);
      expect(cache.transform(code, "/app/Page.tsx", options).cached).toBe(true);

      metadata.set("/app/Card.tsx", new Map([["Card", new Set(["size", "label"])], ["Badge", new Set<string>()]]));
      const changed = cache.transform(code, "/app/Page.tsx", options);
      expect(changed.cached).toBe(false);
      expect(changed.code).toBe(transformJSX(code, "/app/Page.tsx", options).code);
      expect(cache.transform(code, "/app/Page.tsx", options).cached).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles again when a file the compile read changes", () => {
    const dir = tempDir();
    try {
      const helpers = path.join(dir, "helpers.ts");
      fs.writeFileSync(helpers, `/** @sinwan-pure */\nexport function cn(...inputs: unknown[]) { return String(inputs); }\n`);
      const code = `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn } from "./helpers";
export const App = cc(() => {
  const count = signal(0);
  const label = cn(count.value);
  return <span>{label}</span>;
});
`;
      const cache = new TransformCache({ dir: path.join(dir, "transform") });
      const first = cache.transform(code, path.join(dir, "App.tsx"), { dev: true, derivedLocals: true });
      expect(first.cached).toBe(false);
      expect(first.code).toContain("() => cn(");
      expect(cache.transform(code, path.join(dir, "App.tsx"), { dev: true, derivedLocals: true }).cached).toBe(true);
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(helpers, later, later);
      expect(cache.transform(code, path.join(dir, "App.tsx"), { dev: true, derivedLocals: true }).cached).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles every time with a metadata file, and recompiles a malformed entry", () => {
    const dir = tempDir();
    try {
      const metadataFile = path.join(dir, "props.json");
      fs.writeFileSync(metadataFile, "{}");
      const cache = new TransformCache({ dir: path.join(dir, "transform") });
      expect(cache.transform(APP, "/app/App.tsx", { analyze: metadataFile }).cached).toBe(false);
      expect(cache.transform(APP, "/app/App.tsx", { analyze: metadataFile }).cached).toBe(false);
      expect(fs.existsSync(path.join(dir, "transform"))).toBe(false);

      expect(cache.transform(APP, "/app/App.tsx").cached).toBe(false);
      const [entry] = fs.readdirSync(path.join(dir, "transform"));
      fs.writeFileSync(path.join(dir, "transform", entry!), "{ not json");
      expect(cache.transform(APP, "/app/App.tsx").cached).toBe(false);
      fs.writeFileSync(path.join(dir, "transform", entry!), JSON.stringify({ version: 0 }));
      expect(cache.transform(APP, "/app/App.tsx").cached).toBe(false);
      expect(cache.transform(APP, "/app/App.tsx").cached).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still compiles when its folder cannot be written", () => {
    const dir = tempDir();
    try {
      const blocked = path.join(dir, "file");
      fs.writeFileSync(blocked, "");
      const cache = new TransformCache({ dir: blocked });
      const result = cache.transform(APP, "/app/App.tsx");
      expect(result.cached).toBe(false);
      expect(result.code).toBe(transformJSX(APP, "/app/App.tsx").code);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("manifestVersion", () => {
  it("reads the version, or reports unknown", () => {
    const dir = tempDir();
    try {
      const good = path.join(dir, "good.json");
      const bare = path.join(dir, "bare.json");
      fs.writeFileSync(good, JSON.stringify({ version: "9.9.9" }));
      fs.writeFileSync(bare, JSON.stringify({ name: "x" }));
      expect(manifestVersion(new URL(`file://${good}`))).toBe("9.9.9");
      expect(manifestVersion(new URL(`file://${bare}`))).toBe("unknown");
      expect(manifestVersion(new URL(`file://${path.join(dir, "missing.json")}`))).toBe("unknown");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fileStamp", () => {
  it("stands an installed package's files for its package.json", () => {
    const dir = tempDir();
    try {
      const plain = path.join(dir, "node_modules", "icons");
      const scoped = path.join(dir, "node_modules", "@scope", "ui");
      fs.mkdirSync(path.join(plain, "dist"), { recursive: true });
      fs.mkdirSync(path.join(scoped, "dist"), { recursive: true });
      fs.writeFileSync(path.join(plain, "package.json"), "{}");
      fs.writeFileSync(path.join(plain, "dist", "a.js"), "");
      fs.writeFileSync(path.join(scoped, "package.json"), "{}");
      fs.writeFileSync(path.join(scoped, "dist", "b.js"), "");
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(plain, "dist", "a.js"), old, old);
      expect(fileStamp(path.join(plain, "dist", "a.js"))).toBe(fs.statSync(path.join(plain, "package.json")).mtimeMs);
      expect(fileStamp(path.join(scoped, "dist", "b.js"))).toBe(fs.statSync(path.join(scoped, "package.json")).mtimeMs);
      expect(fileStamp(path.join(dir, "missing.ts"))).toBe(-1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AnalyzerCache lazy restore", () => {
  it("analyzes a restored module from disk when its file changed before a recompute reached it", () => {
    const dir = tempDir();
    try {
      const card = path.join(dir, "Card.tsx");
      const page = path.join(dir, "Page.tsx");
      const cachePath = path.join(dir, "cache.json");
      const cardCode = `import { cc } from "sinwan/component";\nexport const Card = cc((props) => <p>{props.label}</p>);\n`;
      const pageCode = `import { cc } from "sinwan/component";\nimport { signal } from "sinwan/reactivity";\nimport { Card } from "./Card";\nexport const Page = cc(() => {\n  const title = signal("a");\n  return <Card label={title.value} />;\n});\n`;
      fs.writeFileSync(card, cardCode);
      fs.writeFileSync(page, pageCode);
      const first = new AnalyzerCache({ root: dir, cachePath });
      first.update(page, pageCode);
      first.update(card, cardCode);
      first.save();

      const restored = new AnalyzerCache({ root: dir, cachePath });
      fs.writeFileSync(card, `${cardCode}export const Badge = cc((props) => <b>{props.text}</b>);\n`);
      fs.writeFileSync(page, `${pageCode}\n`);
      restored.update(page, `${pageCode}\n`);
      expect(restored.modules.get(card)?.exports.has("Badge")).toBe(true);
      expect(restored.reactiveProps.get(card)?.get("Card")).toEqual(new Set(["label"]));

      restored.save();
      const again = new AnalyzerCache({ root: dir, cachePath });
      fs.rmSync(card);
      expect(again.modules.has(card)).toBe(false);
      expect(again.modules.has(page)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
