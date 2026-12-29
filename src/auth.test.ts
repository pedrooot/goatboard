import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { cookieOf, identify, issueRunToken, loadBoardToken, revokeRunToken, secretOf } from "./auth.ts";

const dir = mkdtempSync(join(tmpdir(), "goatboard-auth-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("board token", () => {
  test("is created once, only readable by its owner, and kept across restarts", () => {
    const file = join(dir, "board.token");
    const token = loadBoardToken(file);
    assert.ok(token.length >= 40);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadBoardToken(file), token);
  });

  test("a loosened file is tightened again", () => {
    const file = join(dir, "loose.token");
    writeFileSync(file, `${"x".repeat(43)}\n`, { mode: 0o644 });
    assert.equal(loadBoardToken(file), "x".repeat(43));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test("a symlink is never followed, and BOARD_TOKEN must be long enough to be a secret", () => {
    const target = join(dir, "elsewhere.token");
    writeFileSync(target, `${"y".repeat(43)}\n`, { mode: 0o600 });
    const link = join(dir, "link.token");
    symlinkSync(target, link);
    assert.throws(() => loadBoardToken(link), /cannot read the board token/);
    assert.throws(() => loadBoardToken(join(dir, "unused.token"), { BOARD_TOKEN: "short" }), /shorter than 32/);
    assert.equal(loadBoardToken(join(dir, "unused.token"), { BOARD_TOKEN: "z".repeat(40) }), "z".repeat(40));
  });

  test("a file too short to be a secret is replaced", () => {
    const file = join(dir, "short.token");
    writeFileSync(file, "abc\n");
    const token = loadBoardToken(file);
    assert.notEqual(token, "abc");
    assert.equal(readFileSync(file, "utf8").trim(), token);
  });
});

describe("identify", () => {
  const board = "b".repeat(43);

  test("the board token is the owner; anything else is nobody", () => {
    assert.deepEqual(identify(board, board), { kind: "owner" });
    assert.equal(identify(undefined, board), null);
    assert.equal(identify("", board), null);
    assert.equal(identify("wrong", board), null);
  });

  test("a run token is its agent until it is revoked", () => {
    const token = issueRunToken({ agent: "dev", role: "dev", run_id: 7 });
    assert.deepEqual(identify(token, board), { kind: "run", agent: "dev", role: "dev", run_id: 7 });
    revokeRunToken(token);
    assert.equal(identify(token, board), null);
  });

  test("reads the bearer header; the UI's cookie is read apart, by name", () => {
    assert.equal(secretOf(new Headers({ authorization: "Bearer abc" })), "abc");
    assert.equal(secretOf(new Headers({ cookie: "theme=dark; board_session_7777=xyz" })), undefined, "a cookie is no bearer token");
    assert.equal(cookieOf(new Headers({ cookie: "theme=dark; board_session_7777=xyz" }), "board_session_7777"), "xyz");
    assert.equal(cookieOf(new Headers({ cookie: "board_session_7778=xyz" }), "board_session_7777"), undefined);
    assert.equal(secretOf(new Headers({ authorization: "Basic abc" })), undefined);
    assert.equal(secretOf(new Headers()), undefined);
  });
});
