import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "goatboard-labels-"));
process.env.BOARD_DB = join(dir, "board.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const board = await import("./db.ts");
const tpl = await import("./templates.ts");
const sch = await import("./schedules.ts");

describe("labels", () => {
  test("are normalized: trimmed, lowercase, spaces as dashes, no duplicates, sorted", () => {
    assert.deepEqual(board.normalizeLabels([" Frontend ", "customer X", "frontend", "", "área:pagos"]), ["customer-x", "frontend", "área:pagos"]);
    assert.deepEqual(board.normalizeLabels("a, b,a"), ["a", "b"], "a comma-separated string works too");
    assert.deepEqual(board.normalizeLabels(undefined), []);
  });

  test("are checked", () => {
    assert.throws(() => board.normalizeLabels(["-dash"]), /invalid label/);
    assert.throws(() => board.normalizeLabels(["a;b"]), /invalid label/);
    assert.throws(() => board.normalizeLabels(["x".repeat(33)]), /invalid label/);
    assert.throws(() => board.normalizeLabels([1 as unknown as string]), /list of strings/);
    assert.throws(() => board.normalizeLabels({} as unknown as string[]), /list of strings/);
    assert.throws(() => board.normalizeLabels(Array.from({ length: 11 }, (_, i) => `l${i}`)), /at most 10/);
  });

  test("go on tasks, are replaced as a whole, and show in the task and the list", () => {
    const t = board.createTask({ title: "Fix the cart", labels: ["Frontend", "customer-x"] });
    assert.deepEqual(t.labels, ["customer-x", "frontend"]);
    assert.deepEqual(board.getTask(t.id).labels, ["customer-x", "frontend"]);
    const u = board.updateTask(t.id, { labels: ["debt"] });
    assert.deepEqual(u.labels, ["debt"]);
    assert.deepEqual(board.listTasks().find((x) => x.id === t.id)?.labels, ["debt"]);
    // a patch without labels keeps them
    assert.deepEqual(board.updateTask(t.id, { priority: 2 }).labels, ["debt"]);
  });

  test("changing only the labels is an update, with its event; the same labels are not", () => {
    const t = board.createTask({ title: "Relabel me" });
    const count = () =>
      (board.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'task.updated' AND task_id = ?").get(t.id) as { n: number }).n;
    board.updateTask(t.id, { labels: ["a"] });
    assert.equal(count(), 1);
    const ev = board.db.prepare("SELECT payload FROM events WHERE type = 'task.updated' AND task_id = ?").get(t.id) as { payload: string };
    const { before, after } = JSON.parse(ev.payload);
    assert.deepEqual([before.labels, after.labels], [[], ["a"]]);
    board.updateTask(t.id, { labels: ["A"] });
    assert.equal(count(), 1, "the same labels, normalized, change nothing");
  });

  test("filter the list: every label given must be on the task", () => {
    const a = board.createTask({ title: "Only frontend", labels: ["frontend"] });
    const b = board.createTask({ title: "Frontend for X", labels: ["frontend", "customer-x"] });
    const ids = (label: string) => board.listTasks({ label }).map((t) => t.id);
    assert.ok(ids("frontend").includes(a.id) && ids("frontend").includes(b.id));
    assert.deepEqual(ids("frontend,customer-x"), [b.id]);
    assert.deepEqual(ids("Customer X"), [b.id], "the filter is normalized too");
    assert.deepEqual(ids("nobody-uses-this"), []);
  });

  test("a subtask given none gets its parent's; given some, keeps its own", () => {
    const parent = board.createTask({ title: "Epic", type: "epic", labels: ["customer-x"] });
    assert.deepEqual(board.createTask({ title: "Child", parent_id: parent.id }).labels, ["customer-x"]);
    assert.deepEqual(board.createTask({ title: "Child 2", parent_id: parent.id, labels: ["backend"] }).labels, ["backend"]);
    assert.deepEqual(board.createTask({ title: "Child 3", parent_id: parent.id, labels: [] }).labels, []);
  });

  test("are counted across the board, most used first", () => {
    const all = board.allLabels();
    assert.ok(all.length > 0);
    for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].count >= all[i].count);
    assert.ok(all.some((l) => l.label === "frontend" && l.count >= 2));
  });

  test("go away with their task", () => {
    const t = board.createTask({ title: "Doomed", labels: ["doomed"] });
    board.deleteTask(t.id);
    assert.equal(
      board.allLabels().find((l) => l.label === "doomed"),
      undefined,
    );
  });
});

describe("labels from templates and schedules", () => {
  test("a template's labels go on its tasks, with any given added", () => {
    assert.deepEqual(tpl.getTemplate("Security review").labels, ["security"]);
    const t = tpl.createTemplate({ name: "UI bug", type: "bug", labels: ["Frontend"] });
    assert.deepEqual(t.labels, ["frontend"]);
    const task = tpl.createFromTemplate("ui bug", { title: "Button misaligned", labels: ["customer-x"] });
    assert.deepEqual(task.labels, ["customer-x", "frontend"]);
    assert.deepEqual(tpl.updateTemplate(t.id, { labels: [] }).labels, []);
    assert.throws(() => tpl.createTemplate({ name: "Bad", labels: ["no spaces;"] }), /invalid label/);
  });

  test("a schedule's labels go on the tasks it makes", () => {
    const s = sch.createSchedule({ title: "Nightly scan", cadence: { every: "day", at: "02:00" }, labels: ["security", "Nightly"] });
    assert.deepEqual(s.labels, ["nightly", "security"]);
    const r = sch.runSchedule(s.id, "schedule", true);
    assert.deepEqual(board.getTask(r.task_id as number).labels, ["nightly", "security"]);
    assert.deepEqual(sch.updateSchedule(s.id, { labels: ["security"] }).labels, ["security"]);
  });
});
