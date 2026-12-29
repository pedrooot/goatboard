import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as board from "./db.ts";
import { getLabelSlas, type LabelSla, listFindings, SEVERITIES, type Severity, slaResolver } from "./findings.ts";
import { HOME, privateDir } from "./paths.ts";
import { hex, INK, MUTED, type Para, PdfDoc, type Rgb } from "./pdf.ts";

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
  /** the label whose own SLA this finding follows, or null for the board's */
  sla_label: string | null;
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
  /** the SLAs the report was made with, in days (null: none): the board's, or its labels' for a report on labels */
  sla_days: Record<Severity, number | null>;
  /** the labels whose own SLAs some open finding in the report follows */
  sla_by_label: Record<string, LabelSla>;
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
  const slaOf = slaResolver();
  // the SLA of each severity for the report's scope: a report on a client's label has that client's
  const slaDays = Object.fromEntries(SEVERITIES.map((s) => [s, slaOf(s, o.labels ?? []).days])) as Record<Severity, number | null>;
  const usedLabels = new Set<string>();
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
      const { days: sla, label: slaLabel } = slaOf(f.severity, f.labels);
      if (slaLabel) usedLabels.add(slaLabel);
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
        sla_label: slaLabel,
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
    sla_days: slaDays,
    sla_by_label: Object.fromEntries([...usedLabels].sort().map((l) => [l, getLabelSlas()[l]])),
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
    notes: (sla: string, byLabel: string) =>
      `Open findings are as of the moment the report was made. A finding is fixed when its task is done, and verified when a later scan no longer reports it. SLAs in days: ${sla}.${byLabel ? ` Findings with these labels follow their own: ${byLabel}.` : ""}`,
    openN: (n: number) => (n === 1 ? "1 open finding" : `${n} open findings`),
    noneOpen: "No open findings.",
    lateTail: (n: number) => `, ${n} past ${n === 1 ? "its" : "their"} SLA.`,
    allOk: ", all within their SLA.",
    story: (s: Report["summary"]) =>
      `In the period, ${s.found} found, ${s.fixed} fixed (${s.verified} verified by a later scan) and ${s.dismissed} dismissed.` +
      (s.mean_days_to_fix != null ? ` Fixes took ${s.mean_days_to_fix} days on average.` : "") +
      (s.oldest_open_days != null ? ` The oldest open finding has waited ${Math.floor(s.oldest_open_days)} days.` : ""),
    kpiOpen: "Open now",
    kpiLate: "Past their SLA",
    kpiFixed: "Fixed in the period",
    kpiMean: "Mean days to fix",
    sevTitle: "Open by severity",
    nOpen: (n: number) => `${n} open`,
    nLate: (n: number) => `${n} late`,
    nVerified: (n: number) => `${n} verified`,
    slaNote: (d: number | null, late: number) => (d == null ? "no SLA" : `SLA ${d} days${late ? ` · ${late} late` : ""}`),
    lateShort: (d: number) => `${Math.ceil(d)} d late`,
    dueIn: (d: number) => `due in ${d} d`,
    verifiedPill: "Verified",
    notVerified: "Not verified yet",
    howToRead: "How to read this report",
    generatedOn: (s: string) => `Generated ${s}`,
    months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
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
    notes: (sla: string, byLabel: string) =>
      `Los hallazgos abiertos son los del momento en que se generó el informe. Un hallazgo está arreglado cuando su tarea está hecha, y verificado cuando un escaneo posterior ya no lo detecta. SLA en días: ${sla}.${byLabel ? ` Los hallazgos con estas etiquetas siguen los suyos: ${byLabel}.` : ""}`,
    openN: (n: number) => (n === 1 ? "1 hallazgo abierto" : `${n} hallazgos abiertos`),
    noneOpen: "Ningún hallazgo abierto.",
    lateTail: (n: number) => `, ${n} fuera de SLA.`,
    allOk: ", todos dentro de su SLA.",
    story: (s: Report["summary"]) =>
      `En el periodo: ${s.found} encontrados, ${s.fixed} arreglados (${s.verified} verificados por un escaneo posterior) y ${s.dismissed} descartados.` +
      (s.mean_days_to_fix != null ? ` Los arreglos tardaron ${s.mean_days_to_fix} días de media.` : "") +
      (s.oldest_open_days != null ? ` El hallazgo abierto más antiguo lleva ${Math.floor(s.oldest_open_days)} días esperando.` : ""),
    kpiOpen: "Abiertos ahora",
    kpiLate: "Fuera de SLA",
    kpiFixed: "Arreglados en el periodo",
    kpiMean: "Días medios hasta arreglar",
    sevTitle: "Abiertos por severidad",
    nOpen: (n: number) => `${n} abiertos`,
    nLate: (n: number) => `${n} fuera de plazo`,
    nVerified: (n: number) => `${n} verificados`,
    slaNote: (d: number | null, late: number) => (d == null ? "sin SLA" : `SLA ${d} días${late ? ` · ${late} fuera de plazo` : ""}`),
    lateShort: (d: number) => `${Math.ceil(d)} d tarde`,
    dueIn: (d: number) => `vence en ${d} d`,
    verifiedPill: "Verificado",
    notVerified: "Sin verificar",
    howToRead: "Cómo leer este informe",
    generatedOn: (s: string) => `Generado el ${s}`,
    months: ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"],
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

/** How to read the report, with the SLAs it was made with. */
function notes(r: Report) {
  const w = WORDS[r.lang];
  const list = (d: LabelSla) =>
    SEVERITIES.filter((s) => s in d)
      .map((s) => `${w.sev[s].toLowerCase()} ${d[s] ?? w.noSla}`)
      .join(", ");
  const own = Object.entries(r.sla_by_label ?? {}).map(([l, d]) => `${l}: ${list(d)}`);
  return w.notes(list(r.sla_days), own.join("; "));
}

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
  for (const s of SEVERITIES) out.push(`| ${w.sev[s]} | ${r.summary.open[s]} | ${r.sla_days[s] ?? w.noSla} |`);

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
  out.push("", `_${notes(r)}_`, "");
  return out.join("\n");
}

// ---------- design ----------

const ACCENT_HEX = "#4f46e5";
const SEV_HEX: Record<Severity, string> = { critical: "#c4262e", high: "#e8590c", medium: "#c98a00", low: "#2f74d0", info: "#8b90a0" };
const LATE_BG = "#fdeaea";
const OK_BG = "#e4f4ea";
const OK_FG = "#1f7a45";

const longDate = (ms: number, lang: Lang) => {
  const d = new Date(ms);
  return `${d.getDate()} ${WORDS[lang].months[d.getMonth()]} ${d.getFullYear()}`;
};
const period = (r: Report) => `${longDate(r.since, r.lang)} – ${longDate(r.until, r.lang)}`;
const stamp = (r: Report) => {
  const d = new Date(r.generated_at);
  return `${longDate(r.generated_at, r.lang)}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const scopeText = (r: Report) => {
  const [, , [k, v]] = meta(r);
  return `${k}: ${v}`;
};
/** Overdue findings by severity. */
const lateBy = (r: Report, s: Severity) => r.open.filter((f) => f.severity === s && f.overdue_days != null).length;
/** What an open finding's SLA says: late, due in some days, or none. */
const slaState = (r: Report, f: OpenRow) => {
  const w = WORDS[r.lang];
  if (f.overdue_days != null) return { text: w.lateShort(f.overdue_days), late: true };
  if (f.sla_days == null) return { text: w.noSla, late: false };
  return { text: w.dueIn(Math.max(0, Math.floor(f.sla_days - f.days_open))), late: false };
};

// ---------- HTML ----------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function toHtml(r: Report): string {
  const w = WORDS[r.lang];
  const s = r.summary;
  const tag = (sev: Severity) => `<span class="tag" style="color:${SEV_HEX[sev]}">${esc(w.sev[sev])}</span>`;
  const table = (head: [string, string?][], rows: { sev: Severity; cells: string[] }[]) =>
    rows.length
      ? `<table><thead><tr>${head.map(([h, cls]) => `<th${cls ? ` class="${cls}"` : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows
          .map(
            (row) =>
              `<tr style="--sev:${SEV_HEX[row.sev]}">${row.cells.map((c, i) => `<td${head[i][1] ? ` class="${head[i][1]}"` : ""}>${c}</td>`).join("")}</tr>`,
          )
          .join("")}</tbody></table>`
      : `<p class="none">${esc(w.none)}</p>`;
  const finding = (title: string, sub: string) => `<div class="title">${esc(title)}</div><div class="sub">${esc(sub)}</div>`;
  const section = (n: number, title: string, aside: string) =>
    `<div class="section"><span class="num">${String(n).padStart(2, "0")}</span><h2>${esc(title)}</h2><span class="aside">${esc(aside)}</span></div>`;
  const total = s.open_total || 1;
  const maxSev = Math.max(1, ...SEVERITIES.map((x) => s.open[x]));
  return `<!doctype html>
<html lang="${r.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(w.title)} · ${esc(period(r))}</title>
<style>
  :root { --ink: #15171c; --muted: #6b7080; --faint: #e7e9ee; --wash: #f5f6f8; --accent: ${ACCENT_HEX}; --late: ${SEV_HEX.critical}; }
  * { box-sizing: border-box; }
  body { margin: 0 auto; max-width: 960px; padding: 48px 40px 64px; font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Helvetica, Arial, sans-serif; color: var(--ink); -webkit-font-smoothing: antialiased; }
  .masthead { display: flex; justify-content: space-between; align-items: center; padding-bottom: 9px; border-bottom: 1.5px solid var(--ink); font-size: 10.5px; font-weight: 700; letter-spacing: .18em; text-transform: uppercase; }
  .masthead .brand::before { content: ""; display: inline-block; width: 9px; height: 9px; background: var(--accent); margin-right: 9px; vertical-align: -1px; }
  .masthead .kind { color: var(--muted); }
  h1 { font-size: 38px; line-height: 1.1; letter-spacing: -.02em; margin: 34px 0 8px; }
  .meta { color: var(--muted); font-size: 12.5px; }
  .shape { display: flex; gap: 2px; height: 10px; margin: 30px 0 9px; }
  .shape span { display: block; height: 100%; }
  .shape .empty { flex: 1; background: var(--faint); }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 18px; color: var(--muted); font-size: 12px; }
  .legend i { display: inline-block; width: 9px; height: 9px; margin-right: 6px; vertical-align: -.5px; }
  .headline { font-size: 25px; font-weight: 700; letter-spacing: -.01em; line-height: 1.25; margin: 26px 0 6px; }
  .headline .late { color: var(--late); }
  .story { color: var(--muted); font-size: 15px; max-width: 760px; margin: 0; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 22px; margin: 30px 0 8px; }
  .kpi { border-top: 2px solid var(--ink); padding-top: 8px; }
  .kpi b { display: block; font-size: 34px; line-height: 1.15; letter-spacing: -.02em; }
  .kpi span { color: var(--muted); font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; }
  .kpi.alert { border-color: var(--late); } .kpi.alert b { color: var(--late); }
  .section { display: flex; align-items: baseline; gap: 12px; margin: 44px 0 0; padding-bottom: 9px; border-bottom: 1.2px solid var(--ink); break-after: avoid; }
  .section .num { color: var(--accent); font-size: 11px; font-weight: 700; letter-spacing: .1em; }
  .section h2 { font-size: 19px; margin: 0; flex: 1; }
  .section .aside { color: var(--muted); font-size: 12.5px; }
  .bars { display: grid; grid-template-columns: 90px 1fr 48px 190px; align-items: center; }
  .bars > * { padding: 9px 0; border-bottom: 1px solid var(--faint); }
  .bars .track { height: 100%; display: flex; align-items: center; }
  .bars .track::before { content: ""; display: block; height: 7px; border-radius: 4px; background: var(--wash); width: 100%; }
  .bars .track { position: relative; }
  .bars .fill { position: absolute; left: 0; height: 7px; border-radius: 4px; }
  .bars .n { text-align: right; font-weight: 700; padding-right: 14px; }
  .bars .note { text-align: right; color: var(--muted); font-size: 12px; }
  .bars .note.late { color: var(--late); }
  .tag { font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; white-space: nowrap; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; color: var(--muted); font-size: 9.5px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; padding: 12px 8px 7px; border-bottom: 1px solid var(--ink); }
  td { padding: 9px 8px; border-bottom: 1px solid var(--faint); vertical-align: top; }
  tbody td:first-child { box-shadow: inset 3px 0 0 var(--sev); padding-left: 12px; }
  th.r, td.r { text-align: right; white-space: nowrap; }
  td.id { color: var(--muted); white-space: nowrap; }
  .title { font-weight: 500; }
  .sub { color: var(--muted); font: 11.5px/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace; word-break: break-all; margin-top: 2px; }
  .pill { display: inline-block; border-radius: 999px; padding: 1px 9px; font-size: 11px; font-weight: 700; white-space: nowrap; }
  .pill.late { background: ${LATE_BG}; color: var(--late); }
  .pill.ok { background: ${OK_BG}; color: ${OK_FG}; }
  .soft { color: var(--muted); white-space: nowrap; }
  .reason { font-style: italic; }
  .none { color: var(--muted); font-style: italic; }
  .notes { margin-top: 48px; padding-top: 12px; border-top: 1px solid var(--faint); color: var(--muted); font-size: 12px; }
  .notes b { display: block; color: var(--ink); font-size: 10px; letter-spacing: .1em; text-transform: uppercase; margin-bottom: 4px; }
  @media print { body { padding: 0; max-width: none; } @page { size: A4; margin: 16mm 15mm; } tr { break-inside: avoid; } * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>
</head>
<body>
<header class="masthead"><span class="brand">GoatBoard</span><span class="kind">${esc(w.title)}</span></header>
<h1>${esc(period(r))}</h1>
<div class="meta">${esc(w.generatedOn(stamp(r)))} · ${esc(scopeText(r))}</div>
<div class="shape">${
    s.open_total
      ? SEVERITIES.filter((x) => s.open[x])
          .map((x) => `<span style="flex:${s.open[x] / total};background:${SEV_HEX[x]}"></span>`)
          .join("")
      : '<span class="empty"></span>'
  }</div>
<div class="legend">${SEVERITIES.map((x) => `<span><i style="background:${SEV_HEX[x]}"></i>${esc(w.sev[x])} ${s.open[x]}</span>`).join("")}</div>
<p class="headline">${
    s.open_total
      ? `${esc(w.openN(s.open_total))}${s.overdue ? `<span class="late">${esc(w.lateTail(s.overdue))}</span>` : esc(w.allOk)}`
      : esc(w.noneOpen)
  }</p>
<p class="story">${esc(w.story(s))}</p>
<div class="kpis">
  <div class="kpi"><b>${s.open_total}</b><span>${esc(w.kpiOpen)}</span></div>
  <div class="kpi${s.overdue ? " alert" : ""}"><b>${s.overdue}</b><span>${esc(w.kpiLate)}</span></div>
  <div class="kpi"><b>${s.fixed}</b><span>${esc(w.kpiFixed)}</span></div>
  <div class="kpi"><b>${fmt(s.mean_days_to_fix)}</b><span>${esc(w.kpiMean)}</span></div>
</div>
${section(1, w.sevTitle, w.nOpen(s.open_total))}
<div class="bars">${SEVERITIES.map((x) => {
    const late = lateBy(r, x);
    return `${tag(x)}<div class="track"><span class="fill" style="width:${s.open[x] ? Math.max(1.5, (s.open[x] / maxSev) * 100) : 0}%;background:${SEV_HEX[x]}"></span></div><div class="n">${s.open[x]}</div><div class="note${late ? " late" : ""}">${esc(w.slaNote(r.sla_days[x], late))}</div>`;
  }).join("")}</div>
${section(2, w.openTitle, `${w.nOpen(r.open.length)} · ${w.nLate(s.overdue)}`)}
${table(
  [[w.severity], ["#"], [w.finding], [w.age, "r"], [w.state, "r"]],
  r.open.map((f) => {
    const st = slaState(r, f);
    return {
      sev: f.severity,
      cells: [
        tag(f.severity),
        `#${f.task_id}`,
        finding(`${f.title}${f.cwe ? ` (${f.cwe})` : ""}`, `${f.tool} · ${where(f)}`),
        String(Math.floor(f.days_open)),
        st.late ? `<span class="pill late">${esc(st.text)}</span>` : `<span class="soft">${esc(st.text)}</span>`,
      ],
    };
  }),
).replace(/<td>#/g, '<td class="id">#')}
${section(3, w.fixedTitle, `${s.fixed} · ${w.nVerified(s.verified)}`)}
${table(
  [[w.severity], ["#"], [w.finding], [w.toFix, "r"], [w.check, "r"]],
  r.fixed.map((f) => ({
    sev: f.severity,
    cells: [
      tag(f.severity),
      `#${f.task_id}`,
      finding(f.title, `${f.tool} · ${ymd(f.first_seen)} – ${ymd(f.closed_at)}`),
      String(f.days_to_fix),
      f.verified ? `<span class="pill ok">${esc(w.verifiedPill)}</span>` : `<span class="soft">${esc(w.notVerified)}</span>`,
    ],
  })),
).replace(/<td>#/g, '<td class="id">#')}
${section(4, w.dismissedTitle, String(s.dismissed))}
${table(
  [[w.severity], ["#"], [w.finding], [w.reason], [w.by]],
  r.dismissed.map((f) => ({
    sev: f.severity,
    cells: [
      tag(f.severity),
      `#${f.task_id}`,
      finding(f.title, f.tool),
      `<span class="reason">${esc(f.reason)}</span>`,
      `<span class="soft">${esc(f.by ?? "")}${f.closed_at ? `<br>${ymd(f.closed_at)}` : ""}</span>`,
    ],
  })),
).replace(/<td>#/g, '<td class="id">#')}
<p class="notes"><b>${esc(w.howToRead)}</b>${esc(notes(r))}</p>
</body>
</html>
`;
}

// ---------- PDF ----------

const SEV_RGB = Object.fromEntries(SEVERITIES.map((s) => [s, hex(SEV_HEX[s])])) as Record<Severity, Rgb>;

export function toPdf(r: Report): Buffer {
  const w = WORDS[r.lang];
  const s = r.summary;
  const accent = hex(ACCENT_HEX);
  const late = SEV_RGB.critical;
  const doc = new PdfDoc(`${w.title} · ${period(r)}`, ["GoatBoard", `${w.title} · ${period(r)}`], `${w.generatedOn(stamp(r))} · ${scopeText(r)}`);
  const byName = Object.fromEntries(SEVERITIES.map((x) => [w.sev[x], SEV_RGB[x]])) as Record<string, Rgb>;
  const tag = (cell: string) => byName[cell] ?? null;
  const sub = (text: string): Para[] => [{ text, font: "mono", size: 6.9, color: MUTED }];

  // cover
  doc.masthead("GoatBoard", w.title, accent);
  doc.space(30);
  doc.text(period(r), { size: 27, font: "bold", lead: 32 });
  doc.space(2);
  doc.text(`${w.generatedOn(stamp(r))} · ${scopeText(r)}`, { size: 8.8, color: MUTED });
  doc.space(26);
  doc.stackedBar(SEVERITIES.map((x) => ({ value: s.open[x], color: SEV_RGB[x] })));
  doc.space(2);
  doc.legend(SEVERITIES.map((x) => ({ label: `${w.sev[x]} ${s.open[x]}`, color: SEV_RGB[x] })));
  doc.space(20);
  if (s.open_total)
    doc.runs(
      [
        { text: w.openN(s.open_total), font: "bold" },
        s.overdue ? { text: w.lateTail(s.overdue), font: "bold", color: late } : { text: w.allOk, font: "bold" },
      ],
      18,
    );
  else doc.runs([{ text: w.noneOpen, font: "bold" }], 18);
  doc.space(4);
  doc.text(w.story(s), { size: 10, color: MUTED, lead: 15 });
  doc.space(26);
  doc.kpis([
    { label: w.kpiOpen, value: String(s.open_total) },
    { label: w.kpiLate, value: String(s.overdue), color: s.overdue ? late : undefined },
    { label: w.kpiFixed, value: String(s.fixed) },
    { label: w.kpiMean, value: fmt(s.mean_days_to_fix) },
  ]);

  doc.section("01", w.sevTitle, w.nOpen(s.open_total), accent);
  doc.bars(
    SEVERITIES.map((x) => {
      const n = lateBy(r, x);
      return { label: w.sev[x], value: s.open[x], color: SEV_RGB[x], note: w.slaNote(r.sla_days[x], n), noteColor: n ? late : undefined };
    }),
  );

  doc.section("02", w.openTitle, `${w.nOpen(r.open.length)} · ${w.nLate(s.overdue)}`, accent);
  const lateTexts = new Set<string>();
  doc.table(
    [
      { title: w.severity, width: 1.2, tag },
      { title: "#", width: 0.55, color: MUTED },
      { title: w.finding, width: 5.7 },
      { title: w.age, width: 1, align: "right" },
      {
        title: w.state,
        width: 1.45,
        align: "right",
        color: MUTED,
        size: 7.8,
        pill: (c) => (lateTexts.has(c) ? { bg: hex(LATE_BG), fg: late } : null),
      },
    ],
    r.open.map((f) => {
      const st = slaState(r, f);
      if (st.late) lateTexts.add(st.text);
      return [
        w.sev[f.severity],
        `#${f.task_id}`,
        [{ text: `${f.title}${f.cwe ? ` (${f.cwe})` : ""}` }, ...sub(`${f.tool} · ${where(f)}`)],
        String(Math.floor(f.days_open)),
        st.text,
      ];
    }),
    { stripe: (i) => SEV_RGB[r.open[i].severity], empty: w.none },
  );

  doc.section("03", w.fixedTitle, `${s.fixed} · ${w.nVerified(s.verified)}`, accent);
  doc.table(
    [
      { title: w.severity, width: 1.2, tag },
      { title: "#", width: 0.55, color: MUTED },
      { title: w.finding, width: 5.5 },
      { title: w.toFix, width: 1.1, align: "right" },
      {
        title: w.check,
        width: 1.55,
        align: "right",
        color: MUTED,
        size: 7.8,
        pill: (c) => (c === w.verifiedPill ? { bg: hex(OK_BG), fg: hex(OK_FG) } : null),
      },
    ],
    r.fixed.map((f) => [
      w.sev[f.severity],
      `#${f.task_id}`,
      [{ text: f.title }, ...sub(`${f.tool} · ${ymd(f.first_seen)} – ${ymd(f.closed_at)}`)],
      String(f.days_to_fix),
      f.verified ? w.verifiedPill : w.notVerified,
    ]),
    { stripe: (i) => SEV_RGB[r.fixed[i].severity], empty: w.none },
  );

  doc.section("04", w.dismissedTitle, String(s.dismissed), accent);
  doc.table(
    [
      { title: w.severity, width: 1.2, tag },
      { title: "#", width: 0.55, color: MUTED },
      { title: w.finding, width: 3.6 },
      { title: w.reason, width: 3.6, font: "italic" },
      { title: w.by, width: 1.25, color: MUTED },
    ],
    r.dismissed.map((f) => [
      w.sev[f.severity],
      `#${f.task_id}`,
      [{ text: f.title }, ...sub(f.tool)],
      f.reason,
      [
        { text: f.by ?? "", color: MUTED },
        { text: f.closed_at ? ymd(f.closed_at) : "", color: MUTED, size: 7.5 },
      ],
    ]),
    { stripe: (i) => SEV_RGB[r.dismissed[i].severity], empty: w.none },
  );

  doc.space(28);
  doc.ensure(60);
  doc.label(w.howToRead, INK, 6.5);
  doc.space(2);
  doc.text(notes(r), { size: 8, color: MUTED, lead: 12 });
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

// ---------- saved reports ----------

/**
 * Reports the board made and kept: by a recurring report (schedules.ts) or on request. The files live in the board's
 * home, under reports/, named by the board (never by a request), and the oldest go once there are MAX_SAVED_REPORTS.
 */
export const REPORTS_DIR = process.env.BOARD_REPORTS_DIR ?? join(HOME, "reports");
export const MAX_SAVED_REPORTS = 200;
export const SAVED_FORMATS = ["pdf", "html", "md"] as const;
export type SavedFormat = (typeof SAVED_FORMATS)[number];

export interface SavedReport {
  id: number;
  title: string;
  format: SavedFormat;
  filename: string;
  size: number;
  since: number;
  until: number;
  /** the recurring report that made it, or null */
  schedule_id: number | null;
  summary: { open_total: number; overdue: number; fixed: number; verified: number; dismissed: number };
  created_at: number;
}

board.db.exec(`
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    since INTEGER NOT NULL,
    until INTEGER NOT NULL,
    schedule_id INTEGER,
    summary TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const reportRow = (r: Record<string, unknown>): SavedReport => ({ ...(r as unknown as SavedReport), summary: JSON.parse(String(r.summary)) });

export const listReports = (): SavedReport[] =>
  (board.db.prepare("SELECT * FROM reports ORDER BY id DESC").all() as Record<string, unknown>[]).map(reportRow);

export function getReport(id: number): SavedReport {
  const r = board.db.prepare("SELECT * FROM reports WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new board.BoardError(`report ${id} not found`, 404);
  return reportRow(r);
}

/** Where a saved report's file is: always inside REPORTS_DIR. */
export function reportFile(r: SavedReport) {
  if (!/^[\w.-]+$/.test(r.filename) || basename(r.filename) !== r.filename) throw new board.BoardError(`report ${r.id} has no file`, 404);
  return join(REPORTS_DIR, r.filename);
}

export const CONTENT_TYPES: Record<SavedFormat, string> = {
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

/** Makes a report, keeps its file, and says so (a `report.created` event, which a recurring one turns into a notification). */
export function saveReport(
  o: ReportOptions,
  format: SavedFormat,
  meta: { title?: string; schedule_id?: number | null } = {},
  actor = "human",
  now = Date.now(),
): SavedReport {
  if (!SAVED_FORMATS.includes(format)) throw new board.BoardError(`format is one of ${SAVED_FORMATS.join(", ")}`);
  const r = buildReport(o, now);
  const out = render(r, format);
  const body = typeof out.body === "string" ? Buffer.from(out.body, "utf8") : out.body;
  const title = (meta.title?.trim() || `${WORDS[r.lang].title} ${ymd(r.since)} – ${ymd(r.until)}`).slice(0, 200);
  const s = r.summary;
  const summary = { open_total: s.open_total, overdue: s.overdue, fixed: s.fixed, verified: s.verified, dismissed: s.dismissed };
  const { id } = board.db
    .prepare("INSERT INTO reports (title, format, since, until, schedule_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .get(title, format, r.since, r.until, meta.schedule_id ?? null, JSON.stringify(summary), now) as { id: number };
  const filename = `${id}-${out.filename}`;
  try {
    privateDir(REPORTS_DIR);
    // never over a file that is there already (a link someone left in its place)
    writeFileSync(join(REPORTS_DIR, filename), body, { mode: 0o600, flag: "wx" });
  } catch (e) {
    board.db.prepare("DELETE FROM reports WHERE id = ?").run(id);
    throw new board.BoardError(`could not write the report: ${(e as Error).message}`, 500);
  }
  board.db.prepare("UPDATE reports SET filename = ?, size = ? WHERE id = ?").run(filename, body.length, id);
  // the oldest go
  for (const old of board.db.prepare("SELECT id FROM reports ORDER BY id DESC LIMIT -1 OFFSET ?").all(MAX_SAVED_REPORTS) as { id: number }[])
    deleteReport(old.id, "system");
  const saved = getReport(id);
  board.emit("report.created", actor, null, { id, title, format, since: r.since, until: r.until, schedule_id: saved.schedule_id, ...summary });
  return saved;
}

export function deleteReport(id: number, actor = "human") {
  const r = getReport(id);
  try {
    rmSync(reportFile(r), { force: true });
  } catch {
    // no file: the row goes all the same
  }
  board.db.prepare("DELETE FROM reports WHERE id = ?").run(id);
  board.emit("report.deleted", actor, null, { id });
}

/** What a recurring report makes each time it runs. */
export interface ReportSchedule {
  format: SavedFormat;
  /** the period: this many days up to the run */
  period_days: number;
  min_severity: Severity | null;
  workdir: string | null;
  /** only findings whose task has every one of these labels */
  labels: string[];
  lang: Lang;
}

export function checkReportSchedule(x: unknown, fallbackDays = 7): ReportSchedule {
  const v = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
  const format = (v.format ?? "pdf") as SavedFormat;
  if (!SAVED_FORMATS.includes(format)) throw new board.BoardError(`report.format is one of ${SAVED_FORMATS.join(", ")}`);
  const period = Number(v.period_days ?? fallbackDays);
  if (!Number.isInteger(period) || period < 1 || period > 366)
    throw new board.BoardError("report.period_days is a whole number of days from 1 to 366");
  const sev = v.min_severity == null || v.min_severity === "" ? null : String(v.min_severity).toLowerCase();
  if (sev && !SEVERITIES.includes(sev as Severity)) throw new board.BoardError(`report.min_severity is one of ${SEVERITIES.join(", ")}`);
  const lang = v.lang ?? "en";
  if (lang !== "en" && lang !== "es") throw new board.BoardError("report.lang is en or es");
  const workdir = v.workdir == null ? "" : String(v.workdir).trim();
  if (workdir.length > 500) throw new board.BoardError("report.workdir is at most 500 characters");
  return {
    format,
    period_days: period,
    min_severity: sev as Severity | null,
    workdir: workdir || null,
    labels: board.normalizeLabels(v.labels),
    lang,
  };
}
