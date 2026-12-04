// sinway stores in JSX (1.5.1, found while writing the sinway agent docs):
// - the item parameter of a render callback over a store list
//   (`<For each={state.todos}>{(t) => …}`, `state.todos.map((t) => …)`) is a
//   store value: `t.title` is a reactive read;
// - `persistStore` is a store factory like `createStore`;
// - `api.store.x` (the third element of `createStore`) is a store read.
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { transformJSX } from "../src/index";

const compile = (source: string, file = "/app/A.tsx") => transformJSX(source, file).code.replace(/\s+/g, " ");

describe("store list items", () => {
  test("For and .map callbacks over a component store", () => {
    const code = compile(`import { createStore } from "sinway";
import { For } from "sinwan/control-flow";
export function A() {
  const [state] = createStore({ todos: [{ title: "a" }] });
  return <ul><For each={state.todos}>{(t) => <li>{t.title}</li>}</For>{state.todos.map((t) => <b>{t.title}</b>)}</ul>;
}`);
    expect(code).toContain("{(t) => _$createTemplate(_$tmpl_1, [() => t.title])}");
    expect(code).toContain("state.todos.map((t) => _$createTemplate(_$tmpl_2, [() => t.title]))");
  });

  test("module-level stores, filtered/sliced views, non-null and optional chains", () => {
    const code = compile(`import { createMutable } from "sinway";
import { For } from "sinwan/control-flow";
const cart = createMutable({ items: [{ name: "a", on: true }] });
export function A() {
  return <ul>
    <For each={cart.items.filter((i) => i.on).slice(0, 5)}>{(i) => <li>{i.name}</li>}</For>
    <For each={cart.items!}>{(i) => <li>{i.name}</li>}</For>
    {cart.items?.map((i) => <b>{i.name}</b>)}
  </ul>;
}`);
    expect(code.match(/\(\) => i\.name/g)?.length).toBe(3);
  });

  test("nested lists: an item's own list is a store list too", () => {
    const code = compile(`import { createStore } from "sinway";
import { For } from "sinwan/control-flow";
const [state] = createStore({ groups: [{ items: [{ name: "a" }] }] });
export function A() {
  return <For each={state.groups}>{(g) => <section>{g.items.map((i) => <p>{i.name}</p>)}</section>}</For>;
}`);
    expect(code).toContain("() => i.name");
  });

  test("lists from props or signals, destructured items, other callbacks stay plain", () => {
    const code = compile(`import { createStore } from "sinway";
import { signal } from "sinwan/reactivity";
import { For, Index } from "sinwan/control-flow";
const rows = signal([{ label: "a" }]);
const [state] = createStore({ todos: [{ title: "a" }] });
const run = (fn: (x: { title: string }) => unknown) => fn;
export function A(props: { items: { name: string }[] }) {
  return <ul>
    <For each={props.items}>{(i) => <li>{i.name}</li>}</For>
    <For each={rows.value}>{(r) => <li>{r.label}</li>}</For>
    <For each={state.todos}>{({ title }) => <li>{title}</li>}</For>
    <Index each={state.todos}>{(t) => <li>{t().title}</li>}</Index>
    <For>{(t) => <li>{t.title}</li>}</For>
    {run((x) => <i>{x.title}</i>)}
  </ul>;
}`);
    expect(code).toContain("[i.name]");
    expect(code).toContain("[r.label]");
    expect(code).toContain("[title]");
    expect(code).toContain("() => t().title");
    expect(code).toContain("[t.title]");
    expect(code).toContain("[x.title]");
  });
});

describe("persistStore and api.store", () => {
  test("local persistStore and createStore handles", () => {
    const code = compile(`import { createStore, persistStore } from "sinway";
export function A() {
  const [bears] = persistStore({ count: 0 }, { name: "b" });
  const [, , api] = createStore({ n: 1 });
  const [, , persistApi] = persistStore({ n: 1 }, { name: "c" });
  return <p>{bears.count}{api.store.n}{api.store}{persistApi.store}</p>;
}`);
    expect(code).toContain("[ () => bears.count, () => api.store.n, api.store, persistApi.store ]");
  });

  test("module-level and imported handles; a list under api.store", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sinway-stores-"));
    fs.writeFileSync(
      path.join(root, "stores.ts"),
      `import { createStore, persistStore } from "sinway";
export const [todos, setTodos, todosApi] = createStore({ list: [{ title: "a" }] });
export const [bears] = persistStore({ count: 0 }, { name: "b" });`,
    );
    const code = compile(
      `import { For } from "sinwan/control-flow";
import { bears, todosApi } from "./stores";
export function A() {
  return <ul>{bears.count}{todosApi.store.list.length}<For each={todosApi.store.list}>{(t) => <li>{t.title}</li>}</For></ul>;
}`,
      path.join(root, "A.tsx"),
    );
    expect(code).toContain("() => bears.count");
    expect(code).toContain("() => todosApi.store.list.length");
    expect(code).toContain("() => t.title");
  });

  test("a local that shadows a module-level handle is not the handle", () => {
    const code = compile(`import { createStore } from "sinway";
const [, , api] = createStore({ n: 1 });
export function A() {
  const api = { store: { n: 2 } };
  return <p>{api.store.n}</p>;
}`);
    expect(code).toContain("[api.store.n]");
  });

  test("a handle's store read passed to a local component makes that prop reactive", () => {
    const code = compile(`import { cc } from "sinwan/component";
import { createStore } from "sinway";
const Child = cc((props: { n: number; label: string }) => <p>{props.n}{props.label}</p>);
export function A() {
  const [, , api] = createStore({ n: 1 });
  return <Child n={api.store.n} label={api.name ?? ""} />;
}`);
    expect(code).toContain("[() => _$unwrap(props).n, props.label]");
  });
});
