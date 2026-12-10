import { describe, expect, it } from "bun:test";

import { transformJSX } from "../src/transform";

const OPTIONS = { hoist: false, explicitBindings: false, derivedLocals: true, dev: true };

function diagnose(body: string, options: Partial<typeof OPTIONS> = {}): string[] {
  const seen: string[] = [];
  transformJSX(
    `import { cc } from "sinwan/component";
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
