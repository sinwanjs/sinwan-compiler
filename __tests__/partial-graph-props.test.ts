import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { AnalyzerCache, analyzeProject } from "../src/analyze";

const BASE = `
  import { cc } from "sinwan/component";
  export const Base = cc(({ path, label }) => <path d={path} data-label={label} />);
`;

const staticCaller = (from: string) => `
  import { cc } from "sinwan/component";
  import { Base } from "${from}";
  const Mine = cc(() => <Base path="M0 0" />);
  export const types = { mine: Mine };
`;

const reactiveCaller = (from: string) => `
  import { cc } from "sinwan/component";
  import { signal } from "sinwan/reactivity";
  import { Base } from "${from}";
  const path = signal("M0 0");
  export const Other = cc(() => <Base path={path.value} />);
`;

let dir = "";
const write = (rel: string, code: string) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, code);
  return file;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sinwan-partial-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("props narrowed only when every caller is known", () => {
  it("the cache scans its root before narrowing, so a caller not loaded yet still counts", () => {
    const base = write("Base.tsx", BASE);
    const mine = write("Mine.tsx", staticCaller("./Base"));
    write("Other.tsx", reactiveCaller("./Base"));
    const cache = new AnalyzerCache({ root: dir });
    cache.update(mine, fs.readFileSync(mine, "utf-8"));
    cache.update(base, fs.readFileSync(base, "utf-8"));
    expect(cache.reactiveProps.get(base)?.get("Base")).toEqual(new Set(["path"]));
  });

  it("the cache keeps all props of a component outside its root and workspaces", () => {
    const base = write("lib/Base.tsx", BASE);
    write("lib/Other.tsx", reactiveCaller("./Base"));
    const mine = write("app/Mine.tsx", staticCaller("../lib/Base"));
    const cache = new AnalyzerCache({ root: path.join(dir, "app") });
    cache.update(mine, fs.readFileSync(mine, "utf-8"));
    cache.update(base, fs.readFileSync(base, "utf-8"));
    expect(cache.reactiveProps.get(base)?.get("Base")).toEqual(new Set(["path", "label", "children"]));
  });

  it("the project analysis keeps all props of a component it reached outside its root", () => {
    const base = write("lib/Base.tsx", BASE);
    write("lib/Other.tsx", reactiveCaller("./Base"));
    write("app/Mine.tsx", staticCaller("../lib/Base"));
    const project = analyzeProject({ root: path.join(dir, "app") });
    expect(project.reactiveProps.get(base)?.get("Base")).toEqual(new Set(["path", "label", "children"]));
  });

  it("still narrows inside the root when every caller passes plain values", () => {
    const base = write("Base.tsx", BASE);
    const mine = write("Mine.tsx", staticCaller("./Base"));
    const cache = new AnalyzerCache({ root: dir });
    cache.update(mine, fs.readFileSync(mine, "utf-8"));
    cache.update(base, fs.readFileSync(base, "utf-8"));
    expect(cache.reactiveProps.get(base)?.get("Base")).toEqual(new Set());
  });

  it("the scan skips build output and dot-folders: their files are no callers, and components there keep every prop", () => {
    const base = write("src/Base.tsx", BASE);
    const mine = write("src/Mine.tsx", staticCaller("./Base"));
    for (const folder of ["dist", "build", "out", "coverage", ".cache"]) write(`${folder}/Other.tsx`, reactiveCaller("../src/Base"));
    const cache = new AnalyzerCache({ root: dir });
    cache.update(mine, fs.readFileSync(mine, "utf-8"));
    cache.update(base, fs.readFileSync(base, "utf-8"));
    expect(cache.reactiveProps.get(base)?.get("Base")).toEqual(new Set());

    const built = write("dist/Built.tsx", BASE);
    const caller = write("src/UsesBuilt.tsx", staticCaller("../dist/Built"));
    cache.update(caller, fs.readFileSync(caller, "utf-8"));
    cache.update(built, fs.readFileSync(built, "utf-8"));
    expect(cache.reactiveProps.get(built)?.get("Base")).toEqual(new Set(["path", "label", "children"]));
  });
});
