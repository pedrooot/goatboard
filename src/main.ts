#!/usr/bin/env node
/**
 * The `goatboard` command: with no arguments (or `serve`), starts the board; `--version` prints the version;
 * anything else is a `board` CLI command (`goatboard ls`, `goatboard add "…"`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_DIR } from "./paths.ts";

const cmd = process.argv[2];
if (cmd === "--version" || cmd === "-v") {
  console.log(JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")).version);
} else if (cmd === undefined || cmd === "serve" || cmd === "start") {
  await import("./server.ts");
} else {
  await import("./cli.ts");
}
