// Regression: a prop the analysis proves static (the parent always passes the
// same local) can still be a signal. Reading `.value` on it is a reactive
// read and must stay wrapped. 1.5.1's static-prop analysis read
// `props.visible.value` once, so sinwan-ui's Select scroll chevrons never
// updated (`data-state` stayed "hidden").
import { describe, expect, it } from "bun:test";

import { transformJSX } from "../src/transform";

const OPTIONS = { hoist: true, explicitBindings: false, derivedLocals: true, dev: false };

function compile(code: string) {
  return transformJSX(code, "Select.tsx", OPTIONS).code;
}

const SOURCE = `
  import { cc } from "sinwan/component";
  import { signal } from "sinwan/reactivity";

  const flags = { up: signal(false), api: { flag: signal(true) } };
  function useScroll(which) {
    return which === "up" ? flags.up : flags.api;
  }

  const ScrollButton = cc(function ScrollButton(props) {
    return (
      <div data-slot={props.slot} data-state={props.visible.value ? "visible" : "hidden"} data-deep={props.api.flag.value}>
        {props.label}
      </div>
    );
  });

  function ScrollUp({ class: className }) {
    const visible = useScroll("up");
    const api = useScroll("api");
    return <ScrollButton class={className} slot="up" visible={visible} api={api} label="Up" />;
  }

  export { ScrollUp };
`;

describe("static props that hold a signal", () => {
  it("keeps `props.x.value` reactive with derived locals off", () => {
    const code = transformJSX(SOURCE, "Select.tsx", { ...OPTIONS, derivedLocals: false }).code;
    expect(code).toMatch(/\(\) => (_\$unwrap\(props\)|props)\.visible\.value/);
    expect(code).toMatch(/\(\) => (_\$unwrap\(props\)|props)\.api\.flag\.value/);
    expect(code).not.toMatch(/\(\) => (_\$unwrap\(props\)|props)\.slot/);
  });

  it("keeps `props.x.value` reactive while plain static props stay plain", () => {
    const code = compile(SOURCE);
    expect(code).toMatch(/\(\) => _\$unwrap\(props\)\.visible\.value \? "visible" : "hidden"|\(\) => props\.visible\.value \? "visible" : "hidden"/);
    expect(code).toMatch(/\(\) => (_\$unwrap\(props\)|props)\.api\.flag\.value/);
    // A static prop without `.value` is still read once.
    expect(code).not.toMatch(/\(\) => (_\$unwrap\(props\)|props)\.slot/);
  });
});
