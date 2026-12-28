import * as board from "./db.ts";
import { checkReportSchedule, type ReportSchedule, saveReport } from "./report.ts";

/**
 * Recurring tasks: a task the board creates on its own, every few hours, every day or every week ("check the
 * dependencies every Monday", "scan and import the report every night"). Each run creates an ordinary task from the
 * schedule's template, in To do (agents pick it up) or Backlog (it waits for the person).
 *
 * Only the person makes schedules, from the UI, the REST API or the CLI, never through MCP: an agent that could make
 * recurring work could make unbounded work. Times are the board machine's local time. A run the board missed while it
 * was off happens once when it is back, not once per missed occurrence. By default a schedule skips a run while the task
 * it created last is not done, so a slow week does not pile up copies.
 *
 * A schedule of kind "report" makes a security report (report.ts) instead of a task: it is saved on the board and the
 * person is notified.
 */

export type Cadence = { every: "hours"; hours: number } | { every: "day"; at: string } | { every: "week"; day: number; at: string };

export const SCHEDULE_KINDS = ["task", "report"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export interface Schedule {
  id: number;
  /** a task (the default) or a saved security report */
  kind: ScheduleKind;
  /** for a report: what it covers and its format */
  report: ReportSchedule | null;
  title: string;
  description: string;
  type: board.TaskType;
  priority: number;
  assignee: string | null;
  workdir: string | null;
  /** labels the created task gets */
  labels: string[];
  /** where the created task goes */
  status: "todo" | "backlog";
  cadence: Cadence;
  enabled: boolean;
  /** skip a run while the task created last is not done */
  skip_if_open: boolean;
  next_at: number;
  last_at: number | null;
  last_task_id: number | null;
  /** the report it made last, for a report */
  last_report_id: number | null;
  /** why the last run did not create a task, if it did not */
  last_error: string | null;
  runs: number;
  created_at: number;
}

board.db.exec(`
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'task',
    priority INTEGER NOT NULL DEFAULT 0,
    assignee TEXT,
    workdir TEXT,
    status TEXT NOT NULL DEFAULT 'todo',
    cadence TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    skip_if_open INTEGER NOT NULL DEFAULT 1,
    next_at INTEGER NOT NULL,
    last_at INTEGER,
    last_task_id INTEGER,
    last_error TEXT,
    runs INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
`);
// boards that made the table before labels and reports
for (const [col, def] of [
  ["labels", "TEXT NOT NULL DEFAULT '[]'"],
  ["kind", "TEXT NOT NULL DEFAULT 'task'"],
  ["report", "TEXT"],
  ["last_report_id", "INTEGER"],
]) {
  if (!(board.db.prepare("PRAGMA table_info(schedules)").all() as { name: string }[]).some((c) => c.name === col))
    board.db.exec(`ALTER TABLE schedules ADD COLUMN ${col} ${def}`);
}

/** More than this many schedules is a mistake, not a plan. */
export const MAX_SCHEDULES = 100;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function checkCadence(c: unknown): Cadence {
  const x = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
  if (x.every !== "hours" && x.every !== "day" && x.every !== "week") throw new board.BoardError('cadence.every must be "hours", "day" or "week"');
  if (x.every === "hours") {
    const hours = Number(x.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new board.BoardError("cadence.hours must be a whole number from 1 to 168");
    return { every: "hours", hours };
  }
  const at = String(x.at ?? "");
  if (!HHMM.test(at)) throw new board.BoardError("cadence.at must be a time like 09:00 (24-hour, the board machine's local time)");
  if (x.every === "week") {
    const day = Number(x.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new board.BoardError("cadence.day must be 0 (Sunday) to 6 (Saturday)");
    return { every: "week", day, at };
  }
  return { every: "day", at };
}

/** The first time after `from` the cadence comes round, in the board machine's local time. */
export function nextAt(c: Cadence, from: number): number {
  if (c.every === "hours") return from + c.hours * 3_600_000;
  const [h, m] = c.at.split(":").map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(h, m);
  if (c.every === "day") {
    if (d.getTime() <= from) d.setDate(d.getDate() + 1);
    // setHours again: across a daylight saving change, the same wall-clock time
    d.setHours(h, m);
    return d.getTime();
  }
  let ahead = (c.day - d.getDay() + 7) % 7;
  if (ahead === 0 && d.getTime() <= from) ahead = 7;
  d.setDate(d.getDate() + ahead);
  d.setHours(h, m);
  return d.getTime();
}

const row = (r: Record<string, unknown>): Schedule => ({
  ...(r as unknown as Schedule),
  cadence: JSON.parse(String(r.cadence)) as Cadence,
  labels: JSON.parse(String(r.labels || "[]")) as string[],
  kind: (r.kind as ScheduleKind) ?? "task",
  report: r.report ? (JSON.parse(String(r.report)) as ReportSchedule) : null,
  enabled: !!r.enabled,
  skip_if_open: !!r.skip_if_open,
});

export const listSchedules = (): Schedule[] => (board.db.prepare("SELECT * FROM schedules ORDER BY id").all() as Record<string, unknown>[]).map(row);

export function getSchedule(id: number): Schedule {
  const r = board.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) throw new board.BoardError(`schedule ${id} not found`, 404);
  return row(r);
}

export type ScheduleInput = Partial<
  Omit<Schedule, "id" | "next_at" | "last_at" | "last_task_id" | "last_report_id" | "last_error" | "runs" | "created_at" | "report">
> & { report?: Partial<ReportSchedule> | null };

/** A report's period, by default the time between two runs. */
const daysBetween = (c: Cadence) => (c.every === "week" ? 7 : c.every === "day" ? 1 : Math.max(1, Math.ceil(c.hours / 24)));

/** The template fields, checked; only those given. */
function check(p: ScheduleInput) {
  if (!p || typeof p !== "object") throw new board.BoardError("expected an object");
  const out: Record<string, unknown> = {};
  if (p.title !== undefined) {
    const title = String(p.title ?? "").trim();
    if (!title || title.length > 200) throw new board.BoardError("title is required, at most 200 characters");
    out.title = title;
  }
  if (p.description !== undefined) {
    const d = String(p.description ?? "");
    if (d.length > 20_000) throw new board.BoardError("description is at most 20,000 characters");
    out.description = d;
  }
  if (p.type !== undefined) {
    if (!board.TASK_TYPES.includes(p.type)) throw new board.BoardError(`type must be one of ${board.TASK_TYPES.join(", ")}`);
    out.type = p.type;
  }
  if (p.priority !== undefined) {
    const n = Number(p.priority);
    if (!Number.isInteger(n) || n < 0 || n > 3) throw new board.BoardError("priority must be 0 to 3");
    out.priority = n;
  }
  for (const k of ["assignee", "workdir"] as const)
    if (p[k] !== undefined) {
      const v = p[k] == null ? "" : String(p[k]).trim();
      if (v.length > 500) throw new board.BoardError(`${k} is at most 500 characters`);
      out[k] = v || null;
    }
  if (p.labels !== undefined) out.labels = board.normalizeLabels(p.labels);
  if (p.status !== undefined) {
    if (p.status !== "todo" && p.status !== "backlog") throw new board.BoardError("status must be todo or backlog");
    out.status = p.status;
  }
  if (p.cadence !== undefined) out.cadence = checkCadence(p.cadence);
  if (p.kind !== undefined) {
    if (!SCHEDULE_KINDS.includes(p.kind)) throw new board.BoardError(`kind must be ${SCHEDULE_KINDS.join(" or ")}`);
    out.kind = p.kind;
  }
  if (p.report != null) out.report = checkReportSchedule(p.report, out.cadence ? daysBetween(out.cadence as Cadence) : 7);
  for (const k of ["enabled", "skip_if_open"] as const)
    if (p[k] !== undefined) {
      if (typeof p[k] !== "boolean") throw new board.BoardError(`${k} must be true or false`);
      out[k] = p[k];
    }
  return out;
}

const SQL_VALUE = (v: unknown) =>
  typeof v === "boolean" ? (v ? 1 : 0) : v && typeof v === "object" ? JSON.stringify(v) : (v as string | number | null);

export function createSchedule(p: ScheduleInput, actor = "human"): Schedule {
  const v = check(p);
  if (!v.cadence) throw new board.BoardError("cadence is required");
  if (v.kind === "report") {
    v.title ??= "Security report {date}";
    v.report ??= checkReportSchedule({}, daysBetween(v.cadence as Cadence));
  } else if (v.report) throw new board.BoardError('report settings are for a schedule of kind "report"');
  if (!v.title) throw new board.BoardError("title is required");
  const count = (board.db.prepare("SELECT COUNT(*) AS n FROM schedules").get() as { n: number }).n;
  if (count >= MAX_SCHEDULES) throw new board.BoardError(`at most ${MAX_SCHEDULES} schedules`);
  const now = Date.now();
  const r = board.db
    .prepare(
      `INSERT INTO schedules (title, description, type, priority, assignee, workdir, status, cadence, enabled, skip_if_open, next_at, created_at, labels, kind, report)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      v.title as string,
      (v.description as string) ?? "",
      (v.type as string) ?? "task",
      (v.priority as number) ?? 0,
      (v.assignee as string | null) ?? null,
      (v.workdir as string | null) ?? null,
      (v.status as string) ?? "todo",
      JSON.stringify(v.cadence),
      v.enabled === false ? 0 : 1,
      v.skip_if_open === false ? 0 : 1,
      nextAt(v.cadence as Cadence, now),
      now,
      JSON.stringify(v.labels ?? []),
      (v.kind as string) ?? "task",
      v.report ? JSON.stringify(v.report) : null,
    ) as { id: number };
  const s = getSchedule(r.id);
  board.emit("schedule.created", actor, null, s);
  return s;
}

export function updateSchedule(id: number, p: ScheduleInput, actor = "human"): Schedule {
  const before = getSchedule(id);
  const v = check(p);
  const kind = (v.kind as ScheduleKind | undefined) ?? before.kind;
  if (kind === "report" && !v.report && !before.report) v.report = checkReportSchedule({}, daysBetween((v.cadence as Cadence) ?? before.cadence));
  if (kind === "task" && v.report) throw new board.BoardError('report settings are for a schedule of kind "report"');
  const keys = Object.keys(v);
  if (keys.length) {
    board.db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => SQL_VALUE(v[k])), id);
    // a new cadence, or turning it back on, counts from now: no run for the time it was off
    if (v.cadence || (v.enabled === true && !before.enabled))
      board.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(nextAt((v.cadence as Cadence) ?? before.cadence, Date.now()), id);
  }
  const s = getSchedule(id);
  board.emit("schedule.updated", actor, null, s);
  return s;
}

export function deleteSchedule(id: number, actor = "human") {
  getSchedule(id);
  board.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
  board.emit("schedule.deleted", actor, null, { id });
}

/** The template's title with {date} as the run's day, YYYY-MM-DD in local time. */
function titleFor(s: Schedule, at: number) {
  const d = new Date(at);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return s.title.replaceAll("{date}", date);
}

export interface RunResult {
  schedule: Schedule;
  /** the task it created */
  task_id?: number;
  /** the report it saved, for a report */
  report_id?: number;
  /** why it created none: the last one is still open, or the task could not be created */
  skipped?: string;
}

/**
 * Runs a schedule now: creates its task (or skips, when the last one is still open and the schedule says so), and
 * sets its next run from now. `force` creates the task even when the last one is open: the person asked for it.
 */
export function runSchedule(id: number, actor = "schedule", force = false): RunResult {
  const s = getSchedule(id);
  const now = Date.now();
  const next = nextAt(s.cadence, now);
  if (s.kind === "report") return runReport(s, now, next, actor);
  const open = s.last_task_id
    ? (board.db.prepare("SELECT id, status FROM tasks WHERE id = ?").get(s.last_task_id) as { id: number; status: string } | undefined)
    : undefined;
  if (!force && s.skip_if_open && open && open.status !== "done") {
    const why = `task #${open.id} from the last run is not done yet`;
    board.db.prepare("UPDATE schedules SET next_at = ?, last_error = ? WHERE id = ?").run(next, why, id);
    board.emit("schedule.skipped", actor, open.id, { schedule_id: id, reason: why });
    return { schedule: getSchedule(id), skipped: why };
  }
  try {
    const task = board.createTask(
      {
        title: titleFor(s, now),
        description: `${s.description.trim() ? `${s.description.trim()}\n\n` : ""}(Created by schedule #${s.id}, ${describe(s.cadence)}.)`,
        type: s.type,
        priority: s.priority,
        assignee: s.assignee,
        workdir: s.workdir,
        status: s.status,
        labels: s.labels,
      },
      actor,
    );
    board.db
      .prepare("UPDATE schedules SET next_at = ?, last_at = ?, last_task_id = ?, last_error = NULL, runs = runs + 1 WHERE id = ?")
      .run(next, now, task.id, id);
    board.emit("schedule.ran", actor, task.id, { schedule_id: id });
    return { schedule: getSchedule(id), task_id: task.id };
  } catch (e) {
    const why = (e as Error).message;
    board.db.prepare("UPDATE schedules SET next_at = ?, last_error = ? WHERE id = ?").run(next, why, id);
    board.emit("schedule.skipped", actor, null, { schedule_id: id, reason: why });
    return { schedule: getSchedule(id), skipped: why };
  }
}

/** A recurring report's run: the report for the days up to now, saved on the board. */
function runReport(s: Schedule, now: number, next: number, actor: string): RunResult {
  const o = s.report ?? checkReportSchedule({}, daysBetween(s.cadence));
  try {
    const r = saveReport(
      {
        since: now - o.period_days * 86_400_000,
        until: now,
        workdir: o.workdir ?? undefined,
        min_severity: o.min_severity ?? undefined,
        labels: o.labels.length ? o.labels : undefined,
        lang: o.lang,
      },
      o.format,
      { title: titleFor(s, now), schedule_id: s.id },
      actor,
      now,
    );
    board.db
      .prepare("UPDATE schedules SET next_at = ?, last_at = ?, last_report_id = ?, last_error = NULL, runs = runs + 1 WHERE id = ?")
      .run(next, now, r.id, s.id);
    board.emit("schedule.ran", actor, null, { schedule_id: s.id, report_id: r.id });
    return { schedule: getSchedule(s.id), report_id: r.id };
  } catch (e) {
    const why = (e as Error).message;
    board.db.prepare("UPDATE schedules SET next_at = ?, last_error = ? WHERE id = ?").run(next, why, s.id);
    board.emit("schedule.skipped", actor, null, { schedule_id: s.id, reason: why });
    return { schedule: getSchedule(s.id), skipped: why };
  }
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The cadence in words, for the task's description and the CLI. */
export function describe(c: Cadence) {
  if (c.every === "hours") return c.hours === 1 ? "every hour" : `every ${c.hours} hours`;
  if (c.every === "day") return `every day at ${c.at}`;
  return `every ${DAYS[c.day]} at ${c.at}`;
}

/** Runs every enabled schedule that is due. */
export function runDue(now = Date.now()): RunResult[] {
  const due = board.db.prepare("SELECT id FROM schedules WHERE enabled = 1 AND next_at <= ? ORDER BY next_at").all(now) as { id: number }[];
  return due.map((d) => runSchedule(d.id));
}

let timer: ReturnType<typeof setInterval> | null = null;
/** Every 30 seconds, and once right away: a run missed while the board was off happens now, once. */
export function startSchedules() {
  if (timer) return;
  const tick = () => {
    try {
      runDue();
    } catch (e) {
      console.error("[schedules]", (e as Error).message);
    }
  };
  tick();
  timer = setInterval(tick, 30_000);
  timer.unref();
}
export function stopSchedules() {
  if (timer) clearInterval(timer);
  timer = null;
}
