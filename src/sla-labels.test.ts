import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import: a throwaway one
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-sla-label-"));
process.env.BOARD_DB = join(dir, "board.db");
const board = await import("./db.ts");
const findings = await import("./findings.ts");
const report = await import("./report.ts");
const csv = await import("./findings-csv.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 86_400_000;
let n = 0;
function finding(title: string, severity: string, age: number, labels: string[] = []) {
  const t = board.createTask({ title, workdir: "/code/shop", labels });
  board.db
    .prepare(
      `INSERT INTO findings (task_id, fingerprint, tool, kind, rule, severity, location, first_seen, last_seen)
       VALUES (?, ?, 'Semgrep', 'code', 'r', ?, 'src/a.ts:1', ?, ?)`,
    )
    .run(t.id, `fp-${n++}`, severity, Date.now() - age * DAY, Date.now());
  return t.id;
}
function reset() {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
  findings.resetSlaDays();
  for (const l of Object.keys(findings.getLabelSlas())) findings.setLabelSla(l, {});
}

describe("SLAs by label", () => {
  beforeEach(reset);

  test("set whole, written like labels, removed with an empty object", () => {
    findings.setLabelSla("Customer X", { critical: 3, high: "14", medium: "default", info: "none" });
    assert.deepEqual(findings.getLabelSlas(), { "customer-x": { critical: 3, high: 14, info: null } });
    // setting again replaces: severities left out follow the board's
    findings.setLabelSla("customer-x", { critical: 2 });
    assert.deepEqual(findings.getLabelSlas()["customer-x"], { critical: 2 });
    findings.setLabelSla("customer-x", {});
    assert.deepEqual(findings.getLabelSlas(), {});
  });

  test("nonsense is refused", () => {
    assert.throws(() => findings.setLabelSla("x", { urgent: 1 }), /unknown severity/);
    assert.throws(() => findings.setLabelSla("x", { high: 0 }), /from 1 to 3650/);
    assert.throws(() => findings.setLabelSla("x", [3]), /object/);
    assert.throws(() => findings.setLabelSla("", { high: 3 }), /label/);
    assert.throws(() => findings.setLabelSla("bad label!", { high: 3 }));
  });

  test("at most 50 labels", () => {
    for (let i = 0; i < findings.MAX_LABEL_SLAS; i++) findings.setLabelSla(`client-${i}`, { critical: 3 });
    assert.throws(() => findings.setLabelSla("one-more", { critical: 3 }), /at most 50/);
    // changing one already there is fine
    findings.setLabelSla("client-0", { critical: 4 });
  });

  test("the strictest label wins; no SLA only when every label says so", () => {
    findings.setLabelSla("a", { critical: 5, high: null });
    findings.setLabelSla("b", { critical: 3, high: null });
    findings.setLabelSla("c", { critical: 10, high: 20 });
    const sla = findings.slaResolver();
    assert.deepEqual(sla("critical", []), { days: 7, label: null });
    assert.deepEqual(sla("critical", ["other"]), { days: 7, label: null });
    assert.deepEqual(sla("critical", ["a", "b"]), { days: 3, label: "b" });
    // a label stricter than the board's or looser: its own counts either way
    assert.deepEqual(sla("critical", ["c"]), { days: 10, label: "c" });
    assert.deepEqual(sla("high", ["a", "b"]), { days: null, label: "a" });
    assert.deepEqual(sla("high", ["a", "c"]), { days: 20, label: "c" });
    // a severity the label leaves out follows the board's, changed or not
    findings.setSlaDays({ medium: 60 });
    assert.deepEqual(findings.slaResolver()("medium", ["a"]), { days: 60, label: null });
  });

  test("resetting the board's SLAs keeps the labels'", () => {
    findings.setLabelSla("customer-x", { critical: 3 });
    findings.setSlaDays({ critical: 5 });
    findings.resetSlaDays();
    assert.equal(findings.getSlaDays().critical, 7);
    assert.deepEqual(findings.getLabelSlas(), { "customer-x": { critical: 3 } });
  });

  test("metrics, the report and the CSV follow them", () => {
    findings.setLabelSla("customer-x", { critical: 3 });
    finding("client critical, 5 days", "critical", 5, ["customer-x"]);
    finding("other critical, 5 days", "critical", 5);
    finding("client high, 20 days", "high", 20, ["customer-x"]);
    assert.ok(findings.listFindings().some((f) => f.labels.includes("customer-x")));

    const m = findings.findingMetrics();
    assert.deepEqual(
      m.overdue.map((f) => f.title),
      ["client critical, 5 days"],
    );
    assert.deepEqual(m.sla_by_label, { "customer-x": { critical: 3 } });

    const r = report.buildReport();
    const row = r.open.find((f) => f.title === "client critical, 5 days");
    assert.equal(row?.sla_days, 3);
    assert.equal(row?.sla_label, "customer-x");
    assert.equal(row?.overdue_days, 2);
    assert.equal(r.open.find((f) => f.title === "other critical, 5 days")?.sla_days, 7);
    assert.equal(r.summary.overdue, 1);
    assert.equal(r.sla_days.critical, 7, "a report on everything shows the board's SLA by severity");
    assert.deepEqual(r.sla_by_label, { "customer-x": { critical: 3 } });
    assert.match(report.toMarkdown(r), /follow their own: customer-x: critical 3/);
    assert.match(report.toHtml({ ...r, lang: "es" }), /siguen los suyos: customer-x: crítico 3/);

    // a report for the client shows the client's SLA by severity
    const mine = report.buildReport({ labels: ["customer-x"] });
    assert.equal(mine.sla_days.critical, 3);
    assert.equal(mine.sla_days.high, 30);
    assert.equal(mine.open.length, 2);

    // a label nobody's open finding follows is not in the notes
    findings.setLabelSla("unused", { low: 1 });
    assert.deepEqual(Object.keys(report.buildReport().sla_by_label), ["customer-x"]);

    // the CSV: the SLA in force and the label it comes from (titles with commas are quoted)
    const lines = csv.findingsCsv({}).body.trim().split("\r\n");
    const quoted = lines.find((l) => l.includes("client critical, 5 days")) ?? "";
    assert.match(quoted, /,3,customer-x,/);
    const other = lines.find((l) => l.includes("other critical, 5 days")) ?? "";
    assert.match(other, /,7,,/);
  });

  test("a label's SLA set to none means its findings are never overdue", () => {
    findings.setLabelSla("lab", { critical: null });
    finding("lab critical, 100 days", "critical", 100, ["lab"]);
    assert.equal(findings.findingMetrics().overdue.length, 0);
    assert.equal(report.buildReport().open[0].sla_days, null);
  });
});

describe("the API", () => {
  const sdir = mkdtempSync(join(tmpdir(), "goatboard-sla-label-srv-"));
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
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("set, read, refused, removed", async () => {
    assert.deepEqual((await (await call("GET", "/api/findings/sla")).json()).by_label, {});
    const set = await (await call("PUT", "/api/findings/sla/labels/customer-x", { critical: 3, info: null })).json();
    assert.deepEqual(set.by_label, { "customer-x": { critical: 3, info: null } });
    assert.equal(set.sla_days.critical, 7);
    assert.equal((await call("PUT", "/api/findings/sla/labels/customer-x", { critical: "soon" })).status, 400);
    // resetting the board's SLAs leaves the label's alone
    assert.deepEqual((await (await call("DELETE", "/api/findings/sla")).json()).by_label, { "customer-x": { critical: 3, info: null } });
    assert.deepEqual((await (await call("DELETE", "/api/findings/sla/labels/customer-x")).json()).by_label, {});
  });
});
