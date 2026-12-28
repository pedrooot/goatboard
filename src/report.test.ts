import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import: point it at a throwaway file first.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-report-"));
process.env.BOARD_DB = join(dir, "board.db");
const board = await import("./db.ts");
const report = await import("./report.ts");
const pdf = await import("./pdf.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 86_400_000;
const NOW = new Date(2026, 5, 30, 12).getTime();
let n = 0;

/** A finding first seen `age` days before NOW; closed `closed` days before NOW when given. */
function finding(
  title: string,
  severity: string,
  age: number,
  o: { closed?: number; verified?: boolean; dismissed?: string; workdir?: string; labels?: string[]; location?: string } = {},
) {
  const t = board.createTask({ title, workdir: o.workdir ?? "/code/shop", labels: o.labels });
  board.db
    .prepare(
      `INSERT INTO findings (task_id, fingerprint, tool, kind, rule, severity, location, first_seen, last_seen, closed_at, verified_at, dismissed_reason, dismissed_by)
       VALUES (?, ?, 'Semgrep', 'code', 'r', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      t.id,
      `fp-${n++}`,
      severity,
      o.location ?? "src/a.ts:1",
      NOW - age * DAY,
      NOW,
      o.closed != null ? NOW - o.closed * DAY : null,
      o.verified ? NOW : null,
      o.dismissed ?? null,
      o.dismissed ? "human" : null,
    );
  if (o.closed != null) board.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(t.id);
  return t.id;
}

function reset() {
  for (const t of board.listTasks()) if (!t.parent_id) board.deleteTask(t.id);
}

describe("the report's data", () => {
  beforeEach(reset);

  test("open findings by severity, against their SLA, most urgent first", () => {
    finding("old high", "high", 45);
    finding("new high", "high", 2);
    finding("critical", "critical", 10);
    finding("info", "info", 400);
    const r = report.buildReport({}, NOW);
    assert.deepEqual(r.summary.open, { critical: 1, high: 2, medium: 0, low: 0, info: 1 });
    assert.equal(r.summary.open_total, 4);
    // critical is 3 days past its 7; the old high 15 past its 30; info has no SLA
    assert.equal(r.summary.overdue, 2);
    assert.deepEqual(
      r.open.map((f) => [f.title, f.overdue_days]),
      [
        ["critical", 3],
        ["old high", 15],
        ["new high", null],
        ["info", null],
      ],
    );
    assert.equal(r.summary.oldest_open_days, 400);
  });

  test("fixed, verified and dismissed count inside the period only, with the mean time to fix", () => {
    finding("fixed in 10", "high", 12, { closed: 2, verified: true });
    finding("fixed in 4", "medium", 5, { closed: 1 });
    finding("fixed long ago", "low", 100, { closed: 60 });
    finding("accepted", "low", 20, { closed: 3, dismissed: "Accepted risk: internal only" });
    const r = report.buildReport({ since: NOW - 30 * DAY, until: NOW }, NOW);
    assert.deepEqual(
      r.fixed.map((f) => [f.title, f.days_to_fix, f.verified]),
      [
        ["fixed in 10", 10, true],
        ["fixed in 4", 4, false],
      ],
    );
    assert.equal(r.summary.mean_days_to_fix, 7);
    assert.equal(r.summary.verified, 1);
    assert.deepEqual(
      r.dismissed.map((f) => [f.title, f.reason, f.by]),
      [["accepted", "Accepted risk: internal only", "human"]],
    );
    // found in the period: the three first seen within 30 days
    assert.equal(r.summary.found, 3);
    assert.equal(r.summary.open_total, 0);
  });

  test("scope: a working directory and what is under it, a minimum severity, labels", () => {
    finding("shop", "high", 1, { workdir: "/code/shop" });
    finding("shop api", "low", 1, { workdir: "/code/shop/api" });
    finding("shopfront", "high", 1, { workdir: "/code/shopfront" });
    finding("client x", "medium", 1, { workdir: "/code/other", labels: ["customer-x"] });
    const titles = (o: Parameters<typeof report.buildReport>[0]) => report.buildReport(o, NOW).open.map((f) => f.title);
    assert.deepEqual(titles({ workdir: "/code/shop/" }), ["shop", "shop api"]);
    assert.deepEqual(titles({ min_severity: "medium" }), ["shop", "shopfront", "client x"]);
    assert.deepEqual(titles({ labels: ["customer-x"] }), ["client x"]);
  });

  test("options from a request: dates, severity, labels and language are checked", () => {
    const o = report.parseOptions({ since: "2026-06-01", until: "2026-06-30", min_severity: "HIGH", label: "Customer X", lang: "es" });
    assert.equal(o.since, new Date(2026, 5, 1).getTime());
    // the end date counts the whole day
    assert.equal(o.until, new Date(2026, 6, 1).getTime() - 1);
    assert.equal(o.min_severity, "high");
    assert.deepEqual(o.labels, ["customer-x"]);
    assert.throws(() => report.parseOptions({ since: "June" }), /YYYY-MM-DD/);
    assert.throws(() => report.parseOptions({ min_severity: "urgent" }), /min_severity/);
    assert.throws(() => report.parseOptions({ lang: "fr" }), /en or es/);
    assert.throws(() => report.parseOptions({ since: "2026-06-30", until: "2026-06-01" }), /after/);
  });
});

describe("the report's formats", () => {
  beforeEach(reset);
  const hostile = `<img src=x onerror=alert(1)> | pipe & "quote" ‘curly’ (paren) \\ back`;

  test("Markdown: every section, and scanner text cannot break a table or add HTML", () => {
    finding(hostile, "critical", 30);
    finding("ok", "low", 5, { closed: 1, dismissed: "false | positive" });
    const md = report.toMarkdown(report.buildReport({}, NOW));
    for (const h of ["# Security report", "## Summary", "## Open findings", "## Fixed in the period", "## Dismissed in the period"])
      assert.ok(md.includes(h), h);
    assert.ok(!md.includes("<img"));
    const row = md.split("\n").find((l) => l.includes("onerror")) as string;
    // 7 columns: 8 unescaped pipes
    assert.equal(row.match(/(?<!\\)\|/g)?.length, 8);
    assert.ok(md.includes("false \\| positive"));
    assert.ok(md.includes("**23 days late**"));
  });

  test("HTML: one self-contained page, untrusted text escaped, no script allowed", () => {
    finding(hostile, "high", 3, { location: `"><script>alert(1)</script>` });
    const html = report.toHtml(report.buildReport({ lang: "es" }, NOW));
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes('<html lang="es">'));
    assert.ok(html.includes("Informe de seguridad"));
    assert.ok(!html.includes("<img") && !html.includes("<script"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(html.includes("default-src 'none'"));
    // nothing loaded from elsewhere
    assert.ok(!/(src|href)=["']?https?:/.test(html));
  });

  test("PDF: a valid file whose cross-reference table points at each object", () => {
    // enough rows for several pages
    for (let i = 0; i < 60; i++) finding(`${hostile} ${i} añadir validación`, ["high", "medium", "low"][i % 3], i);
    const bytes = report.toPdf(report.buildReport({}, NOW));
    const s = bytes.toString("latin1");
    assert.ok(s.startsWith("%PDF-1.4\n"));
    assert.ok(s.endsWith("%%EOF\n"));
    const startxref = Number(s.match(/startxref\n(\d+)\n%%EOF/)?.[1]);
    assert.equal(s.slice(startxref, startxref + 5), "xref\n");
    const [, first, count] = s.slice(startxref).match(/xref\n(\d+) (\d+)\n/) as RegExpMatchArray;
    assert.equal(first, "0");
    const entries = s
      .slice(startxref)
      .split("\n")
      .slice(2, 2 + Number(count));
    entries.slice(1).forEach((e, i) => {
      const off = Number(e.slice(0, 10));
      assert.equal(s.slice(off, off + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`, `object ${i + 1}`);
    });
    // every content stream's /Length is its real length
    for (const m of s.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
      const start = (m.index as number) + m[0].length;
      assert.equal(s.slice(start + Number(m[1]), start + Number(m[1]) + 10), "\nendstream");
    }
    // the four standard fonts, none embedded
    for (const f of ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Courier"]) assert.ok(s.includes(`/BaseFont /${f} `), f);
    const pages = Number(s.match(/\/Count (\d+)/)?.[1]);
    assert.ok(pages >= 3, `${pages} pages`);
    // after the header's binary marker, the file is plain ASCII: text is escaped, never raw
    assert.ok([...bytes.subarray(15)].every((b) => b === 10 || (b >= 32 && b <= 126)));
    // "ñ" is WinAnsi 0xF1, written as octal
    assert.ok(s.includes("a\\361adir"));
    assert.ok(s.includes("\\(paren\\)") && s.includes("\\\\ back"));
  });

  test("PDF text: WinAnsi encoding, widths and wrapping", () => {
    assert.deepEqual(pdf.winAnsi("a€—ñ→✓日"), [97, 0x80, 0x97, 0xf1, 45, 62, 118, 63]);
    assert.equal(pdf.textWidth("Hello", 10), (722 + 556 + 222 + 222 + 556) / 100);
    assert.ok(pdf.textWidth("Hello", 10, true) > pdf.textWidth("Hello", 10));
    // Courier is fixed-width, and letter spacing adds to every character
    assert.equal(pdf.textWidth("abc", 10, "mono"), 18);
    assert.equal(pdf.textWidth("abc", 10, "mono", 1), 21);
    for (const line of pdf.wrap("one two three four five six seven", 60, 10)) assert.ok(pdf.textWidth(line, 10) <= 60, line);
    // a word longer than the line is cut rather than overflowing
    const cut = pdf.wrap("x".repeat(80), 50, 10);
    assert.ok(cut.length > 1 && cut.every((l) => pdf.textWidth(l, 10) <= 50));
    assert.deepEqual(pdf.wrap("a\nb", 100, 10), ["a", "b"]);
  });

  test("render: content type and file name per format", () => {
    const r = report.buildReport({ until: NOW }, NOW);
    assert.equal(report.render(r, "md").filename, "goatboard-security-report-2026-06-30.md");
    assert.equal(report.render(r, "pdf").type, "application/pdf");
    assert.ok(Buffer.isBuffer(report.render(r, "pdf").body));
    assert.equal(JSON.parse(report.render(r, "json").body as string).until, NOW);
  });
});

describe("GET /api/findings/report", () => {
  const sdir = mkdtempSync(join(tmpdir(), "goatboard-report-srv-"));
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

  const get = (q: string, auth = true) =>
    fetch(`http://127.0.0.1:${port}/api/findings/report${q}`, { headers: auth ? { authorization: `Bearer ${token}` } : {} });

  test("each format comes as a download", async () => {
    for (const [format, type] of [
      ["md", "text/markdown"],
      ["html", "text/html"],
      ["pdf", "application/pdf"],
      ["json", "application/json"],
    ]) {
      const res = await get(`?format=${format}&lang=es`);
      assert.equal(res.status, 200, format);
      assert.ok(res.headers.get("content-type")?.startsWith(type), format);
      assert.match(
        res.headers.get("content-disposition") ?? "",
        new RegExp(`^attachment; filename="goatboard-security-report-\\d{4}-\\d{2}-\\d{2}\\.${format}"$`),
      );
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const body = Buffer.from(await res.arrayBuffer());
      if (format === "pdf") assert.equal(body.subarray(0, 5).toString(), "%PDF-");
    }
  });

  test("bad options are refused, and so is a request without the token", async () => {
    assert.equal((await get("?format=docx")).status, 400);
    assert.equal((await get("?since=yesterday")).status, 400);
    assert.equal((await get("?format=md", false)).status, 401);
  });
});
