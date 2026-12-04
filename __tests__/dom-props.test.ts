// DOM props in hoisted templates (1.5.1): `className` is `class`, content
// props (`innerHTML`, `dangerouslySetInnerHTML`) are slots instead of
// attributes, static style numbers get `px`, and an intrinsic element's
// handler that depends on reactive state is picked when the event fires.
import { describe, expect, test } from "bun:test";

import { transformJSX } from "../src/index";
import { isUnitlessStyleProperty, numericStyleValue } from "../src/style-units";

const compile = (jsx: string, prelude = "") =>
  transformJSX(
    `import { cc } from "sinwan/component";
import { signal } from "sinwan/reactivity";
${prelude}
export const A = cc((props: { html: string; onSave: () => void }) => ${jsx});`,
    "/app/A.tsx",
  ).code;

const templateHtml = (code: string) => /html: "((?:[^"\\]|\\.)*)"/.exec(code)?.[1]?.replace(/\\"/g, '"');

describe("className", () => {
  test("a static className is written as class", () => {
    expect(templateHtml(compile(`<p className="note" />`))).toBe('<p class="note"></p>');
  });

  test("a dynamic className gets no placeholder attribute", () => {
    const code = compile(`<p className={props.html} />`);
    expect(templateHtml(code)).toBe("<p></p>");
    expect(code).toContain('name: "className"');
  });
});

describe("content props", () => {
  test("a static innerHTML becomes a slot with the string, never an attribute", () => {
    const code = compile(`<div innerHTML="<b>raw</b>" />`);
    expect(templateHtml(code)).toBe("<div></div>");
    expect(code).toContain('{ path: [], type: "attr", name: "innerHTML" }');
    expect(code).toContain('"<b>raw</b>"');
  });

  test("dangerouslySetInnerHTML is a slot without a placeholder", () => {
    const code = compile(`<section><i dangerouslySetInnerHTML={{ __html: props.html }} /></section>`);
    expect(templateHtml(code)).toBe("<section><i></i></section>");
    expect(code).toContain('{ path: [0], type: "attr", name: "dangerouslySetInnerHTML" }');
  });
});

describe("static style numbers", () => {
  test("numbers get px except unitless properties, 0 and custom properties", () => {
    expect(templateHtml(compile(`<p style={{ fontSize: 12, opacity: 0.5, zIndex: 2, margin: 0, "--gap": 4 }} />`))).toBe(
      '<p style="font-size:12px;opacity:0.5;z-index:2;margin:0;--gap:4"></p>',
    );
  });

  test("the unit rules", () => {
    expect(numericStyleValue("lineHeight", 1.5)).toBe("1.5");
    expect(numericStyleValue("width", Number.POSITIVE_INFINITY)).toBe("Infinity");
    expect(isUnitlessStyleProperty("-webkit-line-clamp")).toBe(true);
    expect(isUnitlessStyleProperty("WebkitLineClamp")).toBe(true);
    expect(isUnitlessStyleProperty("font-size")).toBe(false);
  });
});

describe("event handlers chosen by reactive state", () => {
  const prelude = `const mode = signal("a"); const save = () => "save"; const cancel = () => "cancel";`;

  test("are wrapped in a dispatcher that picks the handler when the event fires", () => {
    const code = compile(`<button onclick={mode.value === "a" ? save : cancel}>x</button>`, prelude);
    expect(code).toContain("(_$event) => {");
    expect(code).toContain('const _$handler = mode.value === "a" ? save : cancel;');
    expect(code).toContain("_$handler.call(_$event.currentTarget, _$event)");
  });

  test("a prop read is also picked at event time", () => {
    expect(compile(`<button onclick={props.onSave}>x</button>`)).toContain("const _$handler = props.onSave;");
  });

  test("plain handlers are left as written", () => {
    const code = compile(`<div><a onclick={save}>a</a><b onclick={() => save()}>b</b></div>`, prelude);
    expect(code).not.toContain("_$handler");
  });

  test("component callback props are left alone", () => {
    const code = compile(`<Child onPress={mode.value === "a" ? save : cancel} />`, `${prelude} const Child = cc((p: { onPress: () => void }) => <i />);`);
    expect(code).not.toContain("_$handler");
  });

  test("the dispatcher calls the current handler with the element as this", () => {
    const code = compile(`<button onclick={mode.value === "a" ? save : cancel}>x</button>`, prelude);
    const fn = /(\(_\$event\) => \{[\s\S]*?\n\t\})/.exec(code)?.[1];
    expect(fn).toBeDefined();
    const mode = { value: "a" };
    const calls: unknown[] = [];
    const save = function (this: unknown, e: unknown) { calls.push(["save", this, e]); return "saved"; };
    const cancel = () => "cancelled";
    const dispatcher = new Function("mode", "save", "cancel", `return ${fn};`)(mode, save, cancel) as (e: unknown) => unknown;
    const event = { currentTarget: "the-button" };
    expect(dispatcher(event)).toBe("saved");
    expect(calls).toEqual([["save", "the-button", event]]);
    mode.value = "b";
    expect(dispatcher(event)).toBe("cancelled");
    const none = new Function("mode", "save", "cancel", `return ${fn};`)(mode, null, null) as (e: unknown) => unknown;
    expect(none(event)).toBeUndefined();
  });
});
