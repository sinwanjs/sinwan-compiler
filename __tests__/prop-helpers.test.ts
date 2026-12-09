import { describe, expect, it } from "bun:test";

import { transformJSX } from "../src/transform";

/** Compiles without template hoisting so bindings stay on their JSX attributes. */
function compile(code: string, derivedLocals = false): string {
  return transformJSX(code, "Box.tsx", { hoist: false, dev: false, derivedLocals }).code;
}

describe("local helpers that read props", () => {
  it("wraps a helper over props in an attribute without derivedLocals", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      export const Box = cc((props: { size?: string }) => {
        const small = () => props.size === "sm";
        return <div class={small() ? "a" : "b"} />;
      });
    `);
    expect(out).toContain(`class={() => small() ? "a" : "b"}`);
  });

  it("wraps a helper over props in a control-flow prop", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      import { Show } from "sinwan/control-flow";
      export const Box = cc((props: { size?: string }) => {
        const small = () => props.size === "sm";
        return <Show when={!small()}><span /></Show>;
      });
    `);
    expect(out).toContain("when={() => !small()}");
  });

  it("wraps a helper over a destructured prop", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      export const Box = cc(({ size }: { size?: string }) => {
        const small = () => size === "sm";
        return <div class={small() ? "a" : "b"} />;
      });
    `);
    expect(out).toContain(`class={() => small() ? "a" : "b"}`);
  });

  it("wraps a helper that calls another helper over props", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      export const Box = cc((props: { size?: string }) => {
        const label = () => (small() ? "small" : "large");
        const small = () => props.size === "sm";
        return <p>{label()}</p>;
      });
    `);
    expect(out).toContain("{() => label()}");
  });

  it("keeps a helper over a prop proved static eager", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      const Box = cc((props: { size?: string }) => {
        const small = () => props.size === "sm";
        return <div class={small() ? "a" : "b"} />;
      });
      export const App = cc(() => <Box size="sm" />);
    `);
    expect(out).toContain(`class={small() ? "a" : "b"}`);
    expect(out).not.toContain("() => small()");
  });

  it("keeps a helper with no reactive reads eager", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      export const Box = cc((props: { size?: string }) => {
        const greet = () => "hello";
        return <p title={props.size}>{greet()}</p>;
      });
    `);
    expect(out).not.toContain("() => greet()");
  });

  it("makes a child prop reactive when a parent passes a helper over its reactive props", () => {
    const out = compile(`
      import { cc } from "sinwan/component";
      import { signal } from "sinwan/reactivity";
      const Child = cc((props: { small?: boolean }) => <div class={props.small ? "a" : "b"} />);
      const Parent = cc((props: { size?: string }) => {
        const small = () => props.size === "sm";
        return <Child small={small()} />;
      });
      export const App = cc(() => {
        const size = signal("lg");
        return <Parent size={size.value} />;
      });
    `);
    expect(out).toContain("small={() => small()}");
    expect(out).toContain(`class={() => _$unwrap(props).small ? "a" : "b"}`);
  });

  it("compiles the same with derivedLocals", () => {
    const code = `
      import { cc } from "sinwan/component";
      export const Box = cc((props: { size?: string }) => {
        const small = () => props.size === "sm";
        return <div class={small() ? "a" : "b"} />;
      });
    `;
    expect(compile(code, true)).toContain(`class={() => small() ? "a" : "b"}`);
  });
});

describe("static props with derived locals", () => {
  it("reads a prop that only receives literals once", () => {
    const out = compile(
      `
      import { cc } from "sinwan/component";
      const Child = cc((props: { title?: string }) => <h1>{props.title}</h1>);
      export const App = cc(() => <Child title="Hello" />);
    `,
      true,
    );
    expect(out).toContain("<h1>{props.title}</h1>");
  });

  it("keeps a forwarded static prop plain in the grandchild", () => {
    const out = compile(
      `
      import { cc } from "sinwan/component";
      const Parent = cc(() => <Child title="Hello" />);
      const Child = cc(({ title }) => <GrandChild title={title} />);
      const GrandChild = cc(({ title }) => <h1>{title}</h1>);
    `,
      true,
    );
    expect(out).toContain("<h1>{props.title}</h1>");
  });
});
