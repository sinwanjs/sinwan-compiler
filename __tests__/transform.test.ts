import { describe, it, expect, spyOn } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  COMPILER_TEMPLATE_SLOT_PROTOCOL,
  transformJSX,
} from "../src/transform";
import { analyzeProject } from "../src/analyze";

/** Oxc/esrap formatting differs from Babel; compare on normalized text. */
function expectFragment(code: string, fragment: string) {
  const unwrapAssignParens = (s: string) =>
    s.replace(/=\(([^;]+)\);/g, (_match, inner: string) => {
      let value = inner;
      while (value.startsWith("(") && value.endsWith(")")) {
        value = value.slice(1, -1);
      }
      return `=(${value});`;
    });
  const norm = (s: string) =>
    unwrapAssignParens(
      s
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\s+/g, "")
        .replace(/\((\w+)\)=>/g, "$1=>")
        .replace(/=>\(([^(){}]+)\)/g, "=>$1")
        .replace(/\((\w+(?:\??\.\w+)*!?)\)\./g, "$1."),
    );
  expect(norm(code)).toContain(norm(fragment));
}

describe("derived local promotion", () => {
  const compile = (body: string) =>
    transformJSX(
      `
    import { cc, Show } from "sinwan/component";
    import { signal } from "sinwan/reactivity";
    export const App = cc(() => { ${body} });
  `,
      "derived.tsx",
      { hoist: false, derivedLocals: true },
    ).code;

  it("promotes a reactive const and keeps Show lazy", () => {
    const code = compile(`const count = signal(0); const open = count.value > 0;
      return <Show when={open}><span>{open}</span></Show>;`);
    expectFragment(code, "const open = () => count.value > 0;");
    expectFragment(code, "when={() => open()}");
    expectFragment(code, "{() => open()}");
  });

  it("rewrites late-panel dependency chains in declaration order", () => {
    const code = compile(`const panels = signal([]);
      const left = panels.value[0], right = panels.value[1];
      const collapsed = left?.collapsed.value;
      const open = collapsed && right?.collapsed.value === false;
      return <Show when={open} />;`);
    expectFragment(code, "left = () => panels.value[0]");
    expectFragment(code, "right = () => panels.value[1]");
    expectFragment(code, "const collapsed = () => left()?.collapsed.value;");
    expectFragment(code, 
      "const open = () => collapsed() && right()?.collapsed.value === false;",
    );
  });

  it("rewrites ordinary reads, shorthand, closures and event bodies without truthy getters", () => {
    const code =
      compile(`const count = signal(0); const open: boolean = count.value > 0;
      if (open) consume({ open });
      const handle = () => consume(open);
      function shadow(open) { return { open }; }
      return <button onClick={handle} onInput={() => consume(open)}>{open ? "yes" : "no"}</button>;`);
    expectFragment(code, "const open = (): boolean => count.value > 0;");
    expectFragment(code, "if (open())");
    expectFragment(code, "open: open()");
    expectFragment(code, "const handle = () => consume(open());");
    expectFragment(code, "onClick={handle}");
    expectFragment(code, "onInput={() => consume(open())}");
    expectFragment(code, "return {\n      open\n    };");
  });

  it("preserves static consts, containers, manual getters and mutable declarations", () => {
    const code = compile(`const count = signal(0); const user = count;
      const n = 1 + 2; const manual = () => count.value;
      let snapshot = count.value; snapshot++;
      return <Child user={user} n={n} manual={manual} snapshot={snapshot} />;`);
    expectFragment(code, "const user = count;");
    expectFragment(code, "const n = 1 + 2;");
    expectFragment(code, "const manual = () => count.value;");
    expectFragment(code, "let snapshot = count.value;");
    expectFragment(code, "user={user}");
  });

  it("promotes reactive object and array literals with signal reads", () => {
    const code = compile(`const size = signal(30);
      const style = { flexBasis: \`\${size.value}%\`, flexGrow: 0 };
      const list = [size.value, 70];
      return <div style={style} data-sizes={list} />;`);
    expectFragment(code, "const style = () => ({");
    expectFragment(code, "flexBasis: \`\${size.value}%\`");
    expectFragment(code, "const list = () => [size.value, 70];");
    expectFragment(code, "style={() => style()}");
    expectFragment(code, "data-sizes={() => list()}");
  });

  it("promotes same-file @sinwan-pure helpers and calls to local getters", () => {
    const result = transformJSX(
      `import { cc } from "sinwan/component";
/** @sinwan-pure */
function zonedToday(timeZone?: string): string {
  return timeZone ?? "local";
}
function stamp(timeZone?: string): string {
  return timeZone ?? "local";
}
export const Calendar = cc((props: { timeZone?: string; fromYear?: number }) => {
  const today = zonedToday(props.timeZone);
  const frozen = stamp(props.timeZone);
  const yearNow = () => today.length;
  const fromYear = props.fromYear ?? yearNow() - 10;
  return <div data-today={today} data-from={fromYear} data-frozen={frozen} />;
});
`,
      "calendar.tsx",
      { derivedLocals: true, hoist: false },
    );
    expectFragment(result.code, "const today = () => zonedToday(");
    expectFragment(result.code, "const frozen = stamp(");
    expect(result.code).not.toContain("const frozen = () => stamp(");
    expectFragment(
      result.code,
      "const fromYear = () => props.fromYear ?? yearNow() - 10",
    );
    expectFragment(result.code, "data-from={() => fromYear()}");
    expectFragment(result.code, "data-today={() => today()}");
    expectFragment(result.code, "const yearNow = () => today().length");
    expect(result.code).not.toContain("today()()");
  });

  it("wraps reactive values passed to LiveRead parameters", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
type LiveRead<T> = T | (() => T);
function createLiveState<T>(controlled: boolean, fallback: T, read: LiveRead<T>) {
  return read;
}
function take(value: string) {
  return value;
}
function optionalRead<T>(read: LiveRead<T> | undefined) {
  return read;
}
function withDefault(read: LiveRead<string> = "none") {
  return read;
}
export const App = cc((props: { selected?: string; month?: string }) => {
  const selected = createLiveState(true, undefined, props.selected);
  const kept = createLiveState(true, undefined, () => props.selected);
  const plain = createLiveState(true, undefined, "static");
  const month = createLiveState(true, "m", props.month ?? "now");
  optionalRead(props.month);
  withDefault(props.month);
  take(props.selected ?? "");
  return <div />;
});
`,
      "calendar.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "createLiveState(true, undefined, () => props.selected)");
    expectFragment(code, "createLiveState(true, undefined, () => props.selected)");
    expectFragment(code, 'createLiveState(true, undefined, "static")');
    expectFragment(code, 'createLiveState(true, "m", () => props.month ?? "now")');
    expectFragment(code, "optionalRead(() => props.month)");
    expectFragment(code, "withDefault(() => props.month)");
    expectFragment(code, "take(props.selected ?? \"\")");
    expect(code).not.toContain("() => () => props.selected");
  });

  it("wraps LiveRead arguments of an imported helper", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-liveread-"));
    fs.writeFileSync(
      path.join(tmpDir, "live-state.ts"),
      `export type LiveRead<T> = T | (() => T);
export function createLiveState<T>(controlled: boolean, fallback: T, read: LiveRead<T>) {
  return read;
}
`,
    );
    const componentPath = path.join(tmpDir, "calendar.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { createLiveState } from "./live-state";
export const Calendar = cc((props: { selected?: string }) => {
  const selected = createLiveState(true, undefined, props.selected);
  return <div data-s={selected} />;
});
`,
    );
    try {
      const code = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      ).code;
      expectFragment(
        code,
        "createLiveState(true, undefined, () => props.selected)",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes Array.from and array map reads that touch reactive values", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
/** @sinwan-pure */
function addMonths(date: number, index: number, calendar: string) {
  return date + index;
}
export const App = cc((props: { n?: number; calendar?: string }) => {
  const viewMonth = signal(0);
  const numberOfMonths = props.n ?? 1;
  const calendar = props.calendar ?? "gregory";
  const monthList = Array.from({ length: numberOfMonths }, (_, index) =>
    addMonths(viewMonth.value, index, calendar),
  );
  const names = [viewMonth.value].map((value) => value + numberOfMonths);
  const pushed = [viewMonth.value];
  pushed.push(1);
  return <div>{monthList.map((month) => month)}{names}{pushed}</div>;
});
`,
      "calendar.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const monthList = () => Array.from(");
    expectFragment(code, "monthList().map((month) => month)");
    expectFragment(code, "const names = () => [viewMonth.value].map(");
    expectFragment(code, "const pushed = [viewMonth.value];");
    expect(code).not.toContain("pushed().push");
  });

  it("promotes pure date reads and leaves setters as snapshots", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
/** @sinwan-pure */
function isGregory(calendar: string) { return calendar === "gregory"; }
/** @sinwan-pure */
function parts(date: Date, calendar: string) { return { year: date.getFullYear() }; }
/** @sinwan-pure */
function zonedToday(timeZone?: string): Date { return new Date(timeZone ?? "local"); }
export const App = cc((props: { calendar?: string; timeZone?: string; fromYear?: number }) => {
  const calendar = props.calendar ?? "gregory";
  const today = zonedToday(props.timeZone);
  const yearNow = isGregory(calendar)
    ? today.getFullYear()
    : parts(today, calendar).year;
  const fromYear = props.fromYear ?? yearNow - 10;
  const edited = signal(new Date()).value;
  edited.setFullYear(2000);
  return <div data-y={yearNow} data-f={fromYear} />;
});
`,
      "calendar.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const today = () => zonedToday(");
    expectFragment(
      code,
      "const yearNow = () => isGregory(calendar()) ? today().getFullYear() : parts(today(), calendar()).year",
    );
    expectFragment(code, "const fromYear = () => props.fromYear ?? yearNow() - 10");
    expectFragment(code, "const edited = signal(new Date()).value;");
    expect(code).not.toContain("edited().setFullYear");
  });

  it("promotes a same-file @sinwan-pure const helper", () => {
    const result = transformJSX(
      `import { cc } from "sinwan/component";
/** @sinwan-pure */
const zonedToday = (timeZone?: string): string => timeZone ?? "local";
export const Calendar = cc((props: { timeZone?: string }) => {
  const today = zonedToday(props.timeZone);
  return <div data-today={today} />;
});
`,
      "calendar.tsx",
      { derivedLocals: true, hoist: false },
    );
    expectFragment(result.code, "const today = () => zonedToday(");
    expectFragment(result.code, "data-today={() => today()}");
  });

  it("promotes a same-file exported @sinwan-pure const helper", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
/** @sinwan-pure */
export const label = (value?: string): string => value ?? "none";
export const Badge = cc((props: { value?: string }) => {
  const text = label(props.value);
  return <span>{text}</span>;
});
`,
      "badge.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const text = () => label(props.value)");
  });

  it("still calls a promoted prop alias that holds a function", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
export const Picker = cc((props: { onPick: () => void }) => {
  const pick = props.onPick;
  return <button onClick={() => pick()} />;
});
`,
      "picker.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const pick = () => props.onPick");
    expectFragment(code, "pick()()");
  });

  it("promotes calls to local getters only when the getter body is safe", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
let count = 0;
/** @sinwan-pure */
const now = () => Date.now();
export const App = cc((props: { x?: number }) => {
  const bump = () => count++;
  const block = () => {
    return props.x;
  };
  const loop = () => loop();
  const read = () => props.x;
  const bumped = props.x ?? bump();
  const blocked = props.x ?? block();
  const looped = props.x ?? loop();
  const viaGetter = read() ?? 1;
  const stamped = props.x ?? now();
  return <div data-a={bumped} data-b={blocked} data-c={looped} data-d={viaGetter} data-e={stamped} />;
});
`,
      "getters.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const bumped = props.x ?? bump()");
    expectFragment(code, "const blocked = props.x ?? block()");
    expectFragment(code, "const looped = props.x ?? loop()");
    expectFragment(code, "const viaGetter = () => read() ?? 1");
    expectFragment(code, "const stamped = () => props.x ?? now()");
  });

  it("promotes reads on known arrays as getters and well-known reads on other receivers as cached computeds", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
/** @sinwan-pure */
function double(value: number) { return value * 2; }
/** @sinwan-pure */
function range(n: number): number[] { return [n]; }
function track(value: number) { console.log(value); return value; }
type Query = { filter(fn: (value: number) => boolean): Query };
export const App = cc((props: { items: number[]; query: Query; n: number }) => {
  const viaPure = [props.n].map(double);
  const viaTrack = [props.n].map(track);
  const fromProps = props.items.map((value) => value);
  const filtered = props.query.filter((value) => value > 0);
  const typed: number[] = props.items;
  const chained = typed.filter((value) => value > props.n).slice(0);
  const readonly: ReadonlyArray<number> = props.items;
  const viaReadonly = readonly.map((value) => value);
  const qualified: Lib.List = props.items;
  const viaQualified = qualified.map((value) => value);
  const viaHelper = range(props.n).map((value) => value);
  const missing = [props.n].map();
  const fromTracked = Array.from([props.n], track);
  const joined = [props.n].join(",");
  const notDate = [props.n].getTime();
  const fromGlobal = globalList.map((value) => value + props.n);
  const fromAt = [[props.n]].at(0).map((value) => value);
  const fromUnknown = makeList(props.n).map((value) => value);
  return <div>{viaPure}{viaTrack}{fromProps}{filtered}{chained}{viaReadonly}{viaQualified}{viaHelper}{missing}{fromTracked}{joined}{notDate}{fromGlobal}{fromAt}{fromUnknown}</div>;
});
`,
      "arrays.tsx",
      { derivedLocals: true, hoist: false },
    ).code;
    expectFragment(code, "const viaPure = () => [props.n].map(double)");
    expectFragment(code, "const viaTrack = [props.n].map(track)");
    expectFragment(code, "const fromProps = _$computed(() => props.items.map(");
    expectFragment(code, "const filtered = _$computed(() => props.query.filter(");
    expectFragment(code, "const chained = () => typed().filter(");
    expectFragment(code, "const viaReadonly = () => readonly().map(");
    expectFragment(code, "const viaQualified = _$computed(() => qualified().map(");
    expectFragment(code, "const viaHelper = () => range(props.n).map(");
    expectFragment(code, "const missing = [props.n].map()");
    expectFragment(code, "const fromTracked = Array.from([props.n], track)");
    expectFragment(code, 'const joined = () => [props.n].join(",")');
    expectFragment(code, "const notDate = [props.n].getTime()");
    expectFragment(code, "const fromGlobal = _$computed(() => globalList.map(");
    expectFragment(code, "const fromAt = _$computed(() => [[props.n]].at(0).map(");
    expectFragment(code, "const fromUnknown = makeList(props.n).map(");
  });

  it("re-reads @sinwan-pure imports after the helper file changes", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-stale-"));
    const helperPath = path.join(tmpDir, "helper.ts");
    const barrelPath = path.join(tmpDir, "index.ts");
    const componentPath = path.join(tmpDir, "view.tsx");
    const source = `import { cc } from "sinwan/component";
import { label, createLiveState } from "./index";
export const View = cc((props: { value?: string }) => {
  const text = label(props.value);
  const live = createLiveState(props.value);
  return <span data-live={live}>{text}</span>;
});
`;
    const writeHelper = (pure: boolean, mtime: number) => {
      fs.writeFileSync(
        helperPath,
        `export type LiveRead<T> = T | (() => T);
${pure ? "/** @sinwan-pure */\n" : ""}export function label(value?: string) { return value ?? ""; }
export function createLiveState<T>(read: ${pure ? "LiveRead<T>" : "T"}) { return read; }
`,
      );
      fs.utimesSync(helperPath, mtime, mtime);
    };
    fs.writeFileSync(barrelPath, `export { label, createLiveState } from "./helper";\n`);
    fs.writeFileSync(componentPath, source);
    try {
      const compileView = () =>
        transformJSX(source, componentPath, { derivedLocals: true, hoist: false })
          .code;
      writeHelper(false, 1_000);
      const before = compileView();
      expectFragment(before, "const text = label(props.value)");
      expectFragment(before, "createLiveState(props.value)");
      writeHelper(true, 2_000);
      const after = compileView();
      expectFragment(after, "const text = () => label(props.value)");
      expectFragment(after, "createLiveState(() => props.value)");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes calls to @sinwan-pure JSDoc-annotated imported functions", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-"));
    const utilsPath = path.join(tmpDir, "utils.ts");
    const componentPath = path.join(tmpDir, "comp.tsx");
    fs.writeFileSync(
      utilsPath,
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n/** @sinwan-pure */ export const merge = (...inputs: unknown[]): string => String(inputs);\n`,
    );
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn, merge } from "./utils";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = cn("base", size.value > 50 && "big");
  const merged = merge("a", size.value > 50 && "b");
  return <div class={handleClass} data-merge={merged} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const handleClass = () => cn(");
      expectFragment(result.code, "class={() => handleClass()}");
      expectFragment(result.code, "const merged = () => merge(");
      expectFragment(result.code, "data-merge={() => merged()}");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not promote calls to non-@sinwan-pure or unresolvable imports", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-nopure-"));
    const utilsPath = path.join(tmpDir, "utils.ts");
    const componentPath = path.join(tmpDir, "comp.tsx");
    fs.writeFileSync(
      utilsPath,
      `export function impure(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { impure } from "./utils";
import { missing } from "./nonexistent";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = impure("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // impure is not @sinwan-pure annotated, so it should NOT be promoted
      expectFragment(result.code, "const handleClass = impure(");
      expect(result.code).not.toContain("const handleClass = () => impure(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves @sinwan-pure from index files and handles unreadable/unparseable files", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-idx-"));
    // index.ts in a subdirectory
    const pkgDir = path.join(tmpDir, "pkg");
    fs.mkdirSync(pkgDir);
    fs.writeFileSync(
      path.join(pkgDir, "index.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    // unreadable file (write then chmod 000)
    const badPath = path.join(tmpDir, "bad.ts");
    fs.writeFileSync(badPath, `/** @sinwan-pure */ export function x() {}\n`);
    fs.chmodSync(badPath, 0o000);
    // unparseable file
    const brokenPath = path.join(tmpDir, "broken.ts");
    fs.writeFileSync(brokenPath, `export function {{{\n`);
    const componentPath = path.join(tmpDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn } from "./pkg";
import { x } from "./bad";
import { y } from "./broken";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = cn("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // cn from index.ts should be promoted
      expectFragment(result.code, "const handleClass = () => cn(");
    } finally {
      fs.chmodSync(badPath, 0o644);
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves @sinwan-pure from bare specifier node_modules packages", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-nm-"));
    // Simulate a node_modules package with @sinwan-pure annotation
    const nmDir = path.join(tmpDir, "node_modules", "clsx-lite");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir, "package.json"),
      `{"name":"clsx-lite","main":"./dist/index.js","module":"./src/index.ts"}\n`,
    );
    fs.mkdirSync(path.join(nmDir, "src"));
    fs.writeFileSync(
      path.join(nmDir, "src", "index.ts"),
      `/** @sinwan-pure */ export function clsxLite(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.mkdirSync(path.join(nmDir, "dist"));
    fs.writeFileSync(
      path.join(nmDir, "dist", "index.js"),
      `/** @sinwan-pure */ export function clsxLite(...inputs) { return String(inputs); }\n`,
    );
    // Component importing the bare specifier
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { clsxLite } from "clsx-lite";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = clsxLite("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const handleClass = () => clsxLite(");
      expectFragment(result.code, "class={() => handleClass()}");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves @sinwan-pure from scoped packages with subpath exports", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-scoped-"),
    );
    const nmDir = path.join(tmpDir, "node_modules", "@scope", "utils");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir, "package.json"),
      JSON.stringify({
        name: "@scope/utils",
        exports: {
          "./merge": "./src/merge.ts",
          ".": "./src/index.ts",
        },
      }) + "\n",
    );
    fs.mkdirSync(path.join(nmDir, "src"));
    fs.writeFileSync(
      path.join(nmDir, "src", "merge.ts"),
      `/** @sinwan-pure */ export function merge(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(nmDir, "src", "index.ts"),
      `export { merge } from "./merge";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { merge } from "@scope/utils/merge";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = merge("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const handleClass = () => merge(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not promote bare specifier imports without @sinwan-pure", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-noann-"),
    );
    const nmDir = path.join(tmpDir, "node_modules", "no-ann");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir, "package.json"),
      `{"name":"no-ann","main":"./index.js"}\n`,
    );
    fs.writeFileSync(
      path.join(nmDir, "index.js"),
      `export function helper(...inputs) { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { helper } from "no-ann";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = helper("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const handleClass = helper(");
      expect(result.code).not.toContain("const handleClass = () => helper(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("follows re-exports from barrel files to find @sinwan-pure annotations", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-reexport-"),
    );
    // Original file with @sinwan-pure annotation
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n/** @sinwan-pure */ export const merge = (...inputs: unknown[]): string => String(inputs);\nexport function impure(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    // Barrel file that re-exports from utils.ts (no annotation here)
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export { cn, merge, impure } from "./utils";\n`,
    );
    // Component importing from the barrel
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn, merge, impure } from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const a = cn("base", size.value > 50 && "big");
  const b = merge("base", size.value > 50 && "big");
  const c = impure("base", size.value > 50 && "big");
  return <div class={a} data-b={b} data-c={c} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // cn and merge are @sinwan-pure in utils.ts, re-exported via index.ts
      expectFragment(result.code, "const a = () => cn(");
      expectFragment(result.code, "const b = () => merge(");
      // impure is NOT annotated, so it should NOT be promoted
      expectFragment(result.code, "const c = impure(");
      expect(result.code).not.toContain("const c = () => impure(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("follows aliased re-exports (export { cn as merge } from)", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-alias-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export { cn as className } from "./utils";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { className } from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const cls = className("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // cn is aliased to className in the re-export, but still @sinwan-pure
      expectFragment(result.code, "const cls = () => className(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("handles circular re-exports without infinite loops", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-circ-"));
    fs.mkdirSync(path.join(tmpDir, "lib"));
    // a.ts re-exports from b.ts, b.ts re-exports from a.ts (circular)
    fs.writeFileSync(
      path.join(tmpDir, "lib", "a.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\nexport { other } from "./b";\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "b.ts"),
      `export { cn } from "./a";\n/** @sinwan-pure */ export function other(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export { cn, other } from "./a";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn, other } from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const a = cn("base", size.value > 50 && "big");
  const b = other("base", size.value > 50 && "big");
  return <div class={a} data-b={b} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => cn(");
      expectFragment(result.code, "const b = () => other(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes default export function via default import", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-default-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "default-fn.ts"),
      `/** @sinwan-pure */ export default function defaultHelper(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import defaultHelper from "../lib/default-fn";
export const App = cc(() => {
  const size = signal(30);
  const cls = defaultHelper("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const cls = () => defaultHelper(");
      expectFragment(result.code, "class={() => cls()}");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes default export arrow function via default import", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-default-arrow-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "default-arrow.ts"),
      `/** @sinwan-pure */ export default (...inputs: unknown[]): string => String(inputs);\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import merge from "../lib/default-arrow";
export const App = cc(() => {
  const size = signal(30);
  const cls = merge("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const cls = () => merge(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes default re-export via barrel file", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-default-reexport-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "helper.ts"),
      `/** @sinwan-pure */ export default function defaultHelper(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export { default } from "./helper";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import defaultHelper from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const cls = defaultHelper("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const cls = () => defaultHelper(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes aliased default re-export (export { default as merge })", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-alias-default-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "helper.ts"),
      `/** @sinwan-pure */ export default function defaultHelper(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export { default as merge } from "./helper";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { merge } from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const cls = merge("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const cls = () => merge(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes namespace import member calls (ns.cn())", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-namespace-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n/** @sinwan-pure */ export const merge = (...inputs: unknown[]): string => String(inputs);\nexport function impure(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import * as utils from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = utils.cn("base", size.value > 50 && "big");
  const b = utils.merge("base", size.value > 50 && "big");
  const c = utils.impure("base", size.value > 50 && "big");
  return <div class={a} data-b={b} data-c={c} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => utils.cn(");
      expectFragment(result.code, "const b = () => utils.merge(");
      // impure is NOT annotated — should not be promoted
      expectFragment(result.code, "const c = utils.impure(");
      expect(result.code).not.toContain("const c = () => utils.impure(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes class static method calls via @sinwan-pure on class", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-class-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export class PureUtils { static merge(...inputs: unknown[]): string { return String(inputs); } static format(...inputs: unknown[]): string { return String(inputs); } }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { PureUtils } from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = PureUtils.merge("base", size.value > 50 && "big");
  const b = PureUtils.format("base", size.value > 50 && "big");
  return <div class={a} data-b={b} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => PureUtils.merge(");
      expectFragment(result.code, "const b = () => PureUtils.format(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes object property calls via @sinwan-pure on const object", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-object-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export const helpers = { merge: (...inputs: unknown[]): string => String(inputs), format: (...inputs: unknown[]): string => String(inputs) };\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { helpers } from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = helpers.merge("base", size.value > 50 && "big");
  const b = helpers.format("base", size.value > 50 && "big");
  return <div class={a} data-b={b} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => helpers.merge(");
      expectFragment(result.code, "const b = () => helpers.format(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes default class export via default import (member calls)", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-default-class-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "default-class.ts"),
      `/** @sinwan-pure */ export default class PureUtils { static merge(...inputs: unknown[]): string { return String(inputs); } }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import PureUtils from "../lib/default-class";
export const App = cc(() => {
  const size = signal(30);
  const a = PureUtils.merge("base", size.value > 50 && "big");
  return <div class={a} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => PureUtils.merge(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes namespace import of class (ns.Utils.merge())", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-ns-class-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export class PureUtils { static merge(...inputs: unknown[]): string { return String(inputs); } }\n/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import * as utils from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = utils.cn("base", size.value > 50 && "big");
  return <div class={a} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // ns.cn() should be promoted (function kind)
      expectFragment(result.code, "const a = () => utils.cn(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not promote non-annotated default exports", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-no-default-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "default-fn.ts"),
      `export default function defaultHelper(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import defaultHelper from "../lib/default-fn";
export const App = cc(() => {
  const size = signal(30);
  const cls = defaultHelper("base", size.value > 50 && "big");
  return <div class={cls} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const cls = defaultHelper(");
      expect(result.code).not.toContain("const cls = () => defaultHelper(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not promote non-annotated class or object imports", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-no-class-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `export class Utils { static merge(...inputs: unknown[]): string { return String(inputs); } }\nexport const helpers = { merge: (...inputs: unknown[]): string => String(inputs) };\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { Utils, helpers } from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = Utils.merge("base", size.value > 50 && "big");
  const b = helpers.merge("base", size.value > 50 && "big");
  return <div class={a} data-b={b} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = Utils.merge(");
      expect(result.code).not.toContain("const a = () => Utils.merge(");
      expectFragment(result.code, "const b = helpers.merge(");
      expect(result.code).not.toContain("const b = () => helpers.merge(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("follows export * re-exports to find @sinwan-pure annotations", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-star-"));
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "source.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n/** @sinwan-pure */ export const merge = (...inputs: unknown[]): string => String(inputs);\nexport function impure(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "lib", "index.ts"),
      `export * from "./source";\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cn, merge, impure } from "../lib";
export const App = cc(() => {
  const size = signal(30);
  const a = cn("base", size.value > 50 && "big");
  const b = merge("base", size.value > 50 && "big");
  const c = impure("base", size.value > 50 && "big");
  return <div class={a} data-b={b} data-c={c} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => cn(");
      expectFragment(result.code, "const b = () => merge(");
      expectFragment(result.code, "const c = impure(");
      expect(result.code).not.toContain("const c = () => impure(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("promotes namespace import of class with nested member call (ns.Utils.merge())", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-ns-nested-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export class NSUtils { static merge(...inputs: unknown[]): string { return String(inputs); } static format(...inputs: unknown[]): string { return String(inputs); } }\n/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import * as ns from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const a = ns.NSUtils.merge("base", size.value > 50 && "big");
  const b = ns.NSUtils.format("base", size.value > 50 && "big");
  const c = ns.cn("base", size.value > 50 && "big");
  const d = ns["cn"]("base", size.value > 50 && "big");
  return <div class={a} data-b={b} data-c={c} data-d={d} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => ns.NSUtils.merge(");
      expectFragment(result.code, "const b = () => ns.NSUtils.format(");
      expectFragment(result.code, "const c = () => ns.cn(");
      expectFragment(result.code, 'const d = () => ns["cn"](');
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not promote computed member access with variable key (ns[key]())", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-computed-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import * as ns from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  const key = "cn";
  const a = ns[key]("base", size.value > 50 && "big");
  const b = ns[\`cn\`]("base", size.value > 50 && "big");
  return <div class={a} data-b={b} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // Computed member access with a variable key can't be statically resolved
      expectFragment(result.code, "const a = ns[key](");
      expect(result.code).not.toContain("const a = () => ns[key](");
      // Template literal key is also not statically resolved
      expectFragment(result.code, "const b = ns[`cn`](");
      expect(result.code).not.toContain("const b = () => ns[`cn`](");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("workarounds: manual getter and computed for unsupported patterns", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-workarounds-"),
    );
    fs.mkdirSync(path.join(tmpDir, "lib"));
    fs.writeFileSync(
      path.join(tmpDir, "lib", "utils.ts"),
      `/** @sinwan-pure */ export function cn(...inputs: unknown[]): string { return String(inputs); }\n/** @sinwan-pure */ export const helpers = { merge: (...inputs: unknown[]): string => String(inputs) };\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal, computed } from "sinwan/reactivity";
import { cn, helpers } from "../lib/utils";
import * as ns from "../lib/utils";
export const App = cc(() => {
  const size = signal(30);
  // Auto-promoted — static import + @sinwan-pure
  const a = cn("base", size.value > 50 && "big");
  // Auto-promoted — namespace import + direct member access
  const b = ns.cn("base", size.value > 50 && "big");
  // Auto-promoted — string literal key
  const c = ns["cn"]("base", size.value > 50 && "big");
  // Auto-promoted — object member call
  const d = helpers.merge("base", size.value > 50 && "big");
  // Manual getter — for computed member access with variable key
  const e = () => {
    const key = "cn";
    return ns[key]("base", size.value > 50 && "big");
  };
  // computed() — memoized, re-evaluates only when size.value changes
  const f = computed(() => ns.cn("base", size.value > 50 && "big"));
  return <div class={a} data-b={b} data-c={c} data-d={d} data-e={e} data-f={f} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // Auto-promoted cases
      expectFragment(result.code, "const a = () => cn(");
      expectFragment(result.code, "const b = () => ns.cn(");
      expectFragment(result.code, 'const c = () => ns["cn"](');
      expectFragment(result.code, "const d = () => helpers.merge(");
      // Manual getter — preserved as-is (not rewritten by compiler)
      expectFragment(result.code, "const e = () =>");
      // computed() — preserved as-is (already a getter)
      expectFragment(result.code, "const f = computed(() => ns.cn(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves @sinwan-pure via conditional exports and root index fallback", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-cond-"));
    // Package with conditional exports
    const nmDir1 = path.join(tmpDir, "node_modules", "cond-pkg");
    fs.mkdirSync(nmDir1, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir1, "package.json"),
      JSON.stringify({
        name: "cond-pkg",
        exports: {
          ".": {
            import: "./src/index.mts",
            default: "./dist/index.js",
          },
        },
      }) + "\n",
    );
    fs.mkdirSync(path.join(nmDir1, "src"));
    fs.writeFileSync(
      path.join(nmDir1, "src", "index.mts"),
      `/** @sinwan-pure */ export function condMerge(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    // Package with only root index (no main/exports)
    const nmDir2 = path.join(tmpDir, "node_modules", "root-index-pkg");
    fs.mkdirSync(nmDir2, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir2, "package.json"),
      `{"name":"root-index-pkg"}\n`,
    );
    fs.writeFileSync(
      path.join(nmDir2, "index.ts"),
      `/** @sinwan-pure */ export function rootMerge(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    // Package with subpath but no exports — falls back to src/ then dist/
    const nmDir3 = path.join(tmpDir, "node_modules", "subpath-pkg");
    fs.mkdirSync(nmDir3, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir3, "package.json"),
      `{"name":"subpath-pkg","main":"./dist/index.js"}\n`,
    );
    fs.mkdirSync(path.join(nmDir3, "src"));
    fs.writeFileSync(
      path.join(nmDir3, "src", "helper.ts"),
      `/** @sinwan-pure */ export function subHelper(...inputs: unknown[]): string { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { condMerge } from "cond-pkg";
import { rootMerge } from "root-index-pkg";
import { subHelper } from "subpath-pkg/helper";
export const App = cc(() => {
  const size = signal(30);
  const a = condMerge("base", size.value > 50 && "big");
  const b = rootMerge("base", size.value > 50 && "big");
  const c = subHelper("base", size.value > 50 && "big");
  return <div class={a} data-b={b} data-c={c} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      expectFragment(result.code, "const a = () => condMerge(");
      expectFragment(result.code, "const b = () => rootMerge(");
      expectFragment(result.code, "const c = () => subHelper(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("resolves @sinwan-pure via plugin resolveImport callback for bare specifiers", () => {
    const tmpDir = fs.mkdtempSync(path.join(import.meta.dir, "tmp-pure-cb-"));
    const nmDir = path.join(tmpDir, "node_modules", "cb-pkg");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir, "package.json"),
      `{"name":"cb-pkg","main":"./index.js"}\n`,
    );
    fs.writeFileSync(
      path.join(nmDir, "index.js"),
      `/** @sinwan-pure */ export function cbHelper(...inputs) { return String(inputs); }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { cbHelper } from "cb-pkg";
export const App = cc(() => {
  const size = signal(30);
  const handleClass = cbHelper("base", size.value > 50 && "big");
  return <div class={handleClass} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        {
          derivedLocals: true,
          hoist: false,
          resolveImport: (source, _fromFile) => {
            if (source === "cb-pkg") {
              return path.join(nmDir, "index.js");
            }
            return null;
          },
        },
      );
      expectFragment(result.code, "const handleClass = () => cbHelper(");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("handles broken packages: missing package.json, invalid main, unresolvable subpaths", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(import.meta.dir, "tmp-pure-broken-"),
    );
    // Package with no package.json
    const nmDir1 = path.join(tmpDir, "node_modules", "no-pkg-json");
    fs.mkdirSync(nmDir1, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir1, "index.ts"),
      `/** @sinwan-pure */ export function noPkgHelper() { return ""; }\n`,
    );
    // Package with invalid JSON in package.json
    const nmDir2 = path.join(tmpDir, "node_modules", "bad-json");
    fs.mkdirSync(nmDir2, { recursive: true });
    fs.writeFileSync(path.join(nmDir2, "package.json"), `{invalid json!!!\n`);
    fs.writeFileSync(
      path.join(nmDir2, "index.ts"),
      `/** @sinwan-pure */ export function badJsonHelper() { return ""; }\n`,
    );
    // Package with main pointing to non-existent file, but src/ has it
    const nmDir3 = path.join(tmpDir, "node_modules", "wrong-main");
    fs.mkdirSync(nmDir3, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir3, "package.json"),
      `{"name":"wrong-main","main":"./nonexistent.js"}\n`,
    );
    fs.mkdirSync(path.join(nmDir3, "src"));
    fs.writeFileSync(
      path.join(nmDir3, "src", "index.ts"),
      `/** @sinwan-pure */ export function wrongMainHelper() { return ""; }\n`,
    );
    // Package with subpath that doesn't exist anywhere
    const nmDir4 = path.join(tmpDir, "node_modules", "missing-sub");
    fs.mkdirSync(nmDir4, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir4, "package.json"),
      `{"name":"missing-sub","main":"./index.js"}\n`,
    );
    fs.writeFileSync(
      path.join(nmDir4, "index.js"),
      `export function existing() { return ""; }\n`,
    );
    // Package with conditional exports pointing to non-existent files
    const nmDir5 = path.join(tmpDir, "node_modules", "cond-missing");
    fs.mkdirSync(nmDir5, { recursive: true });
    fs.writeFileSync(
      path.join(nmDir5, "package.json"),
      JSON.stringify({
        name: "cond-missing",
        exports: {
          ".": {
            import: "./nonexistent.mjs",
            default: "./also-nonexistent.js",
          },
        },
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(nmDir5, "index.ts"),
      `/** @sinwan-pure */ export function condMissingHelper() { return ""; }\n`,
    );
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    const componentPath = path.join(srcDir, "comp.tsx");
    fs.writeFileSync(
      componentPath,
      `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
import { noPkgHelper } from "no-pkg-json";
import { badJsonHelper } from "bad-json";
import { wrongMainHelper } from "wrong-main";
import { missing } from "missing-sub/nonexistent";
import { condMissingHelper } from "cond-missing";
export const App = cc(() => {
  const size = signal(30);
  const a = noPkgHelper();
  const b = badJsonHelper();
  const c = wrongMainHelper();
  const d = missing();
  const e = condMissingHelper();
  return <div class={a} data-b={b} data-c={c} data-d={d} data-e={e} />;
});
`,
    );
    try {
      const result = transformJSX(
        fs.readFileSync(componentPath, "utf-8"),
        componentPath,
        { derivedLocals: true, hoist: false },
      );
      // no-pkg-json: no package.json, so resolvePackageEntry returns null,
      // but tryResolveBare walks up and finds the dir. Without package.json,
      // resolvePackageEntry fails. So noPkgHelper should NOT be promoted.
      expectFragment(result.code, "const a = noPkgHelper()");
      // bad-json: invalid package.json, same issue
      expectFragment(result.code, "const b = badJsonHelper()");
      // wrong-main: main points to nonexistent, but exports field is absent,
      // so falls through to root index. No root index exists, so not promoted.
      // Actually, src/index.ts exists but we only check root index, not src/.
      // So wrongMainHelper should NOT be promoted via main field.
      // But wait — we check "source", "module", "main", "types" fields.
      // main is "./nonexistent.js" which doesn't exist. No other fields.
      // Then root index — no index at root. So not promoted.
      expectFragment(result.code, "const c = wrongMainHelper()");
      // missing-sub/nonexistent: subpath doesn't exist anywhere
      expectFragment(result.code, "const d = missing()");
      // cond-missing: conditional exports point to non-existent files,
      // but root index.ts exists, so it falls through to root index
      expectFragment(result.code, "const e = () => condMissingHelper()");
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  it("does not defer side effects, hook initialization, writes or TDZ reads", () => {
    const code = compile(`const count = signal(0);
      const api = useApi(); const a = save(count.value); const b = count.value++;
      const c = new Thing(count.value); const d = (consume(), count.value);
      const object = count.value; object.name = "changed";
      const early = later.value; const later = signal(1);
      return <div>{a}{b}{c}{d}{object}{early}{api.value}</div>;`);
    expectFragment(code, "const api = useApi();");
    expectFragment(code, "const a = save(count.value);");
    expectFragment(code, "const b = count.value++;");
    expectFragment(code, "const c = new Thing(count.value);");
    expectFragment(code, "const d = (consume(), count.value);");
    expectFragment(code, "const object = count.value;");
    expectFragment(code, "const early = later.value;");
  });

  it("does not promote module, helper, event, or render-callback locals", () => {
    const code = transformJSX(
      `import { cc } from "sinwan/component";
      const global = source.value;
      function helper() { const local = source.value; return local; }
      export const App = cc(() => <button onClick={() => { const clicked = source.value; consume(clicked); }}>
        {items.map(() => { const item = source.value; return <i>{item}</i>; })}
      </button>);`,
      "derived.tsx",
      { hoist: false, derivedLocals: true },
    ).code;
    for (const name of ["global", "local", "clicked", "item"]) {
      expectFragment(code, `const ${name} = source.value;`);
    }
  });

  it("is on by default, can be turned off, and is idempotent with and without template hoisting", () => {
    const input = `import { cc } from "sinwan/component";
      export const App = cc(() => { const open = source.value > 0; return <div title={open}>{open}</div>; });`;
    expect(transformJSX(input, "derived.tsx", { hoist: false }).code).toContain(
      "const open = () => source.value > 0;",
    );
    expect(transformJSX(input, "derived.tsx", { hoist: false, derivedLocals: false }).code).toContain(
      "const open = source.value > 0;",
    );
    for (const hoist of [false, true]) {
      for (const explicitBindings of [false, true]) {
        const options = { hoist, explicitBindings, derivedLocals: true };
        const first = transformJSX(input, "derived.tsx", options).code;
        const second = transformJSX(first, "derived.tsx", options).code;
        expect(second).toBe(first);
      }
    }
  });

  it("promotes live props, useState getters, coercions and typed expressions", () => {
    const input = `import { cc } from "sinwan/component";
      import { useState } from "sinwan/react";
      export const App = cc(({ active }) => {
        const [count] = useState(0);
        const positive = count() > 0;
        const enabled = active && positive;
        const propOnly = active;
        const text = String(count());
        const number = Number(count());
        const bool = Boolean(count());
        const typed = (source.value as number) satisfies number;
        return <div title={enabled} data-active={propOnly}>{positive}{text}{number}{bool}{typed}</div>;
      });`;
    const options = { derivedLocals: true, hoist: false };
    const code = transformJSX(input, "derived.tsx", options).code;
    expectFragment(code, "const positive = () => count() > 0;");
    expectFragment(code, "const enabled = () => props.active && positive();");
    expectFragment(code, "title={() => enabled()}");
    expectFragment(code, "data-active={() => propOnly()}");
    expectFragment(code, "const text = () => String(count());");
    expectFragment(code, "const number = () => Number(count());");
    expectFragment(code, "const bool = () => Boolean(count());");
    expectFragment(code, 
      "const typed = () => source.value as number satisfies number;",
    );
    expect(transformJSX(code, "derived.tsx", options).code).toBe(code);
  });

  it("warns about disabled promotion and setup if reads only in development", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const input = `import { cc } from "sinwan/component";
      export const App = cc(() => {
        const value = source.value;
        const open = value > 0;
        if (open) consume(value);
        return <div>{open}</div>;
      });`;
    try {
      transformJSX(input, "warn.tsx", { hoist: false, derivedLocals: false });
      expect(warn).not.toHaveBeenCalled();
      transformJSX(input, "warn.tsx", { hoist: false, dev: true, derivedLocals: false });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'derived local "open" snapshots',
      );
      warn.mockClear();
      const code = transformJSX(input, "warn.tsx", {
        hoist: false,
        dev: true,
        derivedLocals: true,
      }).code;
      expectFragment(code, "if (open())");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        "setup if is read once",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps mutable captures, type queries, method receivers and unknown getters eager", () => {
    const code = compile(`let index = 0;
      const picked = panels.value[index];
      const typed = source.value; type Value = typeof typed;
      const list = source.value; list.push(1);
      const local = () => source.value;
      const called = local();
      const method = api.read();
      const bool = Boolean(...args);
      const unused = source.value;
      return <div>{picked}{typed}{list}{called}{method}{bool}</div>;`);
    for (const fragment of [
      "picked = panels.value[index]",
      "typed = () => source.value",
      "list = source.value",
      "called = () => local()",
      "method = api.read()",
      "bool = Boolean(...args)",
      "unused = source.value",
    ]) {
      expectFragment(code, `const ${fragment};`);
    }
  });

  it("preserves lexical identities across blocks, parameters, property keys and cc aliases", () => {
    const code = transformJSX(
      `import { cc as component } from "sinwan/component";
      export const App = component(() => {
        const value = source.value;
        { const value = 3; consume(value); }
        const handler = (value) => consume(value);
        return <Child value={value} callback={handler} data={{ value }} />;
      });`,
      "derived.tsx",
      { hoist: false, derivedLocals: true },
    ).code;
    expectFragment(code, "const value = () => source.value;");
    expectFragment(code, "const value = 3;");
    expectFragment(code, "consume(value);");
    expectFragment(code, "value={() => value()}");
    expectFragment(code, "value: value()");
  });

  it("leaves component tags, asserted write targets and direct eval scopes unchanged", () => {
    const code = compile(`const Widget = registry.value;
      const object = source.value; object!.name = "changed";
      return <Widget object={object} />;`);
    expectFragment(code, "const Widget = registry.value;");
    expectFragment(code, "const object = source.value;");
    const evaluated = compile(
      `const value = source.value; eval("consume(value)"); return <div>{value}</div>;`,
    );
    expect(evaluated).toContain("const value = source.value;");
  });

  it("does not confuse shadowed factories or nested helper bindings with component setup", () => {
    const shadowed = transformJSX(
      `import { cc } from "sinwan/component";
      function factory(cc) { return cc(() => { const value = source.value; return <div>{value}</div>; }); }
      export { factory };`,
      "derived.tsx",
      { hoist: false, derivedLocals: true },
    ).code;
    expect(shadowed).toContain("const value = source.value;");
    const code = compile(`const value = source.value;
      function helper() { const source = () => 1; return source; }
      return <div>{value}</div>;`);
    expectFragment(code, "const value = () => source.value;");
    expectFragment(code, "{() => value()}");
  });

  it("honors declaration and initializer snapshot pragmas", () => {
    const code = compile(`const count = signal(0);
      /* sinwan-snapshot */ const once = count.value;
      const initial = /* sinwan-snapshot */ count.value;
      const live = count.value;
      return <div>{once}{initial}{live}</div>;`);
    expectFragment(code, "const once = count.value;");
    expectFragment(code, "const initial = /* sinwan-snapshot */count.value;");
    expectFragment(code, "const live = () => count.value;");
  });
});

describe("transformJSX", () => {
  it("hoists a fully static element", () => {
    const code = `const Card = () => <div class="card"><p>Hello</p></div>;`;
    const result = transformJSX(code, "test.tsx");

    expectFragment(result.code, "const _$tmpl_0");
    expectFragment(result.code, 
      'html: "<div class=\\"card\\"><p>Hello</p></div>"',
    );
    expectFragment(result.code, "_$createTemplate(_$tmpl_0");
    expectFragment(result.code, 
      'import { _$createTemplate } from "sinwan/renderer/web"',
    );
  });

  it("emits HTML value for input defaultValue so the field shows its default", () => {
    const code = `const Form = () => <input name="endpoint" defaultValue="/api/hello" placeholder="/api/hello" />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'html: "<input name=\\"endpoint\\" value=\\"/api/hello\\" placeholder=\\"/api/hello\\" />"',
    );
    expect(result.code).not.toContain("defaultValue");
  });

  it("emits HTML checked for defaultChecked", () => {
    const code = `const Box = () => <input type="checkbox" defaultChecked />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'html: "<input type=\\"checkbox\\" checked />"',
    );
    expect(result.code).not.toContain("defaultChecked");
  });

  it("emits HTML for in place of label htmlFor", () => {
    const code = `const F = (p: { id: string }) => <div><label htmlFor="email">Email</label><label htmlFor={p.id}>Name</label></div>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code,
      'html: "<div><label for=\\"email\\">Email</label><label for=\\"\\">Name</label></div>"',
    );
    expectFragment(result.code, '{ path: [1], type: "attr", name: "htmlFor" }');
  });

  it("emits textarea defaultValue as text content", () => {
    const code = `const Note = () => <textarea defaultValue="hello" />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<textarea>hello</textarea>"');
    expect(result.code).not.toContain("defaultValue");
  });

  it("maps dynamic defaultValue slots to the HTML value attribute", () => {
    const code = `const Field = ({ v }) => <input defaultValue={v} />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<input value=\\"\\" />"');
    expectFragment(result.code, 'name: "defaultValue"');
  });

  it("does not hoist select with defaultValue so the enhancer can select options", () => {
    const code = `const Field = () => (
      <select defaultValue="b">
        <option value="a">A</option>
        <option value="b">B</option>
      </select>
    );`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<select");
    expectFragment(result.code, "defaultValue");
  });

  it("does not hoist select with a controlled value", () => {
    const code = `const Field = ({ v }) => <select value={v}><option value="a">A</option></select>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<select");
  });

  it("slots nested select defaults through jsx while hoisting the shell", () => {
    const code = `const Form = () => (
      <div>
        <select defaultValue="b">
          <option value="b">B</option>
        </select>
      </div>
    );`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<div></div>"');
    expectFragment(result.code, "<select defaultValue");
  });

  it("does not hoist a dynamic textarea defaultValue (the enhancer writes it as content)", () => {
    const code = `const Note = ({ v }) => <textarea defaultValue={v} />;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<textarea");
  });

  it("does not hoist a controlled textarea value", () => {
    const code = `const Note = ({ v }) => <textarea value={v} />;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<textarea");
  });

  it("slots option selected through jsx so the enhancer still rejects it", () => {
    const code = `const Field = () => (
      <select>
        <option selected value="a">A</option>
      </select>
    );`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<select></select>"');
    expectFragment(result.code, "<option selected");
  });

  it("does not hoist form with a function action", () => {
    const code = `const Page = ({ save }) => <form action={save}><button type="submit">Go</button></form>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<form");
  });

  it("does not hoist form with a spread and a function action", () => {
    const code = `const Page = ({ save, rest }) => <form {...rest} action={save}><button type="submit">Go</button></form>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "action={save}");
  });

  it("hoists a form with no action", () => {
    const code = `const Page = () => <form method="post"><button type="submit">Go</button></form>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'method=\\"post\\"');
  });

  it("hoists form with a string action", () => {
    const code = `const Page = () => <form action="/save"><button type="submit">Go</button></form>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'action=\\"/save\\"');
  });

  it("does not hoist input or button with a function formAction", () => {
    const input = transformJSX(
      `const Field = ({ save }) => <input type="submit" formAction={save} />;`,
      "test.tsx",
    );
    expect(input.code).not.toContain("_$createTemplate");
    expect(input.code).toContain("formAction");

    const button = transformJSX(
      `const Field = ({ save }) => <button type="submit" formAction={save}>Go</button>;`,
      "test.tsx",
    );
    expect(button.code).not.toContain("_$createTemplate");
    expect(button.code).toContain("formAction");
  });

  describe("live form actions", () => {
    const HEAD = `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
const url = signal("/a");
`;
    const bindImports = (code: string) =>
      code.match(/import\s*\{[^}]*_\$bindAttr[^}]*\}\s*from\s*"sinwan\/renderer\/web"/g) ?? [];

    for (const explicitBindings of [false, true]) {
      for (const hoist of [false, true]) {
        const options = { explicitBindings, hoist };
        const mode = `explicitBindings: ${explicitBindings}, hoist: ${hoist}`;

        it(`marks a live action as a read (${mode})`, () => {
          const { code } = transformJSX(
            `${HEAD}export const Page = cc(() => <main><form action={url.value}><p>x</p></form></main>);`,
            "test.tsx",
            options,
          );
          expectFragment(code, '_$bindAttr("action", () => url.value)');
          expect(bindImports(code)).toHaveLength(1);
        });

        it(`marks a live formAction as a read (${mode})`, () => {
          const { code } = transformJSX(
            `${HEAD}export const Page = cc((props) => <p><button formAction={props.send}>Go</button><input formAction={url.value} /></p>);`,
            "test.tsx",
            options,
          );
          expectFragment(code, '_$bindAttr("formAction", () => _$unwrap(props).send)');
          expectFragment(code, '_$bindAttr("formAction", () => url.value)');
          expect(bindImports(code)).toHaveLength(1);
        });
      }
    }

    it("leaves functions, signals and other attributes as they were", () => {
      const { code } = transformJSX(
        `${HEAD}const save = (data) => {};
export const Page = cc(() => <><form action={save} /><form action={() => save()} /><form action={url} /><Send action={url.value} /><a href={url.value}>x</a></>);`,
        "test.tsx",
        { hoist: false },
      );
      expect(code).not.toContain("_$bindAttr");
      expectFragment(code, "action={() => save()}");
      expectFragment(code, "<Send action={() => url.value}");
    });

    it("does not mark or import twice when its output is compiled again", () => {
      const once = transformJSX(
        `${HEAD}export const Page = cc(() => <form action={url.value} />);`,
        "test.tsx",
      ).code;
      const twice = transformJSX(once, "test.tsx").code;
      expect(twice.match(/_\$bindAttr\(/g)).toHaveLength(1);
      expect(bindImports(twice)).toHaveLength(1);
    });
  });

  it("hoists input and button with a string formAction", () => {
    const input = transformJSX(
      `const Field = () => <input type="submit" formAction="/save" />;`,
      "test.tsx",
    );
    expect(input.code).toContain("_$createTemplate");
    expect(input.code).toContain("formAction");

    const button = transformJSX(
      `const Field = () => <button type="submit" formAction="/save">Go</button>;`,
      "test.tsx",
    );
    expect(button.code).toContain("_$createTemplate");
    expect(button.code).toContain("formAction");
  });

  it("does not hoist progress with a dynamic value", () => {
    const code = `const Bar = ({ n }) => <progress value={n} />;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<progress");
  });

  it("hoists progress with a static value", () => {
    const code = `const Bar = () => <progress value="0.5" />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'html: "<progress value=\\"0.5\\"></progress>"',
    );
  });

  it("does not hoist link, meta, and title that must move into document.head", () => {
    const link = transformJSX(
      `const Head = () => <link rel="icon" href="/favicon.ico" />;`,
      "test.tsx",
    );
    expect(link.code).not.toContain("_$createTemplate");
    expect(link.code).toContain("<link");

    const meta = transformJSX(
      `const Head = () => <meta name="description" content="hi" />;`,
      "test.tsx",
    );
    expect(meta.code).not.toContain("_$createTemplate");

    const title = transformJSX(
      `const Head = () => <title>Doc</title>;`,
      "test.tsx",
    );
    expect(title.code).not.toContain("_$createTemplate");
    expect(title.code).toContain("<title>");
  });

  it("slots nested title through jsx while hoisting the shell", () => {
    const code = `const Page = () => <div><title>Doc</title><p>body</p></div>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<div><!--s:0--><p>body</p></div>"');
    expectFragment(result.code, "<title>Doc</title>");
  });

  it("hoists link, meta, and title with itemProp as body microdata", () => {
    const link = transformJSX(
      `const Item = () => <link itemProp="url" href="https://example.com" />;`,
      "test.tsx",
    );
    expect(link.code).toContain("_$createTemplate");
    expect(link.code).toContain("itemProp");

    const meta = transformJSX(
      `const Item = () => <meta itemProp="name" content="Ada" />;`,
      "test.tsx",
    );
    expect(meta.code).toContain("_$createTemplate");

    const title = transformJSX(
      `const Item = () => <title itemProp="name">Ada</title>;`,
      "test.tsx",
    );
    expect(title.code).toContain("_$createTemplate");
  });

  it("does not hoist stylesheet-style or async script special cases", () => {
    const style = transformJSX(
      `const Head = () => <style href="/app.css" precedence="default">{".x{}"}</style>;`,
      "test.tsx",
    );
    expect(style.code).not.toContain("_$createTemplate");
    expect(style.code).toContain("<style");

    const script = transformJSX(
      `const Head = () => <script async src="/app.js" />;`,
      "test.tsx",
    );
    expect(script.code).not.toContain("_$createTemplate");
    expect(script.code).toContain("<script");
  });

  it("hoists style and script when they do not need the enhancer", () => {
    const styleHref = transformJSX(
      `const Head = () => <style href="/app.css">{".x{}"}</style>;`,
      "test.tsx",
    );
    expect(styleHref.code).toContain("_$createTemplate");

    const stylePrec = transformJSX(
      `const Head = () => <style precedence="default">{".x{}"}</style>;`,
      "test.tsx",
    );
    expect(stylePrec.code).toContain("_$createTemplate");

    const scriptSrc = transformJSX(
      `const Head = () => <script src="/app.js" />;`,
      "test.tsx",
    );
    expect(scriptSrc.code).toContain("_$createTemplate");

    const scriptAsync = transformJSX(
      `const Head = () => <script async />;`,
      "test.tsx",
    );
    expect(scriptAsync.code).toContain("_$createTemplate");
  });

  it("treats namespaced attributes as non-matching when checking enhancer props", () => {
    const code = `const Head = () => <title xml:lang="en">Doc</title>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<title");
  });

  it("does not hoist title with a spread even when itemProp is absent", () => {
    const code = `const Head = (props) => <title {...props}>Doc</title>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<title");
  });

  it("handles sole dynamic children via parent path fill", () => {
    const code = `const Card = ({ title }) => <div class="card"><h1>{title}</h1></div>;`;
    const result = transformJSX(code, "test.tsx");

    expect(result.code).not.toContain("<!--s:0-->");
    expectFragment(result.code, 'html: "<div class=\\"card\\"><h1></h1></div>"');
    expectFragment(result.code, 
      'slots: [{\n    path: [0],\n    type: "child"\n  }]',
    );
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [title])");
  });

  it("leaves component calls untouched", () => {
    const code = `const App = () => <Card title="hello" />;`;
    const result = transformJSX(code, "test.tsx");

    // Card is capitalized, so it should NOT be compiled as a template
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<Card");
  });

  it("hoists native roots inside For children callbacks", () => {
    const code = `const List = ({ items }) => (
      <For each={items}>
        {(row) => <tr class={row.cls}><td>{row.id}</td></tr>}
      </For>
    );`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, "<tr");
    expect(result.code).toMatch(/html:\s*"<tr/);
    // Dynamic class/on* should not emit empty HTML placeholders on every clone.
    expect(result.code).not.toMatch(/html:\s*"<tr class=\\"\\"/);
  });

  it("omits empty on* placeholders from hoisted event slots", () => {
    const code = `const Btn = () => <button onClick={() => {}}>Go</button>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expect(result.code).toMatch(/html:\s*"<button>/);
    expect(result.code).not.toMatch(/onclick=\\"\\"/);
    expectFragment(result.code, 'type: "event"');
  });

  it("does not double-hoist structural children of a hoisted parent", () => {
    const code = `const Card = () => <div class="card"><span class="inner">Hi</span></div>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0");
    expect(result.code).not.toContain("_$tmpl_1");
    expectFragment(result.code, 
      'html: "<div class=\\"card\\"><span class=\\"inner\\">Hi</span></div>"',
    );
  });

  it("preserves code with no JSX", () => {
    const code = `const x = 1 + 2;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).toBe("const x = 1 + 2;");
  });

  it("skips hoisting for elements with spread attributes", () => {
    const code = `const Card = (props) => <div {...props}><p>Hello</p></div>;`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "<div");
    expectFragment(result.code, "{...props}");
  });

  it("hoists elements with ref into template with ref slot", () => {
    const code = `const Input = () => <input ref={(el) => el?.focus()} />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    // The ref expression should be passed as a dynamic
    expectFragment(result.code, "focus");
    // The template should have a ref slot
    expectFragment(result.code, 'type: "ref"');
  });

  it("hoists elements with object ref into template with ref slot", () => {
    const code = `const Input = () => { const r = { current: null }; return <input ref={r} />; };`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'type: "ref"');
  });

  it("hoists elements with ref + dynamic attr into template with both slot types", () => {
    const code = `const Input = ({ placeholder }) => <input ref={(el) => el?.focus()} placeholder={placeholder} />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'type: "ref"');
    expectFragment(result.code, 'type: "attr"');
  });

  it("hoists elements with ref + event handler into template with both slot types", () => {
    const code = `const Input = () => <input ref={(el) => el?.focus()} onclick={() => console.log("click")} />;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'type: "ref"');
    expectFragment(result.code, 'type: "event"');
  });

  it("hoists nested elements with ref with correct path", () => {
    const code = `const Form = () => <form><input ref={(el) => el?.focus()} /></form>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
    expectFragment(result.code, 'type: "ref"');
    // The input is at child index 0 of the form (root)
    expectFragment(result.code, "path: [0]");
  });

  it("ignores whitespace JSXText when computing child paths", () => {
    const code = `const Card = ({ title }) => (
      <div>
        <h1>{title}</h1>
      </div>
    );`;
    const result = transformJSX(code, "test.tsx");
    // Sole dynamic under <h1> uses parent-fill (no comment); h1 is child 0 of div.
    expect(result.code).not.toContain("<!--s:0-->");
    expectFragment(result.code, 'html: "<div><h1></h1></div>"');
    expectFragment(result.code, 
      'slots: [{\n    path: [0],\n    type: "child"\n  }]',
    );
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [title])");
  });

  it("hoists the static shell with a component child slot", () => {
    const code = `const App = () => (
      <div>
        <Card title="hello" />
        <p>static</p>
      </div>
    );`;
    const result = transformJSX(code, "test.tsx");
    // The static <div> shell and <p> are hoisted; <Card> becomes a child slot.
    expectFragment(result.code, "const _$tmpl_0");
    expectFragment(result.code, "<!--s:0-->");
    expectFragment(result.code, 'html: "<div><!--s:0--><p>static</p></div>"');
    expectFragment(result.code, 
      'slots: [{\n    path: [0],\n    type: "child"\n  }]',
    );
    expectFragment(result.code, 
      '_$createTemplate(_$tmpl_0, [<Card title="hello" />])',
    );
  });

  it("hoists mixed tree with a reactive prop on the component child", () => {
    const code = `
      import { createMutable } from "sinway";
      import { cc } from "sinwan/component";
      const Card = cc(({ title }) => <p>{title}</p>);
      const App = () => {
        const state = createMutable({ name: "x" });
        return (
          <div>
            <Card title={state.name} />
            <p>static</p>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    // Static shell is hoisted; the reactive prop read stays wrapped.
    expectFragment(result.code, "<!--s:0-->");
    expectFragment(result.code, 'html: "<div><!--s:0--><p>static</p></div>"');
    // The component JSX is emitted as a dynamic, with state.name wrapped.
    expectFragment(result.code, "<Card title={() => state.name} />");
  });

  it("hoists mixed tree with multiple component and native children", () => {
    const code = `const App = () => (
      <section>
        <Header />
        <p>intro</p>
        <Footer />
      </section>
    );`;
    const result = transformJSX(code, "test.tsx");
    // Two component child slots + one static <p> in the hoisted shell.
    expectFragment(result.code, "<!--s:0-->");
    expectFragment(result.code, "<!--s:1-->");
    expectFragment(result.code, 
      'html: "<section><!--s:0--><p>intro</p><!--s:1--></section>"',
    );
    expectFragment(result.code, 
      'slots: [{\n    path: [0],\n    type: "child"\n  }, {\n    path: [2],\n    type: "child"\n  }]',
    );
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [<Header />, <Footer />])",
    );
  });

  it("hoists a component as the only child of a native element", () => {
    const code = `const App = () => <main><Card /></main>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<main></main>"');
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [<Card />])");
  });

  it("does not warn for an intentional hoist skip (a spread) in dev mode", () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: string) => warnings.push(msg);
    try {
      // Spread attributes skip hoisting on purpose: no SW112 (1.5.1).
      const code = `const Card = (props) => <div {...props}><p>Hello</p></div>;`;
      transformJSX(code, "test.tsx", { dev: true });
      expect(warnings).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("does not warn when dev mode is off", () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: string) => warnings.push(msg);
    try {
      const code = `const Card = (props) => <div {...props}><p>Hello</p></div>;`;
      transformJSX(code, "test.tsx");
      expect(warnings.length).toBe(0);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("wraps createMutable property reads in JSX children", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ name: "" });
        return <p>Hello, {state.name}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => state.name])",
    );
  });

  it("wraps signal.value reads in JSX children", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return <p>{count.value}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => count.value])",
    );
  });

  it("wraps useState getter calls in JSX children", () => {
    const code = `
      import { useState } from "sinwan/react";
      const App = () => {
        const [count] = useState(0);
        return <p>{count()}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => count()])",
    );
  });

  it("wraps derived reactive expressions", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ count: 0 });
        return <p>{state.count + 1}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => state.count + 1])",
    );
  });

  it("does not wrap plain identifiers or constants", () => {
    const code = `
      const App = ({ title }) => <p>{title}</p>;
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => title");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [title])");
  });

  it("does not double-wrap event handlers", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ count: 0 });
        return <button onclick={() => state.count++}>click</button>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => state.count++])",
    );
    expect(result.code).not.toContain("() => () => state.count++");
  });

  it("wraps calls to local functions that read reactive state", () => {
    const code = `
      import { useState } from "sinwan/react";
      const App = () => {
        const [tasks] = useState([{ status: "Done" }]);
        const getStats = () => tasks().filter(t => t.status === "Done").length;
        return <strong>{getStats()}</strong>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => getStats()])",
    );
  });

  it("does not wrap calls to local functions with no reactive reads", () => {
    const code = `
      const App = () => {
        const greet = () => "hello";
        return <p>{greet()}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => greet()");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [greet()])");
  });

  it("wraps local helpers whose only reactive read is inside a filter callback", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const query = signal("");
        const items = ["alpha", "beta"];
        const filtered = () => items.filter((row) => row.includes(query.value));
        return <For each={filtered()}>{(item) => <div>{item}</div>}</For>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "each={() => filtered()}");
  });

  it("wraps IIFE children that read a signal", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const query = signal("hi");
        return <p>{(() => query.value)()}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => (() => query.value)()");
  });

  it("does not wrap a factory that returns an event handler", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const query = signal("");
        const make = () => () => {
          query.value = "";
        };
        return <button onclick={make()}>clear</button>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "make()");
    expect(result.code).not.toContain("() => make()");
  });

  it("unwraps prop roots inside map callbacks when wrapping For each", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const List = cc(({ users, label }) => {
        return (
          <For each={users.map((u) => ({ u, name: label.name, mark: <i />, bits: <></> }))}>
            {(row) => <div>{row.name}</div>}
          </For>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "each={() =>");
    expectFragment(result.code, "_$unwrap(props).users");
    expectFragment(result.code, "_$unwrap(props).label");
  });

  it("serializes static object styles into the HTML", () => {
    const code = `
      const Box = () => <div style={{ backgroundColor: "red", width: "100px", padding: 8 }} />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      // A number gets px (1.5.1); a bare 8 is ignored by browsers.
      'html: "<div style=\\"background-color:red;width:100px;padding:8px\\"></div>"',
    );
    expect(result.code).not.toContain('name: "style"');
  });

  it("serializes static string styles into the HTML", () => {
    const code = `
      const Box = () => <div style="background: red; width: 100px;" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'html: "<div style=\\"background: red; width: 100px;\\"></div>"',
    );
    expect(result.code).not.toContain('name: "style"');
  });

  it("keeps dynamic object styles as a runtime slot", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const Box = () => {
        const color = signal("red");
        return <div style={{ background: color.value }} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'style=\\"\\"');
    expectFragment(result.code, 'name: "style"');
  });

  it("does not serialize reactive template literal styles into the HTML", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const Box = () => {
        const color = signal("red");
        return <div style={\`color:\${color};\`} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<div style=\\"\\"></div>"');
    expectFragment(result.code, 'name: "style"');
    expectFragment(result.code, "slots: [{");
    expect(result.code).not.toContain('html: "<div style=\\"color:');
  });

  it("does not serialize non-reactive template literal styles into the HTML", () => {
    const code = `
      const Box = () => {
        const color = "red";
        return <div style={\`color:\${color};\`} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'html: "<div style=\\"\\"></div>"');
    expectFragment(result.code, 'name: "style"');
  });

  it("wraps reactive reads in JSX attributes", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return <div title={count.value} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => count.value])",
    );
  });

  it("wraps reactive template literal values", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const color = signal("red");
        return <div style={\`color:\${color.value}\`} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [() => ");
    expectFragment(result.code, "color.value");
  });

  it("wraps nested mutable member expressions", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ user: { name: "" } });
        return <p>{state.user.name}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => state.user.name])",
    );
  });

  it("wraps reactive object style values", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const color = signal("red");
        const width = signal(100);
        return <div style={{ color: color.value, width: width.value + "px" }} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      '_$createTemplate(_$tmpl_0, [() => ({\n    color: color.value,\n    width: width.value + "px"\n  })])',
    );
  });

  it("wraps reactive class object values", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const active = signal(false);
        return <div class={{ active: active.value }} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => ({\n    active: active.value\n  })])",
    );
  });

  it("wraps destructured mutable property values", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ user: { name: "Ada" } });
        const { user } = state;
        const { name } = user;
        return <p>{name}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [() => name])");
  });

  it("does not wrap reactive reads passed as component props", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ user: { name: "Ada" } });
        const { user } = state;
        return <Child user={user} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "user={user}");
    expect(result.code).not.toContain("user={() => user}");
  });

  it("wraps reactive reads passed as component children", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const checked = signal(true);
        return <Child>{checked.value}</Child>;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "<Child>{() => checked.value}</Child>");
  });

  it("wraps signal reads and ternaries as user-component children", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      import { Label } from "sinwan-ui";
      export const App = cc(() => {
        const checked = signal(true);
        return <Label>{checked.value ? "On" : "Off"}</Label>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, '{() => checked.value ? "On" : "Off"}');
  });

  it("does not emit bindText for user-component children with explicitBindings", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      import { Label } from "sinwan-ui";
      export const App = cc(() => {
        const checked = signal(true);
        return <Label>{checked.value ? <b>On</b> : "Off"}</Label>;
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "{() => checked.value ?");
    expect(result.code).not.toContain("_$bindText(() => checked.value");
  });

  it("does not double-wrap an explicit children getter", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      import { Label } from "sinwan-ui";
      export const App = cc(() => {
        const checked = signal(true);
        return <Label>{() => (checked.value ? "On" : "Off")}</Label>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => () =>");
    expectFragment(result.code, '{() => checked.value ? "On" : "Off"}');
  });

  it("wraps derived attributes on unknown imported components", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      import { Label } from "sinwan-ui";
      export const App = cc(() => {
        const id = signal("cb");
        return <Label htmlFor={id.value}>Name</Label>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "htmlFor={() => id.value}");
  });

  it("does not emit bindAttr for component props with explicitBindings", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      import { Label } from "sinwan-ui";
      export const App = cc(() => {
        const id = signal("cb");
        const items = signal(["a"]);
        return (
          <>
            <Label htmlFor={id.value}>Name</Label>
            <For each={items.value}>{(item) => <div>{item}</div>}</For>
            <Show when={id.value}>x</Show>
          </>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "htmlFor={() => id.value}");
    expectFragment(result.code, "each={() => items.value}");
    expectFragment(result.code, "when={() => id.value}");
    expect(result.code).not.toContain('_$bindAttr("htmlFor"');
    expect(result.code).not.toContain('_$bindAttr("each"');
    expect(result.code).not.toContain('_$bindAttr("when"');
  });

  it("does not wrap a non-null mutable object passed to an unknown component", () => {
    const code = `
      import { createMutable } from "sinway";
      const App = () => {
        const state = createMutable({ user: { name: "Ada" } });
        const { user } = state;
        return <Child user={user!} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "user={user!}");
    expect(result.code).not.toContain("user={() =>");
  });

  it("forwards a destructured prop as a live getter on an unknown component", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { Unknown } from "pkg";
      export const Child = cc(({ user }) => {
        return <Unknown user={user} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "user={() => _$unwrap(props).user}");
  });

  it("still wraps reactive reads in DOM element attributes", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return <div title={count.value} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => count.value");
  });

  it("wraps reactive prop reads in component JSX", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc((props) => {
        return <p>{props.user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    // props is a prop binding; member access on it must be unwrapped
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).user.name])",
    );
  });

  it("wraps reactive reads from destructured props", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ user }) => {
        return <p>{user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).user.name])",
    );
  });

  it("wraps reactive signal prop reads", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ count }) => {
        return <p>{count.value}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).count.value])",
    );
  });

  it("forwards nested component props as live getters", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ user }) => {
        return <GrandChild user={user} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "user={() => _$unwrap(props).user}");
  });

  it("wraps prop reads in DOM element attributes", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ count }) => {
        return <div title={count.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => _$unwrap(props).count.value");
  });

  it("does not wrap static string props in component JSX", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      const App = () => <Child title="Hello" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [props.title])");
    expect(result.code).not.toContain("() => props.title");
  });

  it("does not wrap static numeric props in component JSX", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ count }) => {
        return <p>{count}</p>;
      });
      const App = () => <Child count={5} />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [props.count])");
    expect(result.code).not.toContain("() => props.count");
  });

  it("still wraps reactive signal props passed to components", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      const App = () => {
        const title = signal("Hello");
        return <Child title={title.value} />;
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("treats exported component props as reactive when no call sites exist", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("treats exported component props as reactive even with local static call sites", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      const App = () => <Child title="Hello" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
    expect(result.code).not.toContain(
      "_$createTemplate(_$tmpl_0, [props.title])",
    );
  });

  it("still optimizes non-exported component props with local static call sites", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      const App = () => <Child title="Hello" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [props.title])");
    expect(result.code).not.toContain("() => _$unwrap(props).title");
  });

  it("treats default exported cc(...) as reactive", () => {
    const code = `
      import { cc } from "sinwan/component";
      export default cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      const App = () => <Child title="Hello" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("treats default export of a component variable as reactive", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
      export default Child;
      const App = () => <Child title="Hello" />;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("tracks reactive children through transitive component calls", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Parent = cc(() => {
        const count = signal(0);
        return <Child>{count.value}</Child>;
      });
      const Child = cc(({ children }) => {
        return <GrandChild>{children}</GrandChild>;
      });
      const GrandChild = cc(({ children }) => {
        return <p>{children}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).children])",
    );
  });

  it("treats exported component children as reactive", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ children }) => {
        return <h1>{children}</h1>;
      });
      const App = () => <Child>Hello</Child>;
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).children])",
    );
  });

  it("treats all known props as reactive when an unknown spread is used", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Parent = cc((props) => {
        return <Child {...props} />;
      });
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("tracks reactive props through spread", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Parent = cc(() => {
        const title = signal("Hello");
        return <Child {...{ title: title.value }} />;
      });
      const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("treats children as reactive when an unknown spread is used", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Parent = cc((props) => {
        return <Child {...props} />;
      });
      const Child = cc(({ children }) => {
        return <h1>{children}</h1>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).children])",
    );
  });

  it("tracks mutable props through transitive component calls", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { createMutable } from "sinway";
      const Parent = cc(() => {
        const state = createMutable({ user: { name: "Ada" } });
        return <Child user={state.user} />;
      });
      const Child = cc(({ user }) => {
        return <GrandChild user={user} />;
      });
      const GrandChild = cc(({ user }) => {
        return <p>{user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    // user arrives as a getter (forwarded through Child), so member access
    // must be unwrapped: _$unwrap(props).user.name
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).user.name])",
    );
    expectFragment(result.code, 
      'import { unwrap as _$unwrap } from "sinwan/reactivity"',
    );
  });

  it("injects _$unwrap when unwrap is already imported under another local name", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { unwrap } from "sinwan/reactivity";
      const Child = cc((props) => {
        const raw = unwrap(props);
        return <p>{props.user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "const raw = unwrap(props)");
    expectFragment(result.code, "_$unwrap(props).user.name");
    expectFragment(result.code, 
      'import { unwrap as _$unwrap } from "sinwan/reactivity"',
    );
  });

  it("does not duplicate _$unwrap when the alias is already imported", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { unwrap as _$unwrap } from "sinwan/reactivity";
      const Child = cc((props) => {
        return <p>{props.user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$unwrap(props).user.name");
    expect(result.code.match(/unwrap as _\$unwrap/g)?.length ?? 0).toBe(1);
  });

  it("tracks signal props through transitive component calls", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Parent = cc(() => {
        const count = signal(0);
        return <Child count={count} />;
      });
      const Child = cc(({ count }) => {
        return <GrandChild count={count} />;
      });
      const GrandChild = cc(({ count }) => {
        return <p>{count.value}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    // count arrives as a getter wrapping the signal; unwrap gets the signal,
    // then .value reads it. Unlike resolve, unwrap does NOT double-unwrap.
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).count.value])",
    );
  });

  it("does not wrap static props forwarded through transitive component calls", () => {
    const code = `
      import { cc } from "sinwan/component";
      const Parent = cc(() => {
        return <Child title="Hello" />;
      });
      const Child = cc(({ title }) => {
        return <GrandChild title={title} />;
      });
      const GrandChild = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [props.title])");
    expect(result.code).not.toContain("() => _$unwrap(props).title");
  });

  it("terminates with cyclic component references", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const A = cc(({ value }) => {
        return value ? <B value={value} /> : <p>done</p>;
      });
      const B = cc(({ value }) => {
        return <A value={value} />;
      });
      const App = cc(() => {
        const v = signal(1);
        return <A value={v.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
  });

  it("emits explicit text binding descriptors when explicitBindings is enabled", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return <p>{count.value}</p>;
      };
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "import { _$createTemplate, _$bindText");
    expectFragment(result.code, "_$bindText(() => count.value)");
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [_$bindText(() => count.value)])",
    );
  });

  it("emits explicit attribute binding descriptors when explicitBindings is enabled", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return <div title={count.value} />;
      };
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "_$bindAttr");
    expectFragment(result.code, '_$bindAttr("title", () => count.value)');
  });

  it("emits explicit style and class binding descriptors when explicitBindings is enabled", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const color = signal("red");
        const active = signal(false);
        return <div style={{ color: color.value }} class={{ active: active.value }} />;
      };
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "_$bindStyle");
    expectFragment(result.code, "_$bindClass");
    expectFragment(result.code, "_$bindStyle(() => ({");
    expectFragment(result.code, "_$bindClass(() => ({");
  });

  it("does not wrap a mapped element list when inner text is already bindText", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const count = signal(0);
        return (
          <div>
            {["a"].map((row) => <span>{count.value}</span>)}
            {["b"].map((row) => <>{count.value}</>)}
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "_$bindText(() => count.value)");
    expect(result.code).not.toContain('() => ["a"].map');
    expect(result.code).not.toContain('() => ["b"].map');
  });

  it("does not wrap non-reactive values in explicit binding descriptors", () => {
    const code = `
      const App = ({ title }) => <p>{title}</p>;
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expect(result.code).not.toContain("_$bindText(() => title)");
    expectFragment(result.code, "_$createTemplate(_$tmpl_0, [title])");
  });

  it("does not wrap children passthrough as bindText with explicitBindings", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Menu = cc(({ children }) => {
        return <div data-slot="menubar">{children}</div>;
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expect(result.code).not.toContain("_$bindText(() => children)");
    expect(result.code).not.toContain(
      "_$bindText(() => _$unwrap(props).children)",
    );
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).children]",
    );
  });

  it("warns when a quoted style string contains ${...}", () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: any[]) => warnings.push(args.join(" "));
    try {
      const code = 'const Box = () => <div style="color:${color};" />;';
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, 'style=\\"color:${color};\\"');
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain(
        'JSX string literal style attribute contains "${...}"',
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("uses analyze metadata to optimize exported component static props", () => {
    const childCode = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const parentCode = `
      import { Child } from "./Child";
      const Parent = () => <Child title="Hello" />;
    `;
    const project = analyzeProject({
      root: "/project",
      files: {
        "/project/Child.tsx": childCode,
        "/project/Parent.tsx": parentCode,
      },
      resolve: (source, fromFile) => {
        const resolved = path.resolve(path.dirname(fromFile), source);
        if (resolved === "/project/Child") return "/project/Child.tsx";
        return null;
      },
    });
    const metadata: Record<string, Record<string, string[]>> = {};
    for (const [filePath, map] of project.reactiveProps) {
      metadata[filePath] = {};
      for (const [exportName, props] of map) {
        metadata[filePath][exportName] = Array.from(props);
      }
    }
    const metaPath = path.join(process.cwd(), "tmp-reactive-props.json");
    fs.writeFileSync(metaPath, JSON.stringify(metadata));
    try {
      const result = transformJSX(childCode, "/project/Child.tsx", {
        analyze: metaPath,
      });
      expectFragment(result.code, 
        "_$createTemplate(_$tmpl_0, [props.title])",
      );
      expect(result.code).not.toContain("() => _$unwrap(props).title");
    } finally {
      fs.unlinkSync(metaPath);
    }
  });

  it("falls back to conservative when analyze metadata is missing", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ title }) => {
        return <h1>{title}</h1>;
      });
    `;
    const result = transformJSX(code, "/project/Child.tsx", {
      analyze: "/nonexistent/sinwan-reactive-props.json",
    });
    expectFragment(result.code, 
      "_$createTemplate(_$tmpl_0, [() => _$unwrap(props).title])",
    );
  });

  it("wraps reactive values passed to imported components at the call site", () => {
    // Child is defined in another module and exported; the parent imports it.
    // Without cross-module metadata + a resolver, the call site cannot know
    // that `class` is a reactive prop, so the template literal would be
    // evaluated eagerly and never update.
    const childCode = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ class: className }) => {
        return <div class={className} />;
      });
    `;
    const parentCode = `
      import { useState } from "sinwan/react";
      import { Child } from "./Child";
      const App = () => {
        const [count, setCount] = useState(0);
        return <Child class={\`base \${count() === 4 ? "red" : "blue"}\`} />;
      };
    `;
    const project = analyzeProject({
      root: "/project",
      files: {
        "/project/Child.tsx": childCode,
        "/project/App.tsx": parentCode,
      },
      resolve: (source, fromFile) => {
        const resolved = path.resolve(path.dirname(fromFile), source);
        if (resolved === "/project/Child") return "/project/Child.tsx";
        return null;
      },
    });
    const result = transformJSX(parentCode, "/project/App.tsx", {
      analyzeMetadata: project.reactiveProps,
      resolveImport: (source, fromFile) => {
        const resolved = path.resolve(path.dirname(fromFile), source);
        if (resolved === "/project/Child") return "/project/Child.tsx";
        return null;
      },
    });
    // The class expression must be wrapped in a zero-arity getter so the
    // runtime can re-evaluate it when `count` changes.
    expectFragment(result.code, 
      'class={() => `base ${count() === 4 ? "red" : "blue"}`}',
    );
  });

  it("does not wrap static values passed to imported reactive-prop components", () => {
    const childCode = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ class: className }) => {
        return <div class={className} />;
      });
    `;
    const parentCode = `
      import { Child } from "./Child";
      const App = () => <Child class="always-static" />;
    `;
    const project = analyzeProject({
      root: "/project",
      files: {
        "/project/Child.tsx": childCode,
        "/project/App.tsx": parentCode,
      },
      resolve: (source, fromFile) => {
        const resolved = path.resolve(path.dirname(fromFile), source);
        if (resolved === "/project/Child") return "/project/Child.tsx";
        return null;
      },
    });
    const result = transformJSX(parentCode, "/project/App.tsx", {
      analyzeMetadata: project.reactiveProps,
      resolveImport: (source, fromFile) => {
        const resolved = path.resolve(path.dirname(fromFile), source);
        if (resolved === "/project/Child") return "/project/Child.tsx";
        return null;
      },
    });
    // Static string must remain eager (no getter) — the prop is reactive but
    // the value contains no reactive reads.
    expectFragment(result.code, 'class="always-static"');
    expect(result.code).not.toContain("class={() =>");
  });

  it("wraps derived class expressions on imported components without a resolver", () => {
    // Unknown imported components still wrap derived reads (`count()`,
    // `id.value`) even when analyze metadata is missing. Bare containers
    // (`checked={checked}`) stay unwrapped.
    const parentCode = `
      import { useState } from "sinwan/react";
      import { Child } from "./Child";
      const App = () => {
        const [count, setCount] = useState(0);
        return <Child class={\`base \${count() === 4 ? "red" : "blue"}\`} />;
      };
    `;
    const result = transformJSX(parentCode, "/project/App.tsx", {
      analyzeMetadata: new Map(),
    });
    expectFragment(result.code, "class={() =>");
  });
});

describe("reactive component prop wrapping", () => {
  describe("built-in components", () => {
    it("wraps For each with reactive useState getter", () => {
      const code = `
        import { useState } from "sinwan/react";
        const App = () => {
          const [count, setCount] = useState(0);
          return <For each={Array.from({ length: count() }, (_, i) => i)}>{(item) => <div>{item}</div>}</For>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() => Array.from");
    });

    it("does NOT wrap For each with static array", () => {
      const code = `
        const App = () => {
          return <For each={[1, 2, 3]}>{(item) => <div>{item}</div>}</For>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expect(result.code).not.toContain("each={() =>");
    });

    it("wraps For each when a signal is read inside a map callback", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const query = signal("");
          const labels = { a: "A", b: "B" };
          return (
            <For
              each={(Object.keys(labels) as string[]).map((category) => ({
                category,
                items: query.value,
              }))}
            >
              {(entry) => <div>{entry.category}</div>}
            </For>
          );
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() =>");
      expectFragment(result.code, "query.value");
      expect(result.code).not.toContain("each={() => () =>");
    });

    it("wraps For each when a signal is read inside an optional map callback", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const query = signal("x");
          const items: string[] | undefined = ["a"];
          return <For each={items?.map((row) => row + query.value)}>{(item) => <div>{item}</div>}</For>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() =>");
      expectFragment(result.code, "query.value");
    });

    it("wraps For each when a signal is read inside a function-expression callback", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const query = signal("x");
          return (
            <For each={["a"].map(function (row) { return row + query.value; })}>
              {(item) => <div>{item}</div>}
            </For>
          );
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() =>");
      expectFragment(result.code, "query.value");
    });

    it("wraps For each when a signal is a map callback default and a spread arg", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const extra: string[] = [];
        const App = () => {
          const query = signal("q");
          return (
            <For each={["a"].map((row = query.value, ...rest) => row + rest.join(), ...extra)}>
              {(item) => <div>{item}</div>}
            </For>
          );
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() =>");
      expectFragment(result.code, "query.value");
    });

    it("does NOT wrap For each with a static map callback", () => {
      const code = `
        const App = () => {
          return <For each={[1, 2, 3].map((n) => n * 2)}>{(item) => <div>{item}</div>}</For>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expect(result.code).not.toContain("each={() =>");
    });

    it("wraps For each map-callback reads with explicitBindings without re-wrapping", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const query = signal("");
          return (
            <For each={["a"].map((row) => row + query.value)}>
              {(item) => <div>{item}</div>}
            </For>
          );
        };
      `;
      const result = transformJSX(code, "test.tsx", { explicitBindings: true });
      expectFragment(result.code, "each={() =>");
      expectFragment(result.code, "query.value");
      expect(result.code).not.toContain('_$bindAttr("each"');
      expect(result.code).not.toContain("each={() => () =>");
    });

    it("wraps Show when with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const visible = signal(true);
          return <Show when={visible.value}>content</Show>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "when={() => visible.value");
    });

    it("does NOT wrap Show when with static boolean", () => {
      const code = `
        const App = () => {
          return <Show when={true}>content</Show>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expect(result.code).not.toContain("when={() =>");
    });

    it("wraps Switch when with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const mode = signal("on");
          return <Switch when={mode.value}>content</Switch>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "when={() => mode.value");
    });

    it("wraps Match when with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const active = signal(true);
          return <Match when={active.value}>content</Match>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "when={() => active.value");
    });

    it("wraps Index each with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const items = signal([1, 2, 3]);
          return <Index each={items.value}>{(item) => <div>{item()}</div>}</Index>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() => items.value");
    });

    it("wraps Key when with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const key = signal("abc");
          return <Key when={key.value}>content</Key>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "when={() => key.value");
    });

    it("wraps Dynamic component with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const tag = signal("div");
          return <Dynamic component={tag.value}>content</Dynamic>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "component={() => tag.value");
    });

    it("wraps Visible when with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const show = signal(true);
          return <Visible when={show.value}>content</Visible>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "when={() => show.value");
    });

    it("wraps Portal mount with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const target = signal(document.body);
          return <Portal mount={target.value}>content</Portal>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "mount={() => target.value");
    });

    it("wraps Virtual each with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const items = signal([1, 2, 3]);
          return <Virtual each={items.value} itemHeight={30} containerHeight={300}>{(item) => <div>{item}</div>}</Virtual>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "each={() => items.value");
    });

    it("wraps Activity mode with reactive signal", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const mode = signal("visible");
          return <Activity mode={mode.value}>content</Activity>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "mode={() => mode.value");
    });

    it("does NOT wrap non-reactive prop on built-in (For fallback)", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const items = signal([1, 2, 3]);
          return <For each={items.value} fallback={<div>empty</div>}>{(item) => <div>{item}</div>}</For>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expect(result.code).not.toContain("fallback={() =>");
    });

    it("wraps derived Suspense fallback reads even when not in the registry", () => {
      const code = `
        import { signal } from "sinwan/reactivity";
        const App = () => {
          const loading = signal(true);
          return <Suspense fallback={loading.value}>content</Suspense>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "fallback={() => loading.value}");
    });
  });

  describe("user cc() components", () => {
    it("wraps reactive prop on user component via call graph analysis", () => {
      const code = `
        import { cc } from "sinwan/component";
        import { useState } from "sinwan/react";

        const Child = cc(({ label }) => {
          return <p>{label}</p>;
        });

        const Parent = () => {
          const [count, setCount] = useState(0);
          return <Child label={count()} />;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "label={() => count()}");
    });

    it("does NOT wrap static prop on user component", () => {
      const code = `
        import { cc } from "sinwan/component";

        const Child = cc(({ label }) => {
          return <p>{label}</p>;
        });

        const Parent = () => {
          return <Child label="hello" />;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expect(result.code).not.toContain("label={() =>");
    });

    it("does NOT wrap non-reactive prop on user component", () => {
      const code = `
        import { cc } from "sinwan/component";
        import { useState } from "sinwan/react";

        const Child = cc(({ label, staticProp }) => {
          return <p>{label}</p>;
        });

        const Parent = () => {
          const [count, setCount] = useState(0);
          return <Child label={count()} staticProp="fixed" />;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "label={() => count()}");
      expect(result.code).not.toContain("staticProp={() =>");
    });

    it("tracks useState from sinwan/react import path", () => {
      const code = `
        import { useState } from "sinwan/react";
        const App = () => {
          const [arr, setArr] = useState<number[]>([]);
          return <div>{arr().length}</div>;
        };
      `;
      const result = transformJSX(code, "test.tsx");
      expectFragment(result.code, "() => arr().length");
    });
  });
});

describe("template slot path generation", () => {
  it("generates correct slot paths when reactive child precedes attr slot on sibling", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const val = signal("hello");
        const cls = signal("active");
        return (
          <div>
            <span>{val.value}</span>
            <button class={cls.value}>btn</button>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    // Sole dynamic under <span> → parent-fill at path [0]; class attr on button at [1].
    expectFragment(result.code, "path: [0]");
    expectFragment(result.code, "path: [1]");
    expectFragment(result.code, 'html: "<div><span></span><button>btn</button></div>"');
  });

  it("generates correct slot paths with multiple reactive children in same parent", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const a = signal("A");
        const b = signal("B");
        const c = signal("C");
        return (
          <p>
            <span>{a.value}</span>
            <span>{b.value}</span>
            <span>{c.value}</span>
          </p>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'slots: [{\n    path: [0],\n    type: "child"\n  }, {\n    path: [1],\n    type: "child"\n  }, {\n    path: [2],\n    type: "child"\n  }]',
    );
    expect(result.code).not.toContain("<!--s:");
  });

  it("handles JSXFragment children without dropping them", () => {
    const code = `
      const App = () => {
        return (
          <div>
            <p>before</p>
            <>
              <span>frag1</span>
              <span>frag2</span>
            </>
            <p>after</p>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "frag1");
    expectFragment(result.code, "frag2");
    expectFragment(result.code, "after");
  });

  it("generates correct slot paths for reactive children inside JSXFragment", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const a = signal("A");
        const b = signal("B");
        return (
          <div>
            <p>before</p>
            <>
              <span>{a.value}</span>
              <span>{b.value}</span>
            </>
            <p>after</p>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    // Fragment children share the parent path; sole-dynamic spans use parent-fill.
    expectFragment(result.code, "path: [1]");
    expectFragment(result.code, "path: [2]");
    expectFragment(result.code, "after");
    expect(result.code).not.toContain("<!--s:");
  });

  it("handles nested JSXFragments", () => {
    const code = `
      const App = () => {
        return (
          <div>
            <>
              <span>outer</span>
              <>
                <span>inner</span>
              </>
            </>
            <p>end</p>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "outer");
    expectFragment(result.code, "inner");
    expectFragment(result.code, "end");
  });

  it("generates correct slot paths with attr and event on same element after reactive sibling", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      const App = () => {
        const val = signal("x");
        const cls = signal("btn");
        return (
          <div>
            {val.value}
            <button class={cls.value} onclick={() => {}}>click</button>
          </div>
        );
      };
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "path: [0]");
    expectFragment(result.code, "path: [1]");
    expectFragment(result.code, 'name: "class"');
    expectFragment(result.code, 'name: "onclick"');
  });
});

describe("auto-cc wrapping", () => {
  it("wraps an exported function declaration returning JSX with cc()", () => {
    const code = `
      import { Show } from "sinwan/component";
      export function App() {
        return <Show when={true}>hi</Show>;
      }
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'import { cc } from "sinwan/component";');
    expect(result.code).toMatch(/export const App = cc\(function App\(\)/);
  });

  it("wraps an exported const arrow returning JSX with cc()", () => {
    const code = `export const Card = (props) => <div>{props.title}</div>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'import { cc } from "sinwan/component";');
    expectFragment(result.code, "export const Card = cc((props) =>");
  });

  it("wraps a default-exported named function declaration, preserving binding", () => {
    const code = `export default function App() { return <div/>; }`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'import { cc } from "sinwan/component";');
    expect(result.code).toMatch(/function App\(\)/);
    expect(result.code).toMatch(/export default cc\(App\)/);
  });

  it("wraps a default-exported arrow with cc()", () => {
    const code = `export default () => <div/>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'import { cc } from "sinwan/component";');
    expect(result.code).toMatch(/export default cc\(\(\) =>/);
  });

  it("does NOT double-wrap an already cc()-wrapped export", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ title }) => <h1>{title}</h1>);
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("cc(cc(");
    // only the original single import remains (no extra injected import)
    const ccImports = result.code.match(
      /import \{ cc \} from "sinwan\/component";/g,
    );
    expect(ccImports?.length ?? 0).toBe(1);
  });

  it("does NOT wrap non-component exports (lowercase, multi-arg, no JSX, non-fn)", () => {
    const code = `
      export function helper() { return 1; }
      export function MapThings(a, b) { return a + b; }
      export const notComp = 42;
      export function NoJsx() { return "text"; }
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("import { cc }");
    expect(result.code).not.toContain("= cc(");
  });

  it("auto-cc'd plain function component gets reactive JSX wrapping", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      export function App() {
        const count = signal(0);
        return <p>{count.value}</p>;
      }
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).toMatch(/export const App = cc\(function App\(\)/);
    expectFragment(result.code, "() => count.value");
  });
});

describe("hook and inject signal wrapping", () => {
  it("wraps .value reads from useTheme and inject without a local signal() call", () => {
    const code = `
      import { cc, inject } from "sinwan/component";
      export const App = cc(() => {
        const { theme, resolved } = useTheme();
        const api = inject(ThemeKey);
        return (
          <div>
            <span>{theme.value}</span>
            <span>{resolved.value}</span>
            <span>{api.theme.value}</span>
          </div>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => theme.value");
    expectFragment(result.code, "() => resolved.value");
    expectFragment(result.code, "() => api.theme.value");
  });

  it("wraps hook .value on imported component props inside a static map", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const App = cc(() => {
        const { theme, setTheme, themes } = useTheme();
        return (
          <>
            {themes.map((value) => (
              <Button
                variant={theme.value === value ? "default" : "outline"}
                onclick={() => setTheme(value)}
              >
                {value}
              </Button>
            ))}
          </>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 
      'variant={() => theme.value === value ? "default" : "outline"}',
    );
    expect(result.code).not.toContain("() => themes.map");
  });

  it("keeps hook .value as getters on component props with explicitBindings", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const App = cc(() => {
        const { theme } = useTheme();
        return (
          <div>
            <span>{theme.value}</span>
            <Button variant={theme.value === "dark" ? "default" : "outline"}>Dark</Button>
          </div>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "_$bindText(() => theme.value)");
    expectFragment(result.code, 
      'variant={() => theme.value === "dark" ? "default" : "outline"}',
    );
    expect(result.code).not.toContain('_$bindAttr("variant"');
  });

  it("wraps useState-style getters returned from a custom hook", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const App = cc(() => {
        const { count } = useCounter();
        const counter = useCounter();
        const api = useCounter();
        return (
          <div>
            <span>{count()}</span>
            <span>{counter()}</span>
            <span>{api.count()}</span>
            <span>{count?.()}</span>
            <Button disabled={count() > 0}>Go</Button>
          </div>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => count()");
    expectFragment(result.code, "() => counter()");
    expectFragment(result.code, "() => api.count()");
    expectFragment(result.code, "() => count?.()");
    expectFragment(result.code, "disabled={() => count() > 0}");
  });

  it("wraps hook getters as bindText with explicitBindings", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const App = cc(() => {
        const { count } = useCounter();
        return <span>{count()}</span>;
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, "_$bindText(() => count())");
  });

  it("does not wrap local helpers, calls with arguments, or store methods", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { createMutable } from "sinway";
      import { computed, signal } from "sinwan/reactivity";
      import { useState } from "sinwan/react";
      export const App = cc(() => {
        const greet = () => "hello";
        const helpers = () => 1;
        const state = createMutable({ n: 0 });
        const count = signal(0);
        const doubled = computed(() => 1);
        const [n] = useState(0);
        return (
          <div>
            <p>{greet()}</p>
            <p>{format("x")}</p>
            <p>{state.reset()}</p>
            <p>{count.foo()}</p>
            <p>{doubled.foo()}</p>
            <p>{helpers.x()}</p>
            <p>{n.foo()}</p>
            <p>{format("x").count()}</p>
            <button onclick={make()}>x</button>
          </div>
        );
      });
      export const Card = cc(({ user }) => <p>{user.save()}</p>);
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => greet()");
    expect(result.code).not.toContain("() => format(");
    expect(result.code).not.toContain("() => count.foo()");
    expect(result.code).not.toContain("() => doubled.foo()");
    expect(result.code).not.toContain("() => helpers.x()");
    expect(result.code).not.toContain("() => n.foo()");
    expect(result.code).not.toContain('() => format("x").count()');
    expectFragment(result.code, "make()");
    expect(result.code).not.toContain("() => make()");
  });
});

describe("useFetch reactive tracking", () => {
  it("wraps destructured useFetch signal reads in JSX", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      export function App() {
        const { data } = useFetch<{ message: string }>("/api");
        return <Show when={data}>{data?.value?.message}</Show>;
      }
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => data?.value?.message");
  });

  it("wraps property-access reads on a useFetch shell (signalObject)", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const f = useFetch<{ name: string }>("/api").json();
        return (
          <Show when={f.data}>
            <article>
              <h2>{f.data.value!.name}</h2>
            </article>
          </Show>
        );
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => f.data.value!.name");
  });

  it("does NOT wrap the useFetch shell object or a bare property (signal object)", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const f = useFetch<{ name: string }>("/api");
        return <Show when={f.data}>x</Show>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    // when={f.data} is a bare signal object — runtime resolve() handles it,
    // the compiler must not wrap it.
    expect(result.code).not.toContain("when={() => f.data}");
  });

  it("does NOT wrap useFetch methods/properties (abort/execute/etc.)", () => {
    // A bare method call used as a child is not wrapped (it is not a signal read).
    const code = `
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const f = useFetch("/api");
        return <p>{f.execute()}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => f.execute()");
    // A bare non-signal property (e.g. the abort function) is not wrapped either.
    const code2 = `
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const f = useFetch("/api");
        return <p>{f.abort}</p>;
      });
    `;
    const result2 = transformJSX(code2, "test.tsx");
    expect(result2.code).not.toContain("() => f.abort");
  });
});

describe("optional chaining and non-null reactive reads", () => {
  it("wraps optional-chained signal reads (data?.value?.x)", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal<{ n: number } | null>(null);
        return <p>{s.value?.n}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => s.value?.n");
  });

  it("wraps non-null-asserted signal reads (s.value!.n)", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal<{ n: number } | null>(null);
        return <p>{s.value!.n}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => s.value!.n");
  });

  it("wraps optional + non-null mixed chains", () => {
    const code = `
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal<{ a: { b: number } } | null>(null);
        return <p>{s.value?.a!.b}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => s.value?.a!.b");
  });
});

describe("built-in control-flow direct reactive children", () => {
  it("wraps a reactive expression child of <Show>", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal<{ msg: string } | null>(null);
        return <Show when={s.value}>{s.value?.msg}</Show>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "{() => s.value?.msg}");
  });

  it("does NOT wrap a render-prop function child of <Show>", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal<{ msg: string } | null>(null);
        return <Show when={s.value}>{(v) => v?.msg}</Show>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    // render-prop functions are passed through untouched
    expect(result.code).not.toContain("() => (v) =>");
  });

  it("does NOT wrap a static text child of <Show>", () => {
    const code = `
      import { Show } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal(true);
        return <Show when={s.value}>content</Show>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, ">content</Show>");
  });

  it("wraps reactive children forwarded to a user component", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ children }) => <h1>{children}</h1>);
      export const App = cc(() => {
        const checked = signal(true);
        return <Child>{checked.value ? "On" : "Off"}</Child>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, '{() => checked.value ? "On" : "Off"}');
  });
});

describe("template protocol and hoist edge cases", () => {
  it("decodes compiler template slot markers", () => {
    expect(COMPILER_TEMPLATE_SLOT_PROTOCOL.encodeSlot(3)).toBe("s:3");
    expect(COMPILER_TEMPLATE_SLOT_PROTOCOL.decodeSlot("s:3")).toBe(3);
    expect(COMPILER_TEMPLATE_SLOT_PROTOCOL.decodeSlot("s:x")).toBeNull();
    expect(COMPILER_TEMPLATE_SLOT_PROTOCOL.decodeSlot("nope")).toBeNull();
  });

  it("keeps a space between multiline JSX text lines", () => {
    const code = `const Card = () => (
      <p>
        hello
        world
      </p>
    );`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "hello world");
  });

  it("serializes an empty template-literal style", () => {
    const code = "const Card = () => <div style={``}></div>;";
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'style=\\"\\"');
  });

  it("emits boolean attributes without a value", () => {
    const code = `const Btn = () => <button disabled>Go</button>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "<button disabled>");
  });

  it("skips hoisting when a member-expression child looks like a component", () => {
    const code = `const App = () => <div><Icons.Star /></div>;`;
    const result = transformJSX(code, "test.tsx", { dev: true });
    expectFragment(result.code, "<Icons.Star");
    expect(result.code).not.toContain("_$createTemplate");
  });

  it("imports binding helpers when explicitBindings has no hoisted templates", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Card = cc(({ title }) => title);
      export const App = cc(() => {
        const s = signal(1);
        return <Card title={s.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expect(result.code).not.toContain("_$createTemplate");
    expectFragment(result.code, "_$bindText");
    expectFragment(result.code, 'from "sinwan/renderer/web"');
  });
});

describe("auto-cc additional candidates", () => {
  it("wraps an anonymous default-exported function declaration", () => {
    const code = `export default function () { return <div/>; }`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "export default cc(function");
  });

  it("does not wrap generator function expressions", () => {
    const code = `export const App = function* () { return <div/>; };`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("= cc(");
  });

  it("does not treat a nested function's JSX as the export's return", () => {
    const code = `
      export function App() {
        function Inner() { return <span/>; }
        return helper;
      }
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("= cc(");
  });

  it("wraps a component that returns JSX inside an array", () => {
    const code = `export function List() { return [[<div key="a" />]]; }`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "export const List = cc(");
  });

  it("leaves namespaced child tags out of the HTML template", () => {
    const code = `const Icon = () => <div><svg:rect /></div>;`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$createTemplate");
  });

  it("wraps a component that returns JSX inside an object", () => {
    const code = `export function Node() { return { el: <div/> }; }`;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "export const Node = cc(");
  });

  it("does not wrap an arrow whose body is only a nested function", () => {
    const code = `export const App = () => (() => <div/>);`;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("= cc(");
  });
});

describe("additional reactive wrap paths", () => {
  it("wraps createStore and computed reads", () => {
    const storeCode = `
      import { cc } from "sinwan/component";
      import { createStore } from "sinway";
      export const App = cc(() => {
        const [state] = createStore({ n: 1 });
        return <p>{state.n}</p>;
      });
    `;
    const storeResult = transformJSX(storeCode, "test.tsx");
    expect(storeResult.code).toContain("() => state.n");

    const computedCode = `
      import { cc } from "sinwan/component";
      import { signal, computed } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal(1);
        const doubled = computed(() => s.value * 2);
        return <p>{doubled.value}</p>;
      });
    `;
    const computedResult = transformJSX(computedCode, "test.tsx");
    expect(computedResult.code).toContain("() => doubled.value");
  });

  it("does not treat a non-chain useFetch method as a fetch shell", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const aborted = useFetch("/api").abort();
        return <p>{aborted}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => aborted");
  });

  it("does not wrap member access on a local getter function", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { useState } from "sinwan/react";
      export const App = cc(() => {
        const [count] = useState(0);
        function doubled() { return count(); }
        return <p>{doubled.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => doubled.name");
  });

  it("wraps calls to a local function declaration that reads reactive state", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { useState } from "sinwan/react";
      export const App = cc(() => {
        const [count] = useState(0);
        function doubled() { return count(); }
        return <p>{doubled()}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => doubled()");
  });

  it("treats rest-parameter components as having no named props", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const App = cc((...args) => <div>{args[0]}</div>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "args[0]");
  });

  it("tracks string-literal keys in object spreads", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ title }) => <h1>{title}</h1>);
      export const App = cc(() => {
        const s = signal("Hi");
        return <Child {...{ "title": s.value }} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "<Child");
  });

  it("resolves a local object-literal variable in a same-file spread", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ title }) => <h1>{title}</h1>);
      export const App = cc(() => {
        const s = signal("Hi");
        const props = { title: s.value };
        return <Child {...props} />;
      });
    `;
    const result = transformJSX(code, "test.tsx", { derivedLocals: false });
    expectFragment(result.code, "{...props}");
    const promoted = transformJSX(code, "test.tsx").code;
    expectFragment(promoted, "{...props()}");
    expectFragment(promoted, "() => _$unwrap(props).title");
  });

  it("wraps non-null asserted destructured mutable values", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { createMutable } from "sinway";
      export const App = cc(() => {
        const state = createMutable({ name: "Ada" });
        const { name } = state;
        return <p>{name!}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => name!");
  });

  it("does not wrap a useFetch property that is not .value", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      export const App = cc(() => {
        const f = useFetch("/api");
        return <p>{f.data}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expect(result.code).not.toContain("() => f.data");
  });

  it("wraps useFetch .value reads passed to another component", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { useFetch } from "sinwan/hook";
      const Child = cc(({ title }) => <h1>{title}</h1>);
      export const App = cc(() => {
        const f = useFetch<{ title: string }>("/api");
        return <Child title={f.data.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "title={() => f.data.value}");
  });

  it("does not look inside nested functions when checking a prop value", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ title }) => <h1>{title}</h1>);
      export const App = cc(() => {
        const s = signal("Hi");
        return <Child title={() => s.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "title={() => s.value}");
    expect(result.code).not.toContain("title={() => () =>");
  });

  it("wraps reactive children inside a fragment", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      export const App = cc(() => {
        const s = signal(1);
        return <div>{<>{s.value}</>}</div>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => s.value");
  });

  it("resolves member-expression component names", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Mod = { Show: (_props) => null };
      export const App = cc(() => {
        const s = signal(true);
        return <Mod.Show when={s.value}>x</Mod.Show>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "<Mod.Show");
  });

  it("unwraps non-null asserted prop member access", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ user }) => {
        return <p>{user!.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$unwrap(props).user");
  });

  it("reuses an existing unwrap import", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { unwrap } from "sinwan/reactivity";
      export const Child = cc(({ user }) => {
        void unwrap;
        return <p>{user.name}</p>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "_$unwrap(props).user");
    expectFragment(result.code, "void unwrap");
    expectFragment(result.code, 
      'import { unwrap as _$unwrap } from "sinwan/reactivity"',
    );
  });

  it("ignores invalid analyze metadata files", () => {
    const tmp = path.join(import.meta.dir, ".tmp-bad-analyze.json");
    fs.writeFileSync(tmp, "{not-json");
    try {
      const code = `
        import { cc } from "sinwan/component";
        import { signal } from "sinwan/reactivity";
        export const App = cc(() => {
          const s = signal(1);
          return <p>{s.value}</p>;
        });
      `;
      const result = transformJSX(code, "test.tsx", {
        analyze: tmp,
      });
      expectFragment(result.code, "() => s.value");
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  it("tracks multiple expression children and empty JSX comments", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc(({ children }) => <div>{children}</div>);
      export const App = cc(() => {
        const a = signal(1);
        const b = signal(2);
        return <Child>{/* skip */}{a.value}{b.value}</Child>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "{() => a.value}{() => b.value}");
  });

  it("treats export default of a cc() variable as exported", () => {
    const code = `
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const App = cc(({ title }) => <h1>{title}</h1>);
      export default App;
      export const Page = cc(() => {
        const s = signal("Hi");
        return <App title={s.value} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "title={() => s.value}");
  });
});

describe("live cc destructure", () => {
  it("rewrites defaults, string keys, rest spreads, and shorthand", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Field = cc(({ value = "", "data-id": id, extra, ...rest }) => {
        return <input data-id={id} value={value} data={{ extra }} {...rest} />;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "cc(props => {");
    expectFragment(result.code, "_$createLiveRest(props,");
    expectFragment(result.code, "..._$getSpreadProps(rest)");
    expectFragment(result.code, 'props["data-id"]');
    expectFragment(result.code, 
      'value={() => _$unwrap(props).value === void 0 ? "" : _$unwrap(props).value}',
    );
    expectFragment(result.code, "extra: _$unwrap(props).extra");
    expectFragment(result.code, "createLiveRest as _$createLiveRest");
    expectFragment(result.code, "getSpreadProps as _$getSpreadProps");
  });

  it("leaves nested destructure as a snapshot", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ user: { name } }) => <p>{name}</p>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "user: {");
    expect(result.code).not.toContain("props.user");
  });

  it("leaves computed keys as a snapshot", () => {
    const code = `
      import { cc } from "sinwan/component";
      const key = "title";
      export const Child = cc(({ [key]: title }) => <h1>{title}</h1>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "[key]: title");
  });

  it("spreads identifier props through getSpreadProps", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Box = cc((props) => <div {...props} />);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "{..._$getSpreadProps(props)}");
  });

  it("does not rewrite a nested function's shadowed props spread", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Box = cc((props) => {
        const inner = (props) => <span {...props} />;
        return <div {...props}>{inner({})}</div>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "<div {..._$getSpreadProps(props)}>");
    expectFragment(result.code, "<span {...props} />");
  });

  it("picks a free props identifier when props is destructured", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Child = cc(({ props, _props }) => <span>{props}{_props}</span>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "cc(_props1 =>");
    expectFragment(result.code, "_$unwrap(_props1).props");
    expectFragment(result.code, "_$unwrap(_props1)._props");
  });

  it("rewrites auto-cc destructure and copies TypeScript annotations", () => {
    const code = `
      export function Card({ title }: { title: string }) {
        return <h1>{title}</h1>;
      }
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "cc(function Card(props: {");
    expectFragment(result.code, "_$unwrap(props).title");
  });

  it("merges helpers into an existing sinwan import", () => {
    const code = `
      import { cc } from "sinwan";
      export const Box = cc((props) => <section {...props} />);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'from "sinwan"');
    expectFragment(result.code, "getSpreadProps as _$getSpreadProps");
    expectFragment(result.code, "{..._$getSpreadProps(props)}");
  });

  it("skips helper import when the local alias already exists", () => {
    const code = `
      import { cc, getSpreadProps as _$getSpreadProps } from "sinwan/component";
      export const Box = cc((props) => <div {...props} />);
    `;
    const result = transformJSX(code, "test.tsx");
    const matches =
      result.code.match(/getSpreadProps as _\$getSpreadProps/g) ?? [];
    expect(matches.length).toBe(1);
    expectFragment(result.code, "{..._$getSpreadProps(props)}");
  });

  it("converts an expression-body rest destructure into a block", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Chip = cc(({ label, ...rest }) => <span {...rest}>{label}</span>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "const rest = _$createLiveRest(props");
    expectFragment(result.code, "return <span {..._$getSpreadProps(rest)}>");
  });

  it("tracks createLiveRest results as live prop bags", () => {
    const code = `
      import { cc, createLiveRest } from "sinwan/component";
      export const Child = cc((props) => {
        const rest = createLiveRest(props, ["value"]);
        return <span>{rest.extra}</span>;
      });
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "() => _$unwrap(rest).extra");
  });

  it("does not rewrite array-pattern cc params", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Row = cc(([item]) => <li>{item}</li>);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, "cc(([item])");
  });

  it("ignores cc calls that are not functions", () => {
    const code = `
      import { cc } from "sinwan/component";
      const nope = cc("x");
      export const App = cc(() => <div />);
    `;
    const result = transformJSX(code, "test.tsx");
    expectFragment(result.code, 'cc("x")');
  });

  it("does not treat nested .children members as children passthrough", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Menu = cc((props) => <div>{props.meta.children}</div>);
    `;
    const result = transformJSX(code, "test.tsx", { explicitBindings: true });
    expectFragment(result.code, 
      "_$bindText(() => _$unwrap(props).meta.children)",
    );
  });
});
