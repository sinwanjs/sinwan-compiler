#!/usr/bin/env bun
import * as path from "path";

const testsDir = path.resolve(import.meta.dir, "../__tests__");
const files = [
  "analyze.test.ts",
  "cache.test.ts",
  "ast-facade.test.ts",
  "cli.test.ts",
  "exports.test.ts",
  "live-cc-destructure.test.ts",
  "oxc-spike.test.ts",
  "reactive-wrap-api.test.ts",
  "transform.test.ts",
  "compiler-1-0-review.test.ts",
  "auto-cc.test.ts",
  "tsconfig-paths.test.ts",
  "reactive-imports.test.ts",
  "image-options-plan.test.ts",
  "image-pipeline.test.ts",
  "image-handler.test.ts",
  "image-transform.test.ts",
  "ast-paths.test.ts",
  "transform-edges.test.ts",
  "analyze-config.test.ts",
  "diagnostics.test.ts",
  "dom-props.test.ts",
  "react-hooks.test.ts",
  "agents-docs.test.ts",
  "doc-findings.test.ts",
  "sinway-stores.test.ts",
  "router-sources.test.ts",
  "auto-cc-import-alias.test.ts",
  "static-prop-signal-value.test.ts",
  "static-prop-method-calls.test.ts",
  "prop-helpers.test.ts",
  "well-known-reads.test.ts",
  "uncalled-component-props.test.ts",
  "partial-graph-props.test.ts",
  "destructured-snapshot.test.ts",
  "comment-attach-scale.test.ts",
  "store-binding-in-jsx.test.ts",
  "transform-cache.test.ts",
  "transform-pool.test.ts",
].map((file) => path.join(testsDir, file));

const result = Bun.spawnSync({
  cmd: ["bun", "test", "--coverage", ...files],
  cwd: path.resolve(import.meta.dir, ".."),
  stdout: "inherit",
  stderr: "inherit",
});

process.exit(result.exitCode ?? 1);
