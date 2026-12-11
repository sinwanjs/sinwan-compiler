import { describe, expect, test } from "bun:test";

import { transformJSX } from "../src/index";

const compile = (source: string) => transformJSX(source, "/app/Editor.tsx", { dev: true }).code.replace(/\s+/g, " ");

describe("a sinway store passed whole in JSX", () => {
  test("`state={store}` passes the store itself, without crashing the analysis", () => {
    const code = compile(`import { createStore, persistStore, temporal } from "sinway";
import { cc } from "sinwan/component";
const Child = cc((props) => <b>{props.state.count}</b>);
export const Editor = cc(() => {
  const [graph, setGraph, api] = createStore({ count: 0 }, temporal());
  const [saved] = persistStore({ name: "saved" });
  return <div><Child state={graph} setState={setGraph} history={api.temporal} /><Child state={saved} />{graph.count}</div>;
});`);
    expect(code).toContain("<Child state={graph} setState={setGraph} history={api.temporal} />");
    expect(code).toContain("<Child state={saved} />");
    expect(code).toContain("() => graph.count");
  });

  test("a store destructured from another store still reads live", () => {
    const code = compile(`import { createStore } from "sinway";
import { cc } from "sinwan/component";
export const A = cc(() => {
  const [state] = createStore({ user: { name: "a" } });
  const { user } = state;
  return <p title={user.name}>{state.user.name}</p>;
});`);
    expect(code).toContain("() => user.name");
    expect(code).toContain("() => state.user.name");
  });
});
