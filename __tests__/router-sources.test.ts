// sinwan-router as a reactive source (1.5.1, with sinwan-router 2.0.0): the
// router (`useRouter()`, `createRouter()`) and the live views `useParams()`
// and `useSearchParams()` are read like stores, so `{router.path}`,
// `{params.id}` and `{query.get("q")}` update; handlers stay as written.
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { transformJSX } from "../src/index";

const slots = (code: string) =>
  /createTemplate\(_\$tmpl_\d+, \[(.*?)\]\)/s.exec(code)?.[1]?.replace(/\s+/g, " ").trim();

describe("sinwan-router reads", () => {
  test("useRouter, useParams, useSearchParams results and a module-level router", () => {
    const code = transformJSX(
      `import { createRouter, useParams, useRouter, useSearchParams } from "sinwan-router";
const appRouter = createRouter([]);
export function Bar() {
  const router = useRouter();
  const params = useParams();
  const query = useSearchParams();
  return <nav onclick={() => router.navigate("/")}><i>{router.path}</i><b>{params.id}</b><s>{query.get("q")}</s><u>{appRouter.path}</u></nav>;
}`,
      "/app/Bar.tsx",
    ).code;
    expect(slots(code)).toBe(
      '() => router.navigate("/"), () => router.path, () => params.id, () => query.get("q"), () => appRouter.path',
    );
  });

  test("an imported router instance", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "router-sources-"));
    fs.writeFileSync(path.join(root, "router.ts"), `import { createRouter } from "sinwan-router";\nexport const router = createRouter([]);`);
    const code = transformJSX(
      `import { router } from "./router";\nexport function A() { return <p>{router.path}</p>; }`,
      path.join(root, "A.tsx"),
    ).code;
    expect(slots(code)).toBe("() => router.path");
  });

  test("the hooks run during setup; a router passed whole is not wrapped", () => {
    const code = transformJSX(
      `import { useRouter } from "sinwan-router";
import { Child } from "./child";
export function A() {
  const router = useRouter();
  return <section><Child router={router} /></section>;
}`,
      "/app/A.tsx",
    ).code.replace(/\s+/g, " ");
    expect(code).toContain("const router = useRouter();");
    expect(code).toContain("<Child router={router} />");
  });
});
