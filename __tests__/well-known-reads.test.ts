import { describe, expect, it } from "bun:test";

import type { SinwanDiagnostic } from "../src/diagnostics";
import { transformJSX } from "../src/transform";

/** Compiles one component body with derived locals on (the default) and no template hoisting. */
function compile(body: string, extra = ""): string {
  return transformJSX(component(body, extra), "reads.tsx", { hoist: false }).code;
}

/** Wraps `body` in an exported `cc` component with a signal and a few imports. */
function component(body: string, extra = ""): string {
  return `import { cc } from "sinwan/component";
import { computed, signal } from "sinwan/reactivity";
import { phones, nextId, useThing, lib, format } from "./lib";
${extra}
export const View = cc((props: { title: string; cat: string }) => {
  const name = signal("");
  const items = signal<{ price: number; on: boolean }[]>([]);
${body}
});`;
}

/** Diagnostics reported while compiling `body` with the given options. */
function diagnose(body: string, options: { dev?: boolean } = { dev: true }): SinwanDiagnostic[] {
  const found: SinwanDiagnostic[] = [];
  transformJSX(component(body), "reads.tsx", {
    ...options,
    hoist: false,
    onDiagnostic: (diagnostic) => found.push(diagnostic),
  });
  return found;
}

describe("well-known reads on any receiver", () => {
  it("caches a string read in a computed and reads it as .value", () => {
    const out = compile(`  const error = name.value.trim() === "" ? "Required" : "";
  return <p title={error}>{error}</p>;`);
    expect(out).toContain('const error = _$computed(() => name.value.trim() === "" ? "Required" : "");');
    expect(out).toContain("title={() => error.value}");
    expect(out).toContain('import { computed as _$computed } from "sinwan/reactivity";');
  });

  it("caches array reads with inline callbacks on signals and imports", () => {
    const out = compile(`  const total = items.value.reduce((sum, item) => sum + item.price, 0);
  const visible = phones.filter((phone) => phone.category === props.cat);
  return <p>{total}{visible.length}</p>;`);
    expect(out).toContain("const total = _$computed(() => items.value.reduce(");
    expect(out).toContain("const visible = _$computed(() => phones.filter(");
    expect(out).toContain("{() => total.value}{() => visible.value.length}");
    expect(out.match(/as _\$computed/g)?.length).toBe(1);
  });

  it("accepts toSorted without a comparator and number reads", () => {
    const out = compile(`  const sorted = items.value.toSorted();
  const price = items.value.length.toFixed(2);
  return <p>{sorted.length}{price}</p>;`);
    expect(out).toContain("const sorted = _$computed(() => items.value.toSorted());");
    expect(out).toContain("const price = _$computed(() => items.value.length.toFixed(2));");
  });

  it("accepts replace with a literal, a template or an inline callback", () => {
    const out = compile(`  const a = name.value.replace("x", "");
  const b = name.value.replaceAll("x", \`y\`);
  const c = name.value.replace(/x/g, (match) => match.toUpperCase());
  return <p>{a}{b}{c}</p>;`);
    expect(out).toContain('const a = _$computed(() => name.value.replace("x", ""));');
    expect(out).toContain("const b = _$computed(() => name.value.replaceAll(\"x\", `y`));");
    expect(out).toContain("const c = _$computed(() => name.value.replace(/x/g, (match) => match.toUpperCase()));");
  });

  it("keeps reads with unsafe callbacks, replacements or methods as snapshots", () => {
    const out = compile(`  const tracked = items.value.map(format);
  const swapped = name.value.replace("x", props.title);
  const comparedBy = items.value.toSorted(format);
  const pushed = items.value.push(1);
  const custom = name.value.shout();
  return <p>{tracked}{swapped}{comparedBy}{pushed}{custom}</p>;`);
    expect(out).toContain("const tracked = items.value.map(format);");
    expect(out).toContain('const swapped = name.value.replace("x", props.title);');
    expect(out).toContain("const comparedBy = items.value.toSorted(format);");
    expect(out).toContain("const pushed = items.value.push(1);");
    expect(out).toContain("const custom = name.value.shout();");
  });

  it("promotes a local used as the receiver of a well-known read", () => {
    const out = compile(`  const title = props.title;
  return <p>{title.trim()}</p>;`);
    expect(out).toContain("const title = () => props.title;");
    expect(out).toContain("{() => title().trim()}");
  });

  it("keeps a type annotation as the computed's return type", () => {
    const out = compile(`  const total: number = items.value.reduce((sum, item) => sum + item.price, 0);
  return <p>{total}</p>;`);
    expect(out).toContain("const total = _$computed((): number => items.value.reduce(");
  });

  it("reads a cached local through .value in a later derived local", () => {
    const out = compile(`  const active = items.value.filter((item) => item.on);
  const count = active.length;
  return <p>{count}</p>;`);
    expect(out).toContain("const active = _$computed(() => items.value.filter(");
    expect(out).toContain("const count = () => active.value.length;");
  });

  it("is idempotent and adds the computed import once", () => {
    const first = compile(`  const error = name.value.trim();
  return <p>{error}</p>;`);
    const second = transformJSX(first, "reads.tsx", { hoist: false }).code;
    expect(second).toBe(first);
    expect(second.match(/as _\$computed/g)?.length).toBe(1);
  });
});

describe("SW110 with derived locals on", () => {
  it("reports a const read once in JSX because its initializer cannot re-run", () => {
    expect(
      diagnose(`  const id = nextId(props.cat);
  return <p>{id}</p>;`),
    ).toMatchObject([{ code: "SW110", line: 8, column: 9 }]);
    expect(
      diagnose(`  const id = (nextId)(props.cat);
  return <p>{id}</p>;`),
    ).toMatchObject([{ code: "SW110" }]);
    expect(
      diagnose(`  const id = lib.make()(props.cat);
  return <p>{id}</p>;`),
    ).toMatchObject([{ code: "SW110" }]);
  });

  it("stays quiet for intentional or non-reactive one-time reads", () => {
    const quiet = [
      `  const id = nextId(props.cat);
  return <p>{props.title}</p>;`,
      `  const thing = useThing(props.cat);
  return <p>{thing}</p>;`,
      `  const thing = lib.useThing(props.cat);
  return <p>{thing}</p>;`,
      `  const thing = lib.createThing(props.cat);
  return <p>{thing}</p>;`,
      `  const getter = () => props.cat;
  return <p>{getter()}</p>;`,
      `  const doubled = computed(() => props.cat + props.cat);
  return <p>{doubled.value}</p>;`,
      `  const label = format("fixed");
  return <p>{label}</p>;`,
      `  /* sinwan-snapshot */ const id = nextId(props.cat);
  return <p>{id}</p>;`,
    ];
    for (const body of quiet) expect(diagnose(body)).toEqual([]);
    expect(
      diagnose(
        `  const id = nextId(props.cat);
  return <p>{id}</p>;`,
        { dev: false },
      ),
    ).toEqual([]);
  });
});
