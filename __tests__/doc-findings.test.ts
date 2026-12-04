// Fixes for the issues found while writing the agent docs (1.5.1).
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { analyzeProject, generate, parse, transformJSX, type SinwanDiagnostic } from "../src/index";
import { runCliIfMain } from "../src/cli";
import { HoistSkipped, reportHoistFailure } from "../src/transform";
import { BUN_ONLY_IMAGE_MESSAGE } from "../src/image/runtime-guard";
import { planImage, resolveImageConfig } from "../src/image/index";

const slots = (code: string) =>
  /createTemplate\(_\$tmpl_\d+, \[(.*?)\]\)/s.exec(code)?.[1]?.replace(/\s+/g, " ").trim();

function tempProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sinwan-findings-"));
  for (const [name, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), code);
  }
  return root;
}

describe("1. the sinwan binary", () => {
  test("src/bin.ts runs the CLI with its own import.meta.main", () => {
    const root = tempProject({ "A.tsx": `export function A(p: { t: string }) { return <p>{p.t}</p>; }` });
    const result = Bun.spawnSync({ cmd: ["bun", path.join(import.meta.dir, "../src/bin.ts"), "analyze", root], stdout: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("[sinwan] analyzed");
    expect(fs.existsSync(path.join(root, ".sinwan/reactive-props.json"))).toBe(true);
    // Imported (not the entry): does nothing.
    expect(() => runCliIfMain(false)).not.toThrow();
  });
});

describe("2. module-level and imported sinway stores", () => {
  test("module-level createMutable and createStore reads are reactive", () => {
    const code = transformJSX(
      `import { createMutable, createStore } from "sinway";
const cart = createMutable({ items: [] as string[] });
const [prefs, setPrefs] = createStore({ theme: "dark" });
export function A() { return <p>{cart.items.length}{prefs.theme}</p>; }`,
      "/app/A.tsx",
    ).code;
    expect(slots(code)).toBe("() => cart.items.length, () => prefs.theme");
  });

  test("imported and re-exported stores are reactive; a shadowing local is not the store", () => {
    const root = tempProject({
      "stores.ts": `import { createMutable, createStore } from "sinway";
export const cart = createMutable({ items: [] as string[] });
export const [prefs, setPrefs] = createStore({ theme: "dark" });`,
      "barrel.ts": `export { cart as basket } from "./stores";`,
    });
    const code = transformJSX(
      `import { cart, prefs } from "./stores";
import { basket } from "./barrel";
export function A() { return <p>{cart.items.length}{prefs.theme}{basket.items.length}</p>; }
export function B(p: { cart: { n: number } }) { const cart = { n: 1 }; return <i>{cart.n}</i>; }`,
      path.join(root, "A.tsx"),
    ).code;
    const flat = code.replace(/\s+/g, " ");
    expect(flat).toContain("[ () => cart.items.length, () => prefs.theme, () => basket.items.length ]");
    expect(flat).toContain("[cart.n]");
  });
});

describe("3. analyzer metadata makes static props plain reads", () => {
  const file = "/app/Child.tsx";
  const metadata = new Map([[file, new Map([["Child", new Set(["title"])]])]]);
  test.each([
    ["props.x", `export function Child(props: { title: string; size: number }) { return <h1>{props.title}{props.size}</h1>; }`],
    ["destructured", `export function Child({ title, size }: { title: string; size: number }) { return <h1>{title}{size}</h1>; }`],
  ])("%s", (_label, source) => {
    expect(slots(transformJSX(source, file, { analyzeMetadata: metadata }).code)).toBe("() => _$unwrap(props).title, props.size");
    expect(slots(transformJSX(source, file).code)).toBe("() => _$unwrap(props).title, () => _$unwrap(props).size");
  });
});

describe("4. a nested entry keeps the flat names live", () => {
  test("({ user: { name }, size, ...rest })", () => {
    const code = transformJSX(
      `export function A({ user: { name }, size, ...rest }) { return <p {...rest}>{name}{size}</p>; }`,
      "/app/A.tsx",
      { hoist: false },
    ).code;
    expect(code).toContain("const { user: { name } } = props;");
    expect(code).toContain('_$createLiveRest(props, ["size", "user"])');
    expect(code).toContain("{name}{() => _$unwrap(props).size}");
  });
});

describe("5. analyzeProject({ files }) modules import each other", () => {
  test("relative imports resolve in memory (also with an extension)", () => {
    const project = analyzeProject({
      root: "/mem",
      files: {
        "/mem/Child.tsx": `export function Child(props: { title: string; size: number }) { return <h1>{props.title}{props.size}</h1>; }`,
        "/mem/App.tsx": `import { signal } from "sinwan/reactivity"; import { Child } from "./Child.tsx";
export function App() { const t = signal("x"); return <Child title={t.value} size={2} />; }`,
      },
    });
    expect([...project.reactiveProps.get("/mem/Child.tsx")!.get("Child")!]).toEqual(["title"]);
  });
});

describe("6. SW112 only for unexpected hoist skips", () => {
  test("intentional skips are silent; other errors are reported in dev", () => {
    const found: SinwanDiagnostic[] = [];
    transformJSX(`const A = (p: object) => <div {...p}><b>x</b></div>;`, "/a.tsx", { dev: true, onDiagnostic: (d) => found.push(d) });
    expect(found).toEqual([]);
    const reported: string[] = [];
    const report = (code: string, _offset: unknown, message: string) => reported.push(`${code} ${message}`);
    reportHoistFailure(new HoistSkipped("spread"), true, report, 0);
    reportHoistFailure(new Error("boom"), false, report, 0);
    reportHoistFailure(new Error("boom"), true, report, 0);
    expect(reported).toEqual(["SW112 template hoisting skipped: boom"]);
  });
});

describe("7. the Bun-only message", () => {
  test("says runtime sources work on other runtimes", () => {
    expect(BUN_ONLY_IMAGE_MESSAGE).toContain("runtime sources");
    expect(BUN_ONLY_IMAGE_MESSAGE).not.toContain("cannot use <Img>");
  });
});

describe("8. planImage widths with sizes", () => {
  test("cover variants are exactly the device widths", () => {
    const plan = planImage({ width: 1300, height: 800 }, { sizes: "100vw" }, resolveImageConfig({ root: "/app" }));
    expect(plan.variants.map((v) => v.descriptor)).toEqual(["640w", "750w", "828w", "1080w", "1200w", "1300w"]);
  });
});

describe("9. parse and generate are exported", () => {
  test("round trip", () => {
    const ast = parse(`const a = <b />;`, { sourceFilename: "a.tsx" });
    expect(generate(ast).code).toContain("const a = <b />;");
  });
});
