import { describe, expect, it } from "bun:test";

import { transformJSX } from "../src/transform";

const OPTIONS = { hoist: false, explicitBindings: false, derivedLocals: true, dev: false };

const SOURCE = `
  import { cc } from "sinwan/component";
  import { signal } from "sinwan/reactivity";

  const size = signal(1);
  const box = { size: () => size.value, at: (index) => index * size.value, make: () => () => {} };
  const label = () => String(size.value);

  const Child = cc((p) => <i>{p.w}</i>);

  const Parent = cc((props) => (
    <div title={props.box.size()} data-at={props.box.at(2)} data-label={props.getLabel()} data-slot={props.slot} onclick={props.box.make()}>
      <Child w={props.box.size()} />
    </div>
  ));

  export const App = cc(() => <Parent box={box} getLabel={label} slot="main" />);
`;

function compile(derivedLocals: boolean): string {
  return transformJSX(SOURCE, "/app/repro.tsx", { ...OPTIONS, derivedLocals }).code;
}

const PROPS = "(_\\$unwrap\\(props\\)|props)";

describe("zero-argument calls on a prop proved static", () => {
  for (const derivedLocals of [true, false]) {
    describe(`derivedLocals: ${derivedLocals}`, () => {
      const code = compile(derivedLocals);

      it("wraps a method call on the prop's value, in DOM attributes and component props", () => {
        expect(code).toMatch(new RegExp(`title=\\{\\(\\) => ${PROPS}\\.box\\.size\\(\\)\\}`));
        expect(code).toMatch(new RegExp(`<Child w=\\{\\(\\) => ${PROPS}\\.box\\.size\\(\\)\\}`));
      });

      it("wraps a call of the prop itself", () => {
        expect(code).toMatch(new RegExp(`data-label=\\{\\(\\) => ${PROPS}\\.getLabel\\(\\)\\}`));
      });

      it("keeps plain reads and calls with arguments as one-time reads", () => {
        expect(code).toMatch(new RegExp(`data-slot=\\{${PROPS}\\.slot\\}`));
        expect(code).toMatch(new RegExp(`data-at=\\{${PROPS}\\.box\\.at\\(2\\)\\}`));
      });

      it("compiles an event handler call as it does without the analysis", () => {
        const withoutCallSite = transformJSX(SOURCE.replace(/export const App[^\n]*/, ""), "/app/repro.tsx", {
          ...OPTIONS,
          derivedLocals,
        }).code;
        const handler = (source: string) => source.slice(source.indexOf("onclick="), source.indexOf("}}>") + 3);
        expect(handler(code)).toBe(handler(withoutCallSite));
        expect(handler(code)).toMatch(new RegExp(`const _\\$handler = ${PROPS}\\.box\\.make\\(\\)`));
      });
    });
  }
});
