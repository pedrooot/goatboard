import * as board from "./db.ts";
import { listFindings, SEVERITIES, type Severity, SLA_DAYS } from "./findings.ts";
import { type Column, PdfDoc, type Rgb } from "./pdf.ts";

/**
 * The security report: where the board stands on its findings, for a person who does not use the board (a client, an
 * auditor, a manager). What is open now, by severity and against its SLA; what was fixed, verified and dismissed in a
 * period, and how fast. In Markdown, HTML (one self-contained file, printable) or PDF (written by pdf.ts, no
 * dependencies), in English or Spanish.
 *
 * Scanner text (titles, rules, locations) is untrusted: each format escapes it for itself.
 */

export const REPORT_FORMATS = ["json", "md", "html", "pdf"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export type Lang = "en" | "es";

export interface ReportOptions {
  /** start of the period, ms; default 30 days before `until` */
  since?: number;
  /** end of the period, ms; default now */
  until?: number;
  /** only findings in this working directory (or under it) */
  workdir?: string;
  /** only findings at least this severe */
  min_severity?: Severity;
  /** only findings whose task carries every one of these labels */
  labels?: string[];
  lang?: Lang;
}

const DAY = 86_400_000;
const days = (ms: number) => Math.round((ms / DAY) * 10) / 10;
const firstLine = (s: string) => s.split("\n")[0] ?? "";

export interface OpenRow {
  task_id: number;
  title: string;
  severity: Severity;
  tool: string;
  rule: string;
  cwe: string | null;
  location: string;
  workdir: string | null;
  first_seen: number;
  days_open: number;
  sla_days: number | null;
  /** days past the SLA, when it is overdue */
  overdue_days: number | null;
}

export interface ClosedRow {
  task_id: number;
  title: string;
  severity: Severity;
  tool: string;
  first_seen: number;
  closed_at: number;
  days_to_fix: number;
  verified: boolean;
}

export interface DismissedRow {
  task_id: number;
  title: string;
  severity: Severity;
  tool: string;
  reason: string;
  by: string | null;
  closed_at: number | null;
}

export interface Report {
  generated_at: number;
  since: number;
  until: number;
  lang: Lang;
  scope: { workdir: string | null; min_severity: Severity | null; labels: string[] };
  summary: {
    open: Record<Severity, number>;
    open_total: number;
    overdue: number;
    found: number;
    fixed: number;
    verified: number;
    dismissed: number;
    mean_days_to_fix: number | null;
    oldest_open_days: number | null;
  };
  open: OpenRow[];
  fixed: ClosedRow[];
  dismissed: DismissedRow[];
}

const rank = (s: string) => SEVERITIES.indexOf(s as Severity);

/** Checks the options a request or the CLI gave: dates as YYYY-MM-DD or ms, a known severity. */
export function parseOptions(q: Record<string, string | undefined>): ReportOptions {
  const date = (v: string | undefined, end: boolean) => {
    if (!v) return undefined;
    if (/^\d+$/.test(v)) return Number(v);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new board.BoardError(`a date is YYYY-MM-DD: ${v.slice(0, 20)}`);
    const [y, m, d] = v.split("-").map(Number);
    // local midnight; an end date counts the whole day
    const t = new Date(y, m - 1, d + (end ? 1 : 0)).getTime() - (end ? 1 : 0);
    if (Number.isNaN(t)) throw new board.BoardError(`not a date: ${v}`);
    return t;
  };
  const sev = q.min_severity?.toLowerCase();
  if (sev && !SEVERITIES.includes(sev as Severity)) throw new board.BoardError(`min_severity is one of ${SEVERITIES.join(", ")}`);
  const lang = q.lang ?? "en";
  if (lang !== "en" && lang !== "es") throw new board.BoardError("lang is en or es");
  const o: ReportOptions = {
    since: date(q.since, false),
    until: date(q.until, true),
    workdir: q.workdir?.trim() || undefined,
    min_severity: sev as Severity | undefined,
    labels: q.label ? board.normalizeLabels(q.label) : undefined,
    lang,
  };
  if (o.since != null && o.until != null && o.since > o.until) throw new board.BoardError("since is after until");
  return o;
}

/** The report's figures and rows. */
export function buildReport(o: ReportOptions = {}, now = Date.now()): Report {
  const until = o.until ?? now;
  const since = o.since ?? until - 30 * DAY;
  const labelled = o.labels?.length ? new Set(board.listTasks({ label: o.labels.join(",") }).map((t) => t.id)) : null;
  const under = (w: string | null) => {
    if (!o.workdir) return true;
    if (!w) return false;
    const base = o.workdir.replace(/\/+$/, "");
    return w === base || w.startsWith(`${base}/`);
  };
  const all = listFindings().filter(
    (f) => under(f.workdir) && (!o.min_severity || rank(f.severity) <= rank(o.min_severity)) && (!labelled || labelled.has(f.task_id)),
  );
  const inPeriod = (t: number | null) => t != null && t >= since && t <= until;

  const open: OpenRow[] = all
    .filter((f) => f.state === "open")
    .map((f) => {
      const sla = SLA_DAYS[f.severity as Severity];
      const age = now - f.first_seen;
      return {
        task_id: f.task_id,
        title: f.title,
        severity: f.severity as Severity,
        tool: f.tool,
        rule: f.rule,
        cwe: f.cwe,
        location: firstLine(f.location),
        workdir: f.workdir,
        first_seen: f.first_seen,
        days_open: days(age),
        sla_days: sla,
        overdue_days: sla != null && age > sla * DAY ? days(age - sla * DAY) : null,
      };
    })
    .sort((a, b) => rank(a.severity) - rank(b.severity) || (b.overdue_days ?? -1) - (a.overdue_days ?? -1) || a.first_seen - b.first_seen);

  const fixed: ClosedRow[] = all
    .filter((f) => (f.state === "fixed" || f.state === "verified") && inPeriod(f.closed_at))
    .map((f) => ({
      task_id: f.task_id,
      title: f.title,
      severity: f.severity as Severity,
      tool: f.tool,
      first_seen: f.first_seen,
      closed_at: f.closed_at as number,
      days_to_fix: days((f.closed_at as number) - f.first_seen),
      verified: f.state === "verified",
    }))
    .sort((a, b) => rank(a.severity) - rank(b.severity) || a.closed_at - b.closed_at);

  const dismissed: DismissedRow[] = all
    .filter((f) => f.state === "dismissed" && inPeriod(f.closed_at))
    .map((f) => ({
      task_id: f.task_id,
      title: f.title,
      severity: f.severity as Severity,
      tool: f.tool,
      reason: f.dismissed_reason ?? "",
      by: f.dismissed_by,
      closed_at: f.closed_at,
    }))
    .sort((a, b) => rank(a.severity) - rank(b.severity));

  const mean = fixed.length ? days(fixed.reduce((a, f) => a + (f.closed_at - f.first_seen), 0) / fixed.length) : null;
  return {
    generated_at: now,
    since,
    until,
    lang: o.lang ?? "en",
    scope: { workdir: o.workdir ?? null, min_severity: o.min_severity ?? null, labels: o.labels ?? [] },
    summary: {
      open: Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((f) => f.severity === s).length])) as Record<Severity, number>,
      open_total: open.length,
      overdue: open.filter((f) => f.overdue_days != null).length,
      found: all.filter((f) => inPeriod(f.first_seen)).length,
      fixed: fixed.length,
      verified: fixed.filter((f) => f.verified).length,
      dismissed: dismissed.length,
      mean_days_to_fix: mean,
      oldest_open_days: open.length ? Math.max(...open.map((f) => f.days_open)) : null,
    },
    open,
    fixed,
    dismissed,
  };
}

// ---------- words ----------

const WORDS = {
  en: {
    title: "Security report",
    period: "Period",
    generated: "Generated",
    scope: "Scope",
    everything: "every finding on the board",
    workdir: "working directory",
    minSeverity: "at least",
    labels: "labels",
    summary: "Summary",
    openNow: "Open now",
    overdue: "Past their SLA",
    found: "Found in the period",
    fixed: "Fixed in the period",
    verified: "Fixed and verified by a rescan",
    dismissed: "Dismissed in the period",
    meanFix: "Mean days to fix",
    oldest: "Oldest open, days",
    bySeverity: "Open findings by severity",
    severity: "Severity",
    count: "Open",
    sla: "SLA (days)",
    noSla: "none",
    openTitle: "Open findings",
    fixedTitle: "Fixed in the period",
    dismissedTitle: "Dismissed in the period",
    task: "Task",
    finding: "Finding",
    tool: "Tool",
    where: "Where",
    age: "Days open",
    state: "SLA",
    late: (d: number) => `${d} days late`,
    ok: "within",
    firstSeen: "First seen",
    closed: "Fixed on",
    toFix: "Days to fix",
    check: "Verified",
    yes: "yes",
    no: "not yet",
    reason: "Reason",
    by: "By",
    none: "None.",
    notes:
      "Open findings are as of the moment the report was made. A finding is fixed when its task is done, and verified when a later scan no longer reports it. SLAs: critical 7 days, high 30, medium 90, low 180.",
    sev: { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" } as Record<Severity, string>,
    footer: "GoatBoard security report",
  },
  es: {
    title: "Informe de seguridad",
    period: "Periodo",
    generated: "Generado",
    scope: "Alcance",
    everything: "todos los hallazgos del tablero",
    workdir: "carpeta de trabajo",
    minSeverity: "como mínimo",
    labels: "etiquetas",
    summary: "Resumen",
    openNow: "Abiertos ahora",
    overdue: "Fuera de SLA",
    found: "Encontrados en el periodo",
    fixed: "Arreglados en el periodo",
    verified: "Arreglados y verificados",
    dismissed: "Descartados en el periodo",
    meanFix: "Días medios hasta arreglar",
    oldest: "Abierto más antiguo, días",
    bySeverity: "Hallazgos abiertos por severidad",
    severity: "Severidad",
    count: "Abiertos",
    sla: "SLA (días)",
    noSla: "sin SLA",
    openTitle: "Hallazgos abiertos",
    fixedTitle: "Arreglados en el periodo",
    dismissedTitle: "Descartados en el periodo",
    task: "Tarea",
    finding: "Hallazgo",
    tool: "Herramienta",
    where: "Dónde",
    age: "Días abierto",
    state: "SLA",
    late: (d: number) => `${d} días tarde`,
    ok: "en plazo",
    firstSeen: "Visto por primera vez",
    closed: "Arreglado el",
    toFix: "Días hasta arreglar",
    check: "Verificado",
    yes: "sí",
    no: "aún no",
    reason: "Motivo",
    by: "Por",
    none: "Ninguno.",
    notes:
      "Los hallazgos abiertos son los del momento en que se generó el informe. Un hallazgo está arreglado cuando su tarea está hecha, y verificado cuando un escaneo posterior ya no lo detecta. SLA: crítico 7 días, alto 30, medio 90, bajo 180.",
    sev: { critical: "Crítico", high: "Alto", medium: "Medio", low: "Bajo", info: "Info" } as Record<Severity, string>,
    footer: "Informe de seguridad de GoatBoard",
  },
};

const ymd = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const ymdhm = (ms: number) => {
  const d = new Date(ms);
  return `${ymd(ms)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const fmt = (n: number | null) => (n == null ? "—" : String(n));

/** The lines that say what the report covers. */
function meta(r: Report) {
  const w = WORDS[r.lang];
  const scope = [
    r.scope.workdir && `${w.workdir} ${r.scope.workdir}`,
    r.scope.min_severity && `${w.minSeverity} ${w.sev[r.scope.min_severity].toLowerCase()}`,
    r.scope.labels.length && `${w.labels} ${r.scope.labels.join(", ")}`,
  ].filter(Boolean);
  return [
    [w.period, `${ymd(r.since)} – ${ymd(r.until)}`],
    [w.generated, ymdhm(r.generated_at)],
    [w.scope, scope.length ? scope.join("; ") : w.everything],
  ] as const;
}

function figures(r: Report) {
  const w = WORDS[r.lang];
  const s = r.summary;
  return [
    [w.openNow, fmt(s.open_total)],
    [w.overdue, fmt(s.overdue)],
    [w.found, fmt(s.found)],
    [w.fixed, fmt(s.fixed)],
    [w.verified, fmt(s.verified)],
    [w.dismissed, fmt(s.dismissed)],
    [w.meanFix, fmt(s.mean_days_to_fix)],
    [w.oldest, fmt(s.oldest_open_days)],
  ] as const;
}

const where = (f: OpenRow) => [f.location, f.workdir && !f.location.startsWith("/") ? `(${f.workdir})` : ""].filter(Boolean).join(" ");

// ---------- Markdown ----------

/** Text for a Markdown table cell: one line, pipes and angle brackets neutralised. */
const md = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([`*_[\]])/g, "\\$1")
    .trim();

export function toMarkdown(r: Report): string {
  const w = WORDS[r.lang];
  const out: string[] = [`# ${w.title}`, ""];
  for (const [k, v] of meta(r)) out.push(`- **${k}:** ${md(v)}`);
  out.push("", `## ${w.summary}`, "", `| | |`, `|---|--:|`);
  for (const [k, v] of figures(r)) out.push(`| ${k} | ${md(v)} |`);
  out.push("", `### ${w.bySeverity}`, "", `| ${w.severity} | ${w.count} | ${w.sla} |`, "|---|--:|--:|");
  for (const s of SEVERITIES) out.push(`| ${w.sev[s]} | ${r.summary.open[s]} | ${SLA_DAYS[s] ?? w.noSla} |`);

  out.push("", `## ${w.openTitle}`, "");
  if (!r.open.length) out.push(w.none);
  else {
    out.push(`| ${w.severity} | ${w.task} | ${w.finding} | ${w.tool} | ${w.where} | ${w.age} | ${w.state} |`, "|---|--:|---|---|---|--:|---|");
    for (const f of r.open)
      out.push(
        `| ${w.sev[f.severity]} | #${f.task_id} | ${md(f.title)}${f.cwe ? ` (${md(f.cwe)})` : ""} | ${md(f.tool)} | ${md(where(f))} | ${f.days_open} | ${f.overdue_days != null ? `**${w.late(f.overdue_days)}**` : f.sla_days == null ? w.noSla : w.ok} |`,
      );
  }
  out.push("", `## ${w.fixedTitle}`, "");
  if (!r.fixed.length) out.push(w.none);
  else {
    out.push(`| ${w.severity} | ${w.task} | ${w.finding} | ${w.tool} | ${w.closed} | ${w.toFix} | ${w.check} |`, "|---|--:|---|---|---|--:|---|");
    for (const f of r.fixed)
      out.push(
        `| ${w.sev[f.severity]} | #${f.task_id} | ${md(f.title)} | ${md(f.tool)} | ${ymd(f.closed_at)} | ${f.days_to_fix} | ${f.verified ? w.yes : w.no} |`,
      );
  }
  out.push("", `## ${w.dismissedTitle}`, "");
  if (!r.dismissed.length) out.push(w.none);
  else {
    out.push(`| ${w.severity} | ${w.task} | ${w.finding} | ${w.reason} | ${w.by} |`, "|---|--:|---|---|---|");
    for (const f of r.dismissed) out.push(`| ${w.sev[f.severity]} | #${f.task_id} | ${md(f.title)} | ${md(f.reason)} | ${md(f.by ?? "")} |`);
  }
  out.push("", `_${w.notes}_`, "");
  return out.join("\n");
}

// ---------- HTML ----------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const SEV_HEX: Record<Severity, string> = { critical: "#b4232a", high: "#d9480f", medium: "#b7791f", low: "#2f6fbf", info: "#6b7280" };

export function toHtml(r: Report): string {
  const w = WORDS[r.lang];
  const pill = (s: Severity) => `<span class="sev" style="background:${SEV_HEX[s]}">${esc(w.sev[s])}</span>`;
  const table = (head: string[], rows: string[][], nums: number[] = []) =>
    rows.length
      ? `<table><thead><tr>${head.map((h, i) => `<th${nums.includes(i) ? ' class="n"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((row) => `<tr>${row.map((c, i) => `<td${nums.includes(i) ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`
      : `<p class="none">${esc(w.none)}</p>`;
  return `<!doctype html>
<html lang="${r.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(w.title)} · ${ymd(r.until)}</title>
<style>
  :root { --ink: #1c1c21; --muted: #6b6d75; --line: #e2e3e6; --head: #f3f3f5; }
  * { box-sizing: border-box; }
  body { margin: 0 auto; max-width: 1040px; padding: 40px 32px; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; color: var(--ink); }
  h1 { font-size: 26px; margin: 0 0 6px; }
  h2 { font-size: 18px; margin: 32px 0 10px; }
  h3 { font-size: 14px; margin: 20px 0 8px; color: var(--muted); }
  dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 2px 14px; margin: 0; color: var(--muted); }
  dl.meta dt { font-weight: 600; }
  dl.meta dd { margin: 0; }
  .figures { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-top: 8px; }
  .figure { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
  .figure b { display: block; font-size: 24px; line-height: 1.2; }
  .figure span { color: var(--muted); font-size: 12px; }
  .figure.alert b { color: ${SEV_HEX.critical}; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; background: var(--head); color: var(--muted); font-weight: 600; }
  th, td { padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  td.n, th.n { text-align: right; white-space: nowrap; }
  td code { font-size: 12px; word-break: break-all; }
  .sev { display: inline-block; color: #fff; border-radius: 4px; padding: 0 6px; font-size: 12px; font-weight: 600; white-space: nowrap; }
  .late { color: ${SEV_HEX.critical}; font-weight: 600; white-space: nowrap; }
  .none, .notes { color: var(--muted); }
  .notes { margin-top: 32px; font-size: 12px; }
  @media print { body { padding: 0; max-width: none; } @page { size: A4; margin: 16mm; } tr { break-inside: avoid; } h2 { break-after: avoid; } }
</style>
</head>
<body>
<h1>${esc(w.title)}</h1>
<dl class="meta">${meta(r)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join("")}</dl>
<h2>${esc(w.summary)}</h2>
<div class="figures">${figures(r)
    .map(([k, v], i) => `<div class="figure${i === 1 && r.summary.overdue ? " alert" : ""}"><b>${esc(v)}</b><span>${esc(k)}</span></div>`)
    .join("")}</div>
<h3>${esc(w.bySeverity)}</h3>
${table(
  [w.severity, w.count, w.sla],
  SEVERITIES.map((s) => [pill(s), String(r.summary.open[s]), esc(String(SLA_DAYS[s] ?? w.noSla))]),
  [1, 2],
)}
<h2>${esc(w.openTitle)}</h2>
${table(
  [w.severity, w.task, w.finding, w.tool, w.where, w.age, w.state],
  r.open.map((f) => [
    pill(f.severity),
    `#${f.task_id}`,
    `${esc(f.title)}${f.cwe ? ` <span class="none">${esc(f.cwe)}</span>` : ""}`,
    esc(f.tool),
    `<code>${esc(where(f))}</code>`,
    String(f.days_open),
    f.overdue_days != null ? `<span class="late">${esc(w.late(f.overdue_days))}</span>` : esc(f.sla_days == null ? w.noSla : w.ok),
  ]),
  [1, 5],
)}
<h2>${esc(w.fixedTitle)}</h2>
${table(
  [w.severity, w.task, w.finding, w.tool, w.closed, w.toFix, w.check],
  r.fixed.map((f) => [
    pill(f.severity),
    `#${f.task_id}`,
    esc(f.title),
    esc(f.tool),
    ymd(f.closed_at),
    String(f.days_to_fix),
    esc(f.verified ? w.yes : w.no),
  ]),
  [1, 5],
)}
<h2>${esc(w.dismissedTitle)}</h2>
${table(
  [w.severity, w.task, w.finding, w.reason, w.by],
  r.dismissed.map((f) => [pill(f.severity), `#${f.task_id}`, esc(f.title), esc(f.reason), esc(f.by ?? "")]),
  [1],
)}
<p class="notes">${esc(w.notes)}</p>
</body>
</html>
`;
}

// ---------- PDF ----------

const SEV_RGB: Record<Severity, Rgb> = {
  critical: [0.71, 0.14, 0.16],
  high: [0.85, 0.28, 0.06],
  medium: [0.72, 0.47, 0.12],
  low: [0.18, 0.44, 0.75],
  info: [0.42, 0.45, 0.5],
};

export function toPdf(r: Report): Buffer {
  const w = WORDS[r.lang];
  const doc = new PdfDoc(`${w.title} ${ymd(r.until)}`, `${w.footer} · ${ymd(r.since)} – ${ymd(r.until)}`);
  const sevName = Object.fromEntries(SEVERITIES.map((s) => [w.sev[s], SEV_RGB[s]])) as Record<string, Rgb>;
  const pill = (cell: string) => sevName[cell] ?? null;

  doc.text(w.title, { size: 22, bold: true });
  doc.space(6);
  for (const [k, v] of meta(r)) doc.text(`${k}: ${v}`, { size: 9.5, color: [0.42, 0.43, 0.47] });
  doc.space(6);
  doc.rule();

  doc.heading(w.summary);
  doc.figures(figures(r).map(([label, value], i) => ({ label, value, color: i === 1 && r.summary.overdue ? SEV_RGB.critical : undefined })));
  doc.space(4);
  const sevCols: Column[] = [
    { title: w.severity, width: 3, pill },
    { title: w.count, width: 1, align: "right" },
    { title: w.sla, width: 1, align: "right" },
  ];
  doc.text(w.bySeverity, { size: 10, bold: true, color: [0.42, 0.43, 0.47] });
  doc.space(4);
  doc.table(
    sevCols,
    SEVERITIES.map((s) => [w.sev[s], String(r.summary.open[s]), String(SLA_DAYS[s] ?? w.noSla)]),
  );

  doc.heading(w.openTitle);
  doc.table(
    [
      { title: w.severity, width: 1.3, pill },
      { title: w.task, width: 0.8, align: "right" },
      { title: w.finding, width: 3.9 },
      { title: w.tool, width: 1.7, muted: true },
      { title: w.where, width: 2.7, muted: true },
      { title: w.age, width: 1.2, align: "right" },
      { title: w.state, width: 1.4 },
    ],
    r.open.map((f) => [
      w.sev[f.severity],
      `#${f.task_id}`,
      `${f.title}${f.cwe ? ` (${f.cwe})` : ""}`,
      f.tool,
      where(f),
      String(f.days_open),
      f.overdue_days != null ? w.late(f.overdue_days) : f.sla_days == null ? w.noSla : w.ok,
    ]),
    { empty: w.none },
  );

  doc.heading(w.fixedTitle);
  doc.table(
    [
      { title: w.severity, width: 1.3, pill },
      { title: w.task, width: 0.8, align: "right" },
      { title: w.finding, width: 5 },
      { title: w.tool, width: 1.5, muted: true },
      { title: w.closed, width: 1.5 },
      { title: w.toFix, width: 1.1, align: "right" },
      { title: w.check, width: 1 },
    ],
    r.fixed.map((f) => [w.sev[f.severity], `#${f.task_id}`, f.title, f.tool, ymd(f.closed_at), String(f.days_to_fix), f.verified ? w.yes : w.no]),
    { empty: w.none },
  );

  doc.heading(w.dismissedTitle);
  doc.table(
    [
      { title: w.severity, width: 1.3, pill },
      { title: w.task, width: 0.8, align: "right" },
      { title: w.finding, width: 4 },
      { title: w.reason, width: 4 },
      { title: w.by, width: 1.2, muted: true },
    ],
    r.dismissed.map((f) => [w.sev[f.severity], `#${f.task_id}`, f.title, f.reason, f.by ?? ""]),
    { empty: w.none },
  );
  doc.space(8);
  doc.text(w.notes, { size: 8, color: [0.42, 0.43, 0.47] });
  return doc.bytes(new Date(r.generated_at));
}

/** The report in a format, with its content type and a file name. */
export function render(r: Report, format: ReportFormat): { body: string | Buffer; type: string; filename: string } {
  const name = `goatboard-security-report-${ymd(r.until)}`;
  if (format === "md") return { body: toMarkdown(r), type: "text/markdown; charset=utf-8", filename: `${name}.md` };
  if (format === "html") return { body: toHtml(r), type: "text/html; charset=utf-8", filename: `${name}.html` };
  if (format === "pdf") return { body: toPdf(r), type: "application/pdf", filename: `${name}.pdf` };
  return { body: JSON.stringify(r, null, 2), type: "application/json", filename: `${name}.json` };
}
