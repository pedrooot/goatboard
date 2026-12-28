import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { BoardEvent } from "./db.ts";

// db.ts opens its database on import, and saved reports go to BOARD_REPORTS_DIR: throwaway ones
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-sla-"));
process.env.BOARD_DB = join(dir, "board.db");
process.env.BOARD_REPORTS_DIR = join(dir, "reports");
const board = await import("./db.ts");
const findings = await import("./findings.ts");
const report = await import("./report.ts");
const schedules = await import("./schedules.ts");
const notify = await import("./notify.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 86_400_000;
let n = 0;
function finding(title: string, severity: string, age: number) {
  const t = board.createTask({ title, workdir: "/code/shop" });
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
  for (const s of schedules.listSchedules()) schedules.deleteSchedule(s.id);
  for (const r of report.listReports()) report.deleteReport(r.id);
  findings.resetSlaDays();
  board.setLabelViews([]);
}

describe("SLAs", () => {
  beforeEach(reset);

  test("the defaults, changed one severity at a time, and back", () => {
    assert.deepEqual(findings.getSlaDays(), { critical: 7, high: 30, medium: 90, low: 180, info: null });
    assert.deepEqual(findings.setSlaDays({ critical: 3, high: "14", info: 365 }), { critical: 3, high: 14, medium: 90, low: 180, info: 365 });
    // null, "" and "none" all mean no SLA
    assert.equal(findings.setSlaDays({ low: "none" }).low, null);
    assert.equal(findings.getSlaDays().critical, 3);
    assert.deepEqual(findings.resetSlaDays(), findings.DEFAULT_SLA_DAYS);
  });

  test("nonsense is refused", () => {
    assert.throws(() => findings.setSlaDays({ urgent: 1 }), /unknown severity/);
    assert.throws(() => findings.setSlaDays({ high: 0 }), /from 1 to 3650/);
    assert.throws(() => findings.setSlaDays({ high: 2.5 }), /whole number/);
    assert.throws(() => findings.setSlaDays({ high: 99999 }), /3650/);
    assert.throws(() => findings.setSlaDays([1]), /object/);
  });

  test("metrics and the report use the SLAs in force", () => {
    finding("high, 20 days", "high", 20);
    finding("info, 400 days", "info", 400);
    assert.equal(findings.findingMetrics().overdue.length, 0);
    findings.setSlaDays({ high: 14, info: 365 });
    const m = findings.findingMetrics();
    assert.equal(m.overdue.length, 2);
    assert.equal(m.sla_days.high, 14);
    const r = report.buildReport();
    assert.equal(r.summary.overdue, 2);
    assert.equal(r.sla_days.info, 365);
    assert.equal(r.open.find((f) => f.title === "high, 20 days")?.overdue_days, 6);
    // the report says which SLAs it was made with
    assert.match(report.toMarkdown(r), /critical 7, high 14, medium 90, low 180, info 365/);
    assert.match(report.toHtml({ ...r, lang: "es" }), /alto 14/);
  });
});

describe("saved reports", () => {
  beforeEach(reset);

  test("saved as a file in the reports folder, listed, and deleted with its file", () => {
    finding("critical", "critical", 10);
    const events: BoardEvent[] = [];
    const on = (e: BoardEvent) => events.push(e);
    board.bus.on("event", on);
    const r = report.saveReport({ lang: "es" }, "pdf", { title: "Weekly" });
    board.bus.off("event", on);
    assert.equal(r.title, "Weekly");
    assert.equal(r.format, "pdf");
    assert.deepEqual(r.summary, { open_total: 1, overdue: 1, fixed: 0, verified: 0, dismissed: 0 });
    assert.match(r.filename, /^\d+-goatboard-security-report-\d{4}-\d{2}-\d{2}\.pdf$/);
    const file = report.reportFile(r);
    assert.equal(readFileSync(file).subarray(0, 5).toString(), "%PDF-");
    assert.equal(statSync(file).size, r.size);
    // only the person can read it
    assert.equal(statSync(file).mode & 0o077, 0);
    assert.deepEqual(
      report.listReports().map((x) => x.id),
      [r.id],
    );
    const ev = events.find((e) => e.type === "report.created");
    assert.equal(ev?.payload && (ev.payload as { id: number }).id, r.id);
    report.deleteReport(r.id);
    assert.equal(existsSync(file), false);
    assert.throws(() => report.getReport(r.id), /not found/);
  });

  test("a default title from the period, and a bad format refused", () => {
    const r = report.saveReport({}, "md");
    assert.match(r.title, /^Security report \d{4}-\d{2}-\d{2} – \d{4}-\d{2}-\d{2}$/);
    assert.throws(() => report.saveReport({}, "docx" as "md"), /format/);
  });

  test("a file name that is not the board's own is never read", () => {
    const r = report.saveReport({}, "md");
    assert.throws(() => report.reportFile({ ...r, filename: "../board.db" }), /no file/);
    assert.throws(() => report.reportFile({ ...r, filename: "" }), /no file/);
  });
});

describe("recurring reports", () => {
  beforeEach(reset);

  test("a report schedule has defaults from its cadence, and saves a report when it runs", () => {
    finding("critical", "critical", 10);
    const s = schedules.createSchedule({ kind: "report", cadence: { every: "week", day: 1, at: "08:00" } });
    assert.equal(s.kind, "report");
    assert.equal(s.title, "Security report {date}");
    assert.deepEqual(s.report, { format: "pdf", period_days: 7, min_severity: null, workdir: null, labels: [], lang: "en" });
    const daily = schedules.createSchedule({ kind: "report", cadence: { every: "day", at: "08:00" }, report: { format: "html", lang: "es" } });
    assert.equal(daily.report?.period_days, 1);

    const res = schedules.runSchedule(s.id);
    assert.ok(res.report_id);
    assert.equal(res.task_id, undefined);
    const saved = report.getReport(res.report_id as number);
    assert.equal(saved.schedule_id, s.id);
    assert.match(saved.title, /^Security report \d{4}-\d{2}-\d{2}$/);
    assert.equal(saved.until - saved.since, 7 * DAY);
    assert.equal(schedules.getSchedule(s.id).last_report_id, saved.id);
    assert.equal(schedules.getSchedule(s.id).runs, 1);
    // no task was made
    assert.equal(board.listTasks().length, 1);
    // and it runs again even though nothing is "open" from its last run
    assert.ok(schedules.runSchedule(s.id).report_id);
  });

  test("its settings are checked, and are only for report schedules", () => {
    const cadence = { every: "day" as const, at: "08:00" };
    assert.throws(() => schedules.createSchedule({ kind: "report", cadence, report: { period_days: 0 } }), /period_days/);
    assert.throws(() => schedules.createSchedule({ kind: "report", cadence, report: { format: "docx" as "pdf" } }), /format/);
    assert.throws(() => schedules.createSchedule({ kind: "report", cadence, report: { min_severity: "urgent" as "high" } }), /min_severity/);
    assert.throws(() => schedules.createSchedule({ title: "x", cadence, report: { format: "pdf" } }), /kind "report"/);
    assert.throws(() => schedules.createSchedule({ kind: "nightly" as "task", title: "x", cadence }), /kind must be/);
    const s = schedules.createSchedule({ kind: "report", cadence, report: { labels: ["Customer X"], min_severity: "high" } });
    assert.deepEqual(s.report?.labels, ["customer-x"]);
    const u = schedules.updateSchedule(s.id, { report: { format: "md", period_days: 30 } });
    assert.equal(u.report?.format, "md");
    assert.equal(u.report?.period_days, 30);
  });

  test("a recurring report notifies the person; one they saved themselves does not", () => {
    const ev = (actor: string): BoardEvent => ({
      id: 1,
      type: "report.created",
      actor,
      task_id: null,
      payload: { id: 9, title: "Weekly <b>report</b>", open_total: 4, overdue: 1 },
      created_at: Date.now(),
    });
    const n = notify.classify(ev("schedule"));
    assert.equal(n?.kind, "report");
    assert.equal(n?.report_id, 9);
    assert.match(n?.url ?? "", /\/api\/reports\/9$/);
    assert.match(n?.text ?? "", /4 open findings, 1 past their SLA/);
    assert.equal(notify.classify(ev("human")), null);
    assert.ok(notify.NOTIFY_KINDS.includes("report"));
  });
});

describe("label views", () => {
  beforeEach(reset);

  test("pinned in the person's order, normalized, without repeats", () => {
    assert.deepEqual(board.setLabelViews(["Frontend", "customer x", "frontend"]), ["frontend", "customer-x"]);
    assert.deepEqual(board.getLabelViews(), ["frontend", "customer-x"]);
    assert.deepEqual(board.setLabelViews([]), []);
  });

  test("at most 20, and only labels", () => {
    assert.throws(() => board.setLabelViews(Array.from({ length: 21 }, (_, i) => `l${i}`)), /at most 20/);
    assert.throws(() => board.setLabelViews(["no spaces?!"]), /invalid label/);
    assert.throws(() => board.setLabelViews("frontend"), /list/);
  });
});

describe("labels on imported findings", () => {
  beforeEach(reset);

  const sarif = (rules: string[]) =>
    JSON.stringify({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "Semgrep", rules: rules.map((id) => ({ id, properties: { "security-severity": "8.0" } })) } },
          results: rules.map((id, i) => ({
            ruleId: id,
            message: { text: `finding ${id}` },
            locations: [{ physicalLocation: { artifactLocation: { uri: `src/${id}.ts` }, region: { startLine: i + 1 } } }],
          })),
        },
      ],
    });

  test("new tasks get the labels, and a later scan adds them to tasks already on the board", () => {
    const first = findings.importFindings({ report: sarif(["a"]), workdir: dir });
    assert.deepEqual(board.getTask(first.created[0]).labels, []);
    const second = findings.importFindings({ report: sarif(["a", "b"]), workdir: dir, labels: ["Customer X", "sast"] });
    assert.equal(second.updated, 1);
    assert.deepEqual(board.getTask(second.created[0]).labels, ["customer-x", "sast"]);
    assert.deepEqual(board.getTask(first.created[0]).labels, ["customer-x", "sast"]);
    // the report for that client finds them all
    assert.equal(report.buildReport({ labels: ["customer-x"] }).open.length, 2);
    // a comma-separated string works too, and bad labels are refused before anything is imported
    assert.throws(() => findings.importFindings({ report: sarif(["c"]), workdir: dir, labels: "bad label!" }), /invalid label/);
    assert.equal(board.listTasks().length, 2);
  });

  test("a task that would pass 10 labels keeps its own", () => {
    const own = Array.from({ length: 10 }, (_, i) => `own-${i}`);
    const r = findings.importFindings({ report: sarif(["a"]), workdir: dir, labels: own });
    findings.importFindings({ report: sarif(["a"]), workdir: dir, labels: ["extra"] });
    assert.deepEqual(board.getTask(r.created[0]).labels, own.sort());
  });
});

describe("the API", () => {
  const sdir = mkdtempSync(join(tmpdir(), "goatboard-sla-srv-"));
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
        BOARD_REPORTS_DIR: join(sdir, "reports"),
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

  test("SLAs: read, changed, refused, reset", async () => {
    assert.equal((await (await call("GET", "/api/findings/sla")).json()).sla_days.critical, 7);
    const changed = await (await call("PATCH", "/api/findings/sla", { critical: 2, info: 30 })).json();
    assert.equal(changed.sla_days.critical, 2);
    assert.equal(changed.defaults.critical, 7);
    assert.equal((await call("PATCH", "/api/findings/sla", { critical: -1 })).status, 400);
    assert.equal((await (await call("DELETE", "/api/findings/sla")).json()).sla_days.critical, 7);
  });

  test("saved reports: made, listed, downloaded, deleted", async () => {
    const res = await call("POST", "/api/reports", { format: "html", lang: "es", labels: ["x"], title: "Para el cliente" });
    assert.equal(res.status, 201);
    const r = await res.json();
    assert.equal(r.title, "Para el cliente");
    assert.equal((await (await call("GET", "/api/reports")).json())[0].id, r.id);
    const file = await call("GET", `/api/reports/${r.id}`);
    assert.equal(file.status, 200);
    assert.match(file.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(file.headers.get("content-disposition") ?? "", /^attachment; filename="\d+-goatboard-security-report-/);
    assert.match(await file.text(), /Informe de seguridad/);
    assert.equal(readdirSync(join(sdir, "reports")).length, 1);
    assert.equal((await call("DELETE", `/api/reports/${r.id}`)).status, 204);
    assert.equal((await call("GET", `/api/reports/${r.id}`)).status, 404);
    assert.equal((await call("POST", "/api/reports", { format: "docx" })).status, 400);
  });

  test("label views: pinned and read back", async () => {
    assert.deepEqual(await (await call("PUT", "/api/label-views", { labels: ["Deuda", "frontend"] })).json(), ["deuda", "frontend"]);
    assert.deepEqual(await (await call("GET", "/api/label-views")).json(), ["deuda", "frontend"]);
    assert.equal((await call("PUT", "/api/label-views", { labels: "deuda" })).status, 400);
  });
});
