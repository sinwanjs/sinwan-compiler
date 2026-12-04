#!/usr/bin/env bun
/**
 * The `sinwan` binary (`package.json` "bin"): `sinwan analyze [root] [outFile]`.
 * Its own entry so `import.meta.main` is true when run, whatever chunks the
 * bundle splits `cli.ts` into.
 */
import { runCliIfMain } from "./cli";

runCliIfMain(import.meta.main);
