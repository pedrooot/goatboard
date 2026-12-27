import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// a time zone with daylight saving, so the tests cover it; set before any date is made
process.env.TZ = "Europe/Madrid";
const dir = mkdtempSync(join(tmpdir(), "goatboard-schedules-"));
process.env.BOARD_DB = join(dir, "board.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const board = await import("./db.ts");
const sch = await import("./schedules.ts");

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const at = (ms: number) => {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
};

beforeEach(() => {
  for (const s of sch.listSchedules()) sch.deleteSchedule(s.id);
});

describe("when a schedule comes round", () => {
  test("every few hours, every day and every week, in local time", () => {
    const from = local(2026, 12, 28, 10, 30); // a Monday
    assert.deepEqual(at(sch.nextAt({ every: "hours", hours: 6 }, from)), [2026, 12, 28, 16, 30]);
    assert.deepEqual(at(sch.nextAt({ every: "day", at: "09:00" }, from)), [2026, 12, 29, 9, 0], "today's 09:00 has passed");
    assert.deepEqual(at(sch.nextAt({ every: "day", at: "18:15" }, from)), [2026, 12, 28, 18, 15]);
    assert.deepEqual(at(sch.nextAt({ every: "week", day: 1, at: "11:00" }, from)), [2026, 12, 28, 11, 0], "later the same Monday");
    assert.deepEqual(at(sch.nextAt({ every: "week", day: 1, at: "09:00" }, from)), [2027, 1, 4, 9, 0], "next Monday");
    assert.deepEqual(at(sch.nextAt({ every: "week", day: 5, at: "09:00" }, from)), [2027, 1, 1, 9, 0], "Friday");
    assert.deepEqual(at(sch.nextAt({ every: "day", at: "10:30" }, from)), [2026, 12, 29, 10, 30], "exactly now is not after now");
  });

  test("the same wall-clock time across a daylight saving change", () => {
    // Spain moves to summer time on 29 March 2026: 02:00 becomes 03:00
    assert.deepEqual(at(sch.nextAt({ every: "day", at: "09:00" }, local(2026, 3, 28, 10))), [2026, 3, 29, 9, 0]);
    assert.deepEqual(at(sch.nextAt({ every: "week", day: 0, at: "09:00" }, local(2026, 3, 22, 10))), [2026, 3, 29, 9, 0]);
    assert.deepEqual(at(sch.nextAt({ every: "day", at: "09:00" }, local(2026, 10, 24, 10))), [2026, 10, 25, 9, 0]);
  });
});

describe("schedules", () => {
  test("are checked", () => {
    const ok = { title: "Check deps", cadence: { every: "day" as const, at: "09:00" } };
    assert.throws(() => sch.createSchedule({ ...ok, title: " " }), /title is required/);
    assert.throws(() => sch.createSchedule({ title: "x" }), /cadence is required/);
    assert.throws(() => sch.createSchedule({ ...ok, cadence: { every: "day", at: "9am" } }), /like 09:00/);
    assert.throws(() => sch.createSchedule({ ...ok, cadence: { every: "day", at: "24:00" } }), /like 09:00/);
    assert.throws(() => sch.createSchedule({ ...ok, cadence: { every: "hours", hours: 0 } }), /1 to 168/);
    assert.throws(() => sch.createSchedule({ ...ok, cadence: { every: "week", day: 7, at: "09:00" } }), /0 \(Sunday\) to 6/);
    assert.throws(() => sch.createSchedule({ ...ok, cadence: { every: "month" } as never }), /"hours", "day" or "week"/);
    assert.throws(() => sch.createSchedule({ ...ok, type: "chore" as never }), /type must be one of/);
    assert.throws(() => sch.createSchedule({ ...ok, status: "in_progress" as never }), /todo or backlog/);
    assert.throws(() => sch.createSchedule({ ...ok, priority: 9 }), /0 to 3/);
    assert.throws(() => sch.createSchedule({ ...ok, enabled: "yes" as never }), /true or false/);
    const s = sch.createSchedule({ ...ok, assignee: " ", workdir: "~/code/shop" });
    assert.equal(s.assignee, null);
    assert.equal(s.workdir, "~/code/shop");
    assert.equal(s.status, "todo");
    assert.equal(s.enabled, true);
    assert.equal(s.skip_if_open, true);
    assert.ok(s.next_at > Date.now());
    assert.throws(() => sch.getSchedule(9999), /not found/);
  });

  test("a due run creates the task from the template, and sets the next one", () => {
    const s = sch.createSchedule({
      title: "Dependency check {date}",
      description: "Run npm audit and fix what it finds.",
      type: "bug",
      priority: 2,
      assignee: "dev",
      workdir: "/tmp/shop",
      status: "backlog",
      cadence: { every: "week", day: 1, at: "09:00" },
    });
    board.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 1000, s.id);
    const [r] = sch.runDue();
    const t = board.getTask(r.task_id!);
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    assert.equal(t.title, `Dependency check ${today}`);
    assert.equal(t.description, `Run npm audit and fix what it finds.\n\n(Created by schedule #${s.id}, every Monday at 09:00.)`);
    assert.deepEqual([t.type, t.priority, t.assignee, t.workdir, t.status, t.created_by], ["bug", 2, "dev", "/tmp/shop", "backlog", "schedule"]);
    assert.equal(r.schedule.last_task_id, t.id);
    assert.equal(r.schedule.runs, 1);
    assert.ok(r.schedule.next_at > Date.now());
    assert.equal(new Date(r.schedule.next_at).getDay(), 1);
    assert.deepEqual(sch.runDue(), [], "nothing else is due");
  });

  test("runs missed while the board was off happen once", () => {
    const s = sch.createSchedule({ title: "Hourly", cadence: { every: "hours", hours: 1 } });
    board.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 10 * 3_600_000, s.id);
    assert.equal(sch.runDue().length, 1);
    assert.equal(sch.runDue().length, 0);
    assert.ok(Math.abs(sch.getSchedule(s.id).next_at - (Date.now() + 3_600_000)) < 5_000);
  });

  test("a run is skipped while the last task is open, unless it says always or the person runs it", () => {
    const s = sch.createSchedule({ title: "Weekly scan", cadence: { every: "day", at: "06:00" } });
    const due = () => board.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 1000, s.id);
    due();
    const first = sch.runDue()[0].task_id!;
    due();
    const [skipped] = sch.runDue();
    assert.equal(skipped.task_id, undefined);
    assert.equal(skipped.skipped, `task #${first} from the last run is not done yet`);
    assert.equal(sch.getSchedule(s.id).last_error, skipped.skipped);
    assert.ok(sch.getSchedule(s.id).next_at > Date.now(), "a skipped run still moves on");

    const forced = sch.runSchedule(s.id, "human", true);
    assert.ok(forced.task_id && forced.task_id !== first, "the person's Run now creates it anyway");

    board.updateTask(forced.task_id!, { status: "done" }, "human");
    due();
    assert.ok(sch.runDue()[0].task_id, "the last one is done: a new one");

    sch.updateSchedule(s.id, { skip_if_open: false });
    due();
    sch.runDue();
    due();
    assert.ok(sch.runDue()[0].task_id, "always: even with the last one open");
  });

  test("a paused schedule does not run; resuming or a new cadence counts from now", () => {
    const s = sch.createSchedule({ title: "Nightly", cadence: { every: "day", at: "02:00" }, enabled: false });
    board.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 86_400_000, s.id);
    assert.deepEqual(sch.runDue(), []);
    const resumed = sch.updateSchedule(s.id, { enabled: true });
    assert.ok(resumed.next_at > Date.now(), "no run for the time it was paused");
    const changed = sch.updateSchedule(s.id, { cadence: { every: "hours", hours: 2 } });
    assert.ok(Math.abs(changed.next_at - (Date.now() + 7_200_000)) < 5_000);
    assert.equal(sch.updateSchedule(s.id, { title: "Renamed" }).next_at, changed.next_at, "other changes keep the next run");
  });

  test("each change is an event; deleting it keeps the tasks it made", () => {
    const s = sch.createSchedule({ title: "Once", cadence: { every: "hours", hours: 24 } });
    const r = sch.runSchedule(s.id, "human", true);
    sch.deleteSchedule(s.id);
    assert.ok(board.getTask(r.task_id!));
    assert.throws(() => sch.getSchedule(s.id), /not found/);
    const types = (board.db.prepare("SELECT type FROM events WHERE type LIKE 'schedule.%'").all() as { type: string }[]).map((e) => e.type);
    for (const t of ["schedule.created", "schedule.ran", "schedule.deleted", "schedule.skipped", "schedule.updated"]) assert.ok(types.includes(t), t);
  });
});

test("agents cannot reach them: no MCP tool makes or runs schedules", () => {
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "mcp.ts"), "utf8"), /schedule/i);
});
