// `sinwan/react` hooks in JSX (1.5.1, with sinwan 2.6.1):
// - the hooks that return getters count as reactive sources, so a file that
//   uses only `useReducer`/`useOptimistic`/`useTransition`/… gets reactive
//   JSX (before, `{items().length}` stayed static there);
// - a hook called inside JSX (`id={useId()}`) is not wrapped in a getter: it
//   runs during setup, where hooks must run.
import { describe, expect, test } from "bun:test";

import { transformJSX } from "../src/index";
import { trackReactiveImports } from "../src/reactive-wrap";
import { parse } from "../src/ast/parse";

const slots = (source: string) =>
  /createTemplate\(_\$tmpl_0, \[(.*?)\]\)/s.exec(transformJSX(source, "/app/A.tsx").code)?.[1]?.replace(/\s+/g, " ").trim();

describe("getter-returning react hooks are reactive sources", () => {
  test.each([
    ["useReducer", `const [items] = useReducer(reducer, []);`, `{items().length}`, "() => items().length"],
    ["useOptimistic", `const [shown] = useOptimistic([]);`, `{shown().length}`, "() => shown().length"],
    ["useTransition", `const [pending] = useTransition();`, `{pending() ? "a" : "b"}`, '() => pending() ? "a" : "b"'],
    ["useActionState", `const [state, , pending] = useActionState(act, 0);`, `{state()}{pending() ? 1 : 0}`, "() => state(), () => pending() ? 1 : 0"],
    ["useDeferredValue", `const d = useDeferredValue(q);`, `{d().length}`, "() => d().length"],
    ["useSyncExternalStore", `const v = useSyncExternalStore(sub, get);`, `{v().n}`, "() => v().n"],
    ["useFormStatus", `const { pending } = useFormStatus();`, `{pending() ? "…" : "Go"}`, '() => pending() ? "…" : "Go"'],
  ])("%s alone makes JSX reactive", (hook, setup, child, expected) => {
    const source = `import { ${hook} } from "sinwan/react";
function A() {
  ${setup}
  return <p>${child}</p>;
}`;
    expect(slots(source)).toBe(expected);
  });

  test("they are recorded as reactive imports", () => {
    const names = trackReactiveImports(
      parse(`import { useReducer, useFormStatus, useId } from "sinwan/react";`),
    );
    expect([...names.useState]).toEqual(["useReducer"]);
    expect([...names.reactHooks]).toEqual(["useFormStatus"]);
  });
});

describe("hooks inside JSX run during setup", () => {
  test("a hook call is not wrapped; reactive reads next to it still are", () => {
    const source = `import { useId, useState } from "sinwan/react";
function A() {
  const [n] = useState(0);
  return <p id={useId()}>{n()}</p>;
}`;
    expect(slots(source)).toBe("useId(), () => n()");
  });

  test("a member hook call (`React.useId()`) and a custom hook are not wrapped either", () => {
    const source = `import * as React from "sinwan/react";
import { signal } from "sinwan/reactivity";
const s = signal(0);
const useLabel = () => "label";
function A() {
  return <p id={React.useId()} title={useLabel()}>{s.value}</p>;
}`;
    expect(slots(source)).toBe('React.useId(), useLabel(), () => s.value');
  });

  test("other zero-argument calls are still read as getters", () => {
    const source = `import { signal } from "sinwan/reactivity";
const s = signal(1);
function A() {
  const user = () => s.value;
  return <p>{user()}{useful()}</p>;
}`;
    expect(slots(source)).toBe("() => user(), () => useful()");
  });
});
