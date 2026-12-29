/**
 * Findings as CSV: one row per finding, for a spreadsheet or another tracker.
 *
 * Scanner text (titles, rules, locations) is untrusted. A cell that a spreadsheet would read as a formula (`=`, `+`,
 * `-`, `@`, a tab or a carriage return first) gets a leading `'`, so opening the file never runs anything; every cell
 * with a delimiter, a quote or a line break is quoted (RFC 4180). The file starts with a UTF-8 byte order mark, so
 * Excel reads accents right, and lines end in CRLF.
 */
import * as board from "./db.ts";
import { listFindings, SEVERITIES, type Severity, slaResolver } from "./findings.ts";
import { parseOptions, type ReportOptions } from "./report.ts";

const DAY = 86_400_000;
/** so Excel reads the file as UTF-8 */
const BOM = String.fromCharCode(0xfeff);
export const CSV_DELIMITERS = [",", ";", "\t"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];
export const FINDING_STATES = ["open", "fixed", "verified", "dismissed"] as const;

export const CSV_COLUMNS = [
  "task_id",
  "title",
  "state",
  "severity",
  "task_status",
  "kind",
  "tool",
  "rule",
  "cwe",
  "location",
  "workdir",
  "labels",
  "first_seen",
  "last_seen",
  "times_seen",
  "days_open",
  "sla_days",
  "sla_label",
  "due",
  "days_overdue",
  "closed_at",
  "days_to_fix",
  "verified_at",
  "dismissed_reason",
  "dismissed_by",
] as const;

export interface CsvOptions extends ReportOptions {
  /** only findings in these states */
  states?: string[];
  delimiter?: CsvDelimiter;
}

/** Query parameters (the API's, the CLI's) to options; throws a BoardError on a bad one. */
export function parseCsvOptions(q: Record<string, string | undefined>): CsvOptions {
  const o: CsvOptions = parseOptions({ ...q, since: undefined, until: undefined });
  if (q.state) {
    const states = q.state.split(",").map((s) => s.trim().toLowerCase());
    const bad = states.find((s) => !FINDING_STATES.includes(s as (typeof FINDING_STATES)[number]));
    if (bad) throw new board.BoardError(`state is one or more of ${FINDING_STATES.join(", ")}`);
    o.states = states;
  }
  const d = q.delimiter === "semicolon" ? ";" : q.delimiter === "tab" ? "\t" : q.delimiter === "comma" ? "," : q.delimiter;
  if (d) {
    if (!CSV_DELIMITERS.includes(d as CsvDelimiter)) throw new board.BoardError("delimiter is comma, semicolon or tab");
    o.delimiter = d as CsvDelimiter;
  }
  return o;
}

/** A spreadsheet would take these first characters for a formula. */
const FORMULA = /(^|[,;\t\r\n])([ \t]*)([=+\-@\t\r|])/g;

/** One cell: neutralized if it could be a formula, quoted if it must be. */
export function csvCell(v: string | number | null | undefined, delimiter: CsvDelimiter = ","): string {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = v.replace(/\0/g, "");
  // a spreadsheet may split a cell on any of these when it guesses the separator, and run a part that starts like a
  // formula: every part is defused, not only the start of the cell, and leading blanks do not hide one
  s = s.replace(FORMULA, "$1$2'$3");
  return /[,;\t\r\n"]/.test(s) || s.includes(delimiter) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A local date and time a spreadsheet reads as one: `2026-12-28 16:55`. */
export function csvTime(ms: number | null | undefined): string {
  if (ms == null) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const rank = (s: string) => SEVERITIES.indexOf(s as Severity);
const days = (ms: number) => Math.max(0, Math.floor(ms / DAY));

/** The findings that pass the options, as CSV, most severe first. */
export function findingsCsv(o: CsvOptions = {}, now = Date.now()): { body: string; filename: string; count: number } {
  const delimiter = o.delimiter ?? ",";
  const slaOf = slaResolver();
  const labelled = o.labels?.length ? new Set(board.listTasks({ label: o.labels.join(",") }).map((t) => t.id)) : null;
  const base = o.workdir?.replace(/\/+$/, "");
  const under = (w: string | null) => !base || (w != null && (w === base || w.startsWith(`${base}/`)));
  const rows = listFindings().filter(
    (f) =>
      under(f.workdir) &&
      (!o.min_severity || rank(f.severity) <= rank(o.min_severity)) &&
      (!labelled || labelled.has(f.task_id)) &&
      (!o.states || o.states.includes(f.state)),
  );
  const lines = [CSV_COLUMNS.join(delimiter)];
  for (const f of rows) {
    const open = f.state === "open";
    const { days: limit, label: slaLabel } = slaOf(f.severity, f.labels);
    const age = now - f.first_seen;
    const due = open && limit != null ? f.first_seen + limit * DAY : null;
    const closed = open ? null : f.closed_at;
    const cells: (string | number | null)[] = [
      f.task_id,
      f.title,
      f.state,
      f.severity,
      f.status,
      f.kind,
      f.tool,
      f.rule,
      f.cwe,
      f.location,
      f.workdir,
      f.labels.join(" "),
      csvTime(f.first_seen),
      csvTime(f.last_seen),
      f.seen_count,
      open ? days(age) : null,
      limit,
      slaLabel,
      due == null ? null : csvTime(due).slice(0, 10),
      due != null && now > due ? days(now - due) : null,
      csvTime(closed),
      closed != null && f.state !== "dismissed" ? days(closed - f.first_seen) : null,
      csvTime(f.verified_at),
      f.dismissed_reason,
      f.dismissed_by,
    ];
    lines.push(cells.map((c) => csvCell(c, delimiter)).join(delimiter));
  }
  return {
    body: `${BOM}${lines.join("\r\n")}\r\n`,
    filename: `findings-${csvTime(now).slice(0, 10)}.csv`,
    count: rows.length,
  };
}
