import { describe, expect, it } from "bun:test";
import * as path from "path";

import { analyzeProject } from "../src/analyze";
import { transformJSX } from "../src/transform";

const OPTIONS = { hoist: false, explicitBindings: false, derivedLocals: true, dev: false };

function resolve(files: Record<string, string>) {
  return (source: string, fromFile: string) => {
    const resolved = path.resolve(path.dirname(fromFile), source);
    return files[`${resolved}.tsx`] ? `${resolved}.tsx` : null;
  };
}

const RESIZER = `
  import { cc } from "sinwan/component";
  import { Show } from "sinwan/control-flow";
  export const Resizer = cc((props) => <Show when={props.visible !== false}><b /></Show>);
`;

describe("props passed on by a component no JSX in the graph calls", () => {
  it("stay reactive in the project analysis (a component used through a map)", () => {
    const files: Record<string, string> = {
      "/project/Resizer.tsx": RESIZER,
      "/project/Card.tsx": `
        import { cc } from "sinwan/component";
        import { Resizer } from "./Resizer";
        const Card = cc((props) => <div><Resizer visible={props.selected} /></div>);
        export const nodeTypes = { card: Card };
      `,
    };
    const project = analyzeProject({ root: "/project", resolve: resolve(files), files });
    expect(project.reactiveProps.get("/project/Resizer.tsx")?.get("Resizer")).toEqual(new Set(["visible"]));
  });

  it("stay reactive when the callee is compiled with that analysis", () => {
    const files: Record<string, string> = {
      "/project/Resizer.tsx": RESIZER,
      "/project/Card.tsx": `
        import { cc } from "sinwan/component";
        import { Resizer } from "./Resizer";
        export const Card = cc((props) => <div><Resizer visible={props.selected} /></div>);
      `,
    };
    const project = analyzeProject({ root: "/project", resolve: resolve(files), files });
    const code = transformJSX(RESIZER, "/project/Resizer.tsx", { ...OPTIONS, analyzeMetadata: project.reactiveProps }).code;
    expect(code).toMatch(/when=\{\(\) => (_\$unwrap\(props\)|props)\.visible !== false\}/);
  });

  it("stay reactive in a single file, for local and exported callers", () => {
    const code = transformJSX(
      `
        import { cc } from "sinwan/component";
        import { Show } from "sinwan/control-flow";
        const Local = cc((props) => <Show when={props.visible !== false}><b /></Show>);
        const Shown = cc((props) => <Show when={props.shown}><i /></Show>);
        const Card = cc((props) => <div><Local visible={props.selected} /></div>);
        export const Panel = cc((props) => <section><Shown shown={props.open} /></section>);
        export const nodeTypes = { card: Card };
      `,
      "/app/card.tsx",
      OPTIONS,
    ).code;
    expect(code).toMatch(/when=\{\(\) => (_\$unwrap\(props\)|props)\.visible !== false\}/);
    expect(code).toMatch(/when=\{\(\) => (_\$unwrap\(props\)|props)\.shown\}/);
  });

  it("keep a prop static when every caller passes a plain value", () => {
    const files: Record<string, string> = {
      "/project/Resizer.tsx": RESIZER,
      "/project/Card.tsx": `
        import { cc } from "sinwan/component";
        import { Resizer } from "./Resizer";
        const Card = cc(() => <div><Resizer visible={false} /></div>);
        export const nodeTypes = { card: Card };
      `,
    };
    const project = analyzeProject({ root: "/project", resolve: resolve(files), files });
    expect(project.reactiveProps.get("/project/Resizer.tsx")?.get("Resizer")).toEqual(new Set());
  });
});
