import { describe, expect, it } from "bun:test";

import { transformJSX } from "../src/transform";

const OPTIONS = { hoist: false, explicitBindings: false, derivedLocals: true, dev: true };

function diagnose(body: string, options: Partial<typeof OPTIONS> = {}): string[] {
  const seen: string[] = [];
  transformJSX(
    `import { cc, getRawProps, getSpreadProps } from "sinwan/component";
    import { computed, signal } from "sinwan/reactivity";
    import { getBezierPath } from "sinflow";
    export const Edge = cc((props) => {
      ${body}
    });`,
    "/app/edge.tsx",
    { ...OPTIONS, ...options, onDiagnostic: (diagnostic) => seen.push(`${diagnostic.code} ${diagnostic.message}`) },
  );
  return seen;
}

describe("SW110 for destructured snapshots", () => {
  it("reports the destructured locals used in JSX", () => {
    expect(diagnose(`const [path, labelX, unused] = getBezierPath(props);\n      return <g><path d={path} /><text x={labelX} /></g>;`)).toEqual([
      'SW110 destructured locals "path", "labelX" are read once: derived locals do not cover destructuring.',
    ]);
    expect(diagnose(`const { label } = props.data;\n      return <b>{label}</b>;`)).toEqual([
      'SW110 destructured local "label" is read once: derived locals do not cover destructuring.',
    ]);
  });

  it("stays quiet for snapshots on purpose, values not used in JSX, plain values, and outside development", () => {
    expect(diagnose(`/* sinwan-snapshot */ const [path] = getBezierPath(props);\n      return <path d={path} />;`)).toEqual([]);
    expect(diagnose(`const [path] = /* sinwan-snapshot */ getBezierPath(props);\n      return <path d={path} />;`)).toEqual([]);
    expect(diagnose(`const [path] = getBezierPath(props);\n      console.log(path);\n      return <path />;`)).toEqual([]);
    expect(diagnose(`const [a, b] = [1, 2];\n      return <i>{a + b}</i>;`)).toEqual([]);
    expect(diagnose(`const [path] = getBezierPath(props);\n      return <path d={path} />;`, { dev: false })).toEqual([]);
  });
});

describe("SW110 for reactive containers and raw props", () => {
  const quiet = (body: string) =>
    diagnose(`const local = signal(false);\n      ${body}`).filter((line) => !line.startsWith("SW110 derived local \"local\""));

  it("does not report a choice between signals and computeds, or destructured raw props", () => {
    expect(quiet(`const open = "open" in props ? computed(() => Boolean(props.open)) : local;\n      return <i>{open.value}</i>;`)).toEqual([]);
    expect(quiet(`const controlled = computed(() => props.open);\n      const open = isControlled(props) ? controlled || local : local;\n      return <i>{open.value}</i>;`)).toEqual([]);
    expect(quiet(`const { children, ...rest } = getRawProps(props);\n      return <b {...rest}>{children}</b>;`)).toEqual([]);
    expect(quiet(`const { title } = getSpreadProps(props);\n      return <b>{title}</b>;`)).toEqual([]);
  });

  it("still reports a choice that yields a plain value", () => {
    expect(quiet(`const open = props.controlled ? getBezierPath(props) : local;\n      return <i>{open}</i>;`)).toEqual([
      'SW110 derived local "open" is read once: its initializer is not a read the compiler can re-run.',
    ]);
  });
});
