import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { homeOf, prepareHome } from "./paths.ts";

const PKG = "/opt/goatboard";
const USER = "/home/ana";

test("a checkout keeps its state in the checkout, and board.db where the server starts", () => {
  assert.deepEqual(homeOf({}, true, PKG, USER), { home: PKG, db: "board.db", separate: false });
});

test("an installed package keeps its state in ~/.goatboard", () => {
  assert.deepEqual(homeOf({}, false, PKG, USER), { home: "/home/ana/.goatboard", db: "/home/ana/.goatboard/board.db", separate: true });
});

test("BOARD_HOME wins, for a checkout too, and moves the database with it", () => {
  for (const fromSource of [true, false])
    assert.deepEqual(homeOf({ BOARD_HOME: "/srv/board" }, fromSource, PKG, USER), {
      home: "/srv/board",
      db: "/srv/board/board.db",
      separate: true,
    });
});

test("BOARD_DB still wins over the home", () => {
  assert.equal(homeOf({ BOARD_DB: "/tmp/x.db" }, false, PKG, USER).db, "/tmp/x.db");
  assert.equal(homeOf({ BOARD_HOME: "/srv/board", BOARD_DB: "/tmp/x.db" }, true, PKG, USER).db, "/tmp/x.db");
});

test("an empty BOARD_HOME is ignored", () => {
  assert.equal(homeOf({ BOARD_HOME: "" }, false, PKG, USER).home, "/home/ana/.goatboard");
});

test("prepareHome makes a private home and copies the default agents once", () => {
  const tmp = mkdtempSync(join(tmpdir(), "goatboard-home-"));
  const defaults = join(tmp, "package-agents");
  mkdirSync(defaults);
  writeFileSync(join(defaults, "dev.md"), "default dev");
  writeFileSync(join(defaults, "planner.md"), "default planner");
  writeFileSync(join(defaults, "notes.txt"), "not an agent");
  const home = join(tmp, ".goatboard");
  const agents = join(home, "agents");

  prepareHome(home, agents, defaults);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(agents).sort(), ["dev.md", "planner.md"]);

  // the person's edits and deletions survive: an existing agents folder is never touched again
  writeFileSync(join(agents, "dev.md"), "my dev");
  writeFileSync(join(defaults, "reviewer.md"), "new default");
  prepareHome(home, agents, defaults);
  assert.equal(readFileSync(join(agents, "dev.md"), "utf8"), "my dev");
  assert.deepEqual(readdirSync(agents).sort(), ["dev.md", "planner.md"]);
});

test("prepareHome without default agents just makes the home", () => {
  const tmp = mkdtempSync(join(tmpdir(), "goatboard-home-"));
  prepareHome(join(tmp, "h"), join(tmp, "h", "agents"), join(tmp, "missing"));
  assert.deepEqual(readdirSync(join(tmp, "h")), []);
});
