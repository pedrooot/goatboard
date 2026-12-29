import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import: a throwaway one
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-csv-"));
process.env.BOARD_DB = join(dir, "board.db");
const board = await import("./db.ts");
const findings = await import("./findings.ts");
const csv = await import("./findings-csv.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 28, 12, 0).getTime();
let n = 0;
function finding(title: string, severity: string, age: number, o: { workdir?: string; labels?: string[]; location?: string } = {}) {
  const t = board.createTask({ title, workdir: o.workdir ?? "/code/shop", labels: o.labels });
  board.db
    .prepare(
      `INSERT INTO findings (task_id, fingerprint, tool, kind, rule, severity, cwe, location, first_seen, last_seen, seen_count)
       VALUES (?, ?, 'Semgrep', 'code', 'js.xss', ?, 'CWE-79', ?, ?, ?, 2)`,
    )
    .run(t.id, `fp-${n++}`, severity, o.location ?? "src/a.ts:1", NOW - age * DAY, NOW - DAY);
  return t.id;
}
/** The rows of a CSV the way a spreadsheet reads it: quoted cells may hold delimiters, quotes and line breaks. */
function parse(text: string, d = ","): string[][] {
  assert.equal(text.charCodeAt(0), 0xfeff, "starts with a byte order mark");
  const s = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === d) {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && s[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += c;
  }
  assert.equal(cell, "", "ends with a line break");
  return rows;
}
const asObjects = (text: string, d = ",") => {
  const [head, ...rows] = parse(text, d);
  assert.deepEqual(head, [...csv.CSV_COLUMNS]);
  for (const r of rows) assert.equal(r.length, head.length);
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
};

describe("findings as CSV", () => {
  beforeEach(() => {
    for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
    findings.resetSlaDays();
  });

  test("one row per finding, most severe first, with its SLA and dates", () => {
    const low = finding("Weak hash", "low", 10);
    const crit = finding("SQL injection", "critical", 10, { labels: ["customer-x", "sast"] });
    const out = csv.findingsCsv({}, NOW);
    assert.equal(out.count, 2);
    assert.equal(out.filename, "findings-2026-12-28.csv");
    assert.ok(out.body.endsWith("\r\n"));
    const [first, second] = asObjects(out.body);
    assert.equal(first.task_id, String(crit));
    assert.equal(second.task_id, String(low));
    assert.equal(first.title, "SQL injection");
    assert.equal(first.state, "open");
    assert.equal(first.cwe, "CWE-79");
    assert.equal(first.labels, "customer-x sast");
    assert.equal(first.days_open, "10");
    assert.equal(first.sla_days, "7");
    assert.equal(first.due, "2026-12-25");
    assert.equal(first.days_overdue, "3");
    assert.equal(first.times_seen, "2");
    assert.equal(first.first_seen, "2026-12-18 12:00");
    assert.equal(second.days_overdue, "", "a low finding 10 days old is within its SLA");
  });

  test("fixed, verified and dismissed findings say when and why", () => {
    const fixed = finding("Fixed one", "high", 12);
    board.updateTask(fixed, { status: "done" });
    const dismissed = finding("Test fixture", "medium", 3);
    findings.dismissFinding(dismissed, "only in a test fixture");
    const rows = asObjects(csv.findingsCsv({}, NOW).body);
    const f = rows.find((r) => r.title === "Fixed one");
    assert.equal(f?.state, "fixed");
    assert.equal(f?.days_open, "");
    assert.equal(f?.days_overdue, "");
    assert.notEqual(f?.closed_at, "");
    const d = rows.find((r) => r.title === "Test fixture");
    assert.equal(d?.state, "dismissed");
    assert.equal(d?.dismissed_reason, "only in a test fixture");
    assert.equal(d?.dismissed_by, "human");
    assert.equal(d?.days_to_fix, "");
  });

  test("filters: state, minimum severity, folder and labels", () => {
    finding("a", "critical", 1, { labels: ["customer-x"] });
    finding("b", "low", 1, { workdir: "/code/other" });
    const done = finding("c", "high", 1, { workdir: "/code/shop/api" });
    board.updateTask(done, { status: "done" });
    const titles = (o: Parameters<typeof csv.findingsCsv>[0]) => asObjects(csv.findingsCsv(o, NOW).body).map((r) => r.title);
    assert.deepEqual(titles({ states: ["open"] }), ["a", "b"]);
    assert.deepEqual(titles({ min_severity: "high" }), ["a", "c"]);
    assert.deepEqual(titles({ workdir: "/code/shop/" }), ["a", "c"]);
    assert.deepEqual(titles({ labels: ["customer-x"] }), ["a"]);
    assert.deepEqual(titles({ states: ["dismissed"] }), []);
  });

  test("scanner text cannot become a formula, and odd text stays in its cell", () => {
    finding('=HYPERLINK("http://evil.example","click")', "high", 1);
    finding("+1 and -1", "high", 1, { location: "@SUM(A1)" });
    finding('Line one\nline two, with "quotes"; and a semicolon', "high", 1, { location: "\tsrc/b.ts:2" });
    const rows = asObjects(csv.findingsCsv({}, NOW).body);
    assert.equal(rows[0].title, `'=HYPERLINK("http://evil.example","click")`);
    assert.equal(rows[1].title, "'+1 and -1");
    assert.equal(rows[1].location, "'@SUM(A1)");
    assert.equal(rows[2].title, 'Line one\nline two, with "quotes"; and a semicolon');
    assert.equal(rows[2].location, "'\tsrc/b.ts:2");
    // nothing in the file starts a cell with a formula character
    for (const r of rows) for (const v of Object.values(r)) assert.doesNotMatch(v, /^[=+\-@]/);
  });

  test("a semicolon or a tab for spreadsheets that want one", () => {
    finding("Uno; dos", "medium", 1);
    const semi = csv.findingsCsv({ delimiter: ";" }, NOW).body;
    assert.match(semi.slice(1).split("\r\n")[0], /^task_id;title;state;/);
    assert.equal(asObjects(semi, ";")[0].title, "Uno; dos");
    assert.equal(asObjects(csv.findingsCsv({ delimiter: "\t" }, NOW).body, "\t")[0].title, "Uno; dos");
  });

  test("cells", () => {
    assert.equal(csv.csvCell(null), "");
    assert.equal(csv.csvCell(3), "3");
    assert.equal(csv.csvCell(Number.NaN), "");
    assert.equal(csv.csvCell("plain"), "plain");
    assert.equal(csv.csvCell("a,b"), '"a,b"');
    assert.equal(csv.csvCell("a,b", ";"), '"a,b"', "quoted whatever the delimiter: a spreadsheet may guess another");
    assert.equal(csv.csvCell("a;b"), '"a;b"');
    // every part that a spreadsheet could split off starts as text, not a formula; leading blanks hide none
    assert.equal(csv.csvCell("ok,=HYPERLINK(1)"), `"ok,'=HYPERLINK(1)"`);
    assert.equal(csv.csvCell("x;  +SUM(A1)"), `"x;  '+SUM(A1)"`);
    assert.equal(csv.csvCell("  =1+1"), `"  '=1+1"`);
    assert.equal(csv.csvCell("line\n@cmd"), `"line\n'@cmd"`);
    assert.equal(csv.csvCell(" padded"), '" padded"');
    assert.equal(csv.csvCell("-cmd|' /C calc'!A0"), "'-cmd|' /C calc'!A0");
  });

  test("options from a query", () => {
    const o = csv.parseCsvOptions({ state: "open,Fixed", delimiter: "semicolon", min_severity: "HIGH", label: "Customer X", workdir: "/code" });
    assert.deepEqual(o.states, ["open", "fixed"]);
    assert.equal(o.delimiter, ";");
    assert.equal(o.min_severity, "high");
    assert.deepEqual(o.labels, ["customer-x"]);
    assert.equal(csv.parseCsvOptions({ delimiter: "tab" }).delimiter, "\t");
    assert.throws(() => csv.parseCsvOptions({ state: "closed" }), /state is one or more of/);
    assert.throws(() => csv.parseCsvOptions({ delimiter: "|" }), /delimiter is comma, semicolon or tab/);
    assert.throws(() => csv.parseCsvOptions({ min_severity: "urgent" }), /min_severity/);
  });
});

describe("GET /api/findings/csv", () => {
  const sdir = mkdtempSync(join(tmpdir(), "goatboard-csv-srv-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  let server: ChildProcess;
  let token = "";
  before(async () => {
    server = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
      env: {
        ...process.env,
        PORT: String(port),
        BOARD_DB: join(sdir, "board.db"),
        BOARD_TOKEN_FILE: join(sdir, "board.token"),
        BOARD_AGENTS_DIR: join(sdir, "agents"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((ok, fail) => {
      let out = "";
      server.stdout?.on("data", (d) => {
        out += d;
        if (out.includes("GoatBoard on")) ok();
      });
      server.on("exit", (code) => fail(new Error(`server exited ${code}: ${out}`)));
    });
    token = readFileSync(join(sdir, "board.token"), "utf8").trim();
  });
  after(() => {
    server?.kill();
    rmSync(sdir, { recursive: true, force: true });
  });
  const get = (path: string, auth = true) => fetch(`http://127.0.0.1:${port}${path}`, { headers: auth ? { authorization: `Bearer ${token}` } : {} });

  test("a download, with its filters checked", async () => {
    const res = await get("/api/findings/csv?state=open&delimiter=semicolon");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="findings-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    // the byte order mark is there (text() would drop it)
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.match(bytes.subarray(3).toString("utf8"), /^task_id;title;/);
    assert.equal((await get("/api/findings/csv?state=nope")).status, 400);
    assert.equal((await get("/api/findings/csv", false)).status, 401);
  });
});
