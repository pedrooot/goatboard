import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "goatboard-creds-"));
process.env.BOARD_DB = join(dir, "board.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const board = await import("./db.ts");
const credentials = await import("./credentials.ts");

// built here, so that no key-shaped string sits in the source
const SECRET = ["svc", "test", "0123456789abcdefghij"].join("_");
const TOKEN = "t".repeat(43);
const raw = (name: string) =>
  (board.db.prepare("SELECT value FROM settings WHERE key = ?").get(`credential:${name}`) as { value: string } | undefined)?.value;

test("without the board token nothing can be saved or read", () => {
  assert.throws(() => credentials.save("svc", { api_key: SECRET }), /cannot keep credentials/);
  assert.equal(credentials.read("svc"), null);
  assert.throws(() => credentials.unlock("short"), /too short/);
});

test("a credential is kept encrypted, read back, and its event never carries it", () => {
  credentials.unlock(TOKEN);
  const seen: unknown[] = [];
  const listener = (ev: unknown) => seen.push(ev);
  board.bus.on("event", listener);
  credentials.save("svc", { api_key: SECRET, org_id: "org-1" });
  board.bus.off("event", listener);

  assert.ok(raw("svc"));
  assert.ok(!raw("svc")!.includes(SECRET), "not in the database in the clear");
  assert.ok(!raw("svc")!.includes("org-1"));
  assert.ok(!JSON.stringify(seen).includes(SECRET), "not in the event");
  const stored = board.db.prepare("SELECT payload FROM events WHERE type = 'credentials.updated'").all() as { payload: string }[];
  assert.ok(stored.length && stored.every((e) => !e.payload.includes(SECRET)), "not in the audit history");

  assert.deepEqual(credentials.read("svc"), { api_key: SECRET, org_id: "org-1" });
  assert.equal(credentials.status("svc"), "saved");
  assert.equal(credentials.hint(SECRET), "…ghij");
  assert.equal(credentials.hint("short"), "…");
});

test("another board token cannot read it; it says so instead of failing", () => {
  credentials.unlock(TOKEN);
  credentials.save("other", { api_key: SECRET });
  credentials.unlock("u".repeat(43));
  assert.equal(credentials.read("other"), null);
  assert.equal(credentials.status("other"), "unreadable");
  credentials.unlock(TOKEN);
  assert.equal(credentials.status("other"), "saved");
});

test("a changed value, or one moved to another name, is refused", () => {
  credentials.unlock(TOKEN);
  credentials.save("a", { api_key: SECRET });
  const sealed = JSON.parse(raw("a")!);
  // moved to another credential: the name is authenticated
  board.db.prepare("INSERT INTO settings (key, value) VALUES ('credential:b', ?)").run(JSON.stringify(sealed));
  credentials.unlock(TOKEN);
  assert.equal(credentials.read("b"), null);
  // a flipped byte
  const data = Buffer.from(sealed.data, "base64");
  data[0] ^= 1;
  board.db.prepare("UPDATE settings SET value = ? WHERE key = 'credential:a'").run(JSON.stringify({ ...sealed, data: data.toString("base64") }));
  credentials.unlock(TOKEN);
  assert.equal(credentials.read("a"), null);
});

test("removing forgets it", () => {
  credentials.unlock(TOKEN);
  credentials.save("gone", { api_key: SECRET });
  credentials.remove("gone");
  assert.equal(raw("gone"), undefined);
  assert.equal(credentials.read("gone"), null);
  assert.equal(credentials.status("gone"), null);
  assert.throws(() => credentials.save("../x", { a: "b" }), /bad credential name/);
});
