// Regression: an import / export specifier's *other-module* name is not a
// reference to a local binding of the same name. It used to be, so auto-cc
// skipped `function X …; export { X }` when the file imported `X as XPrimitive`
// (`isReadBeforeDeclaration` saw the import as a read of `X` before it was
// declared), and the component ran as a plain function.
import { describe, expect, it } from "bun:test";

import { parse, traverse, type NodePath } from "../src/ast";
import { transformJSX } from "../src/transform";

function compile(code: string) {
  return transformJSX(code, "Parts.tsx", { hoist: true }).code;
}

/** Reference count of the top-level binding `name` (read at `probe()`). */
function references(code: string, name: string): number {
  let count = -1;
  traverse(parse(code), {
    CallExpression(path: NodePath) {
      const callee = path.node.callee as { type: string; name?: string };
      if (callee.type === "Identifier" && callee.name === "probe") {
        count = path.scope.getBinding(name)?.referencePaths.length ?? -1;
      }
    },
  });
  return count;
}

describe("specifier names are not local references", () => {
  it("import { X as Y }: `X` does not reference a local X", () => {
    expect(references(`import { X as Y } from "lib"; function X() {} probe();`, "X")).toBe(0);
    expect(references(`import { X as Y } from "lib"; probe(Y);`, "Y")).toBe(1);
  });

  it("export { A as B }: `B` does not reference a local B; `A` does", () => {
    const code = `function A() {} function B() {} export { A as B2, B as A2 }; probe();`;
    expect(references(code, "A")).toBe(1);
    expect(references(`function A() {} function B() {} export { A as B }; probe();`, "B")).toBe(0);
  });

  it("export { X } from: a re-export does not reference a local X", () => {
    expect(references(`function X() {} export { X } from "./x"; probe();`, "X")).toBe(0);
    expect(references(`function X() {} export { X }; probe();`, "X")).toBe(1);
  });
});

describe("auto-cc with an aliased import of the same name", () => {
  it("wraps `function X; export { X }` when the file imports `X as XPrimitive`", () => {
    const code = compile(`
      import { getRawProps } from "sinwan/component";
      import { RadioGroupItem as RadioGroupItemPrimitive, RadioGroupRoot } from "lib";
      function RadioGroup(props) {
        const { class: className, ...rest } = getRawProps(props);
        return <RadioGroupRoot class={className} {...rest} />;
      }
      function RadioGroupItem(props) {
        const { class: className, ...rest } = getRawProps(props);
        return <RadioGroupItemPrimitive class={className} {...rest} />;
      }
      export { RadioGroup, RadioGroupItem };
    `);
    expect(code).toMatch(/const RadioGroup = cc\(function RadioGroup\(props\)/);
    expect(code).toMatch(/const RadioGroupItem = cc\(function RadioGroupItem\(props\)/);
  });

  it("still skips a component really read before its declaration", () => {
    const code = compile(`
      const parts = { Item };
      function Item(props) { return <li>{props.children}</li>; }
      export { Item, parts };
    `);
    expect(code).not.toMatch(/const Item = cc\(/);
  });
});
