import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "goatboard-templates-"));
process.env.BOARD_DB = join(dir, "board.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const board = await import("./db.ts");
const tpl = await import("./templates.ts");

const events = (type: string) => board.db.prepare("SELECT payload FROM events WHERE type = ?").all(type) as { payload: string }[];

describe("a new board", () => {
  test("starts with the example templates, sorted by name", () => {
    assert.deepEqual(
      tpl.listTemplates().map((t) => t.name),
      ["Bug fix", "Dependency upgrade", "Feature", "Security review"],
    );
    const bug = tpl.getTemplate("bug FIX");
    assert.equal(bug.type, "bug");
    assert.equal(bug.priority, 2);
    assert.match(bug.description, /## Done when/);
  });
});

describe("templates", () => {
  test("are made, found by id or name, changed and deleted, with events", () => {
    const t = tpl.createTemplate({ name: "Docs page", title: "Docs: ", description: "Write it.", type: "task", priority: 1, assignee: "dev" });
    assert.equal(tpl.getTemplate(t.id).name, "Docs page");
    assert.equal(tpl.getTemplate(String(t.id)).id, t.id);
    assert.equal(tpl.getTemplate("docs page").id, t.id);

    const u = tpl.updateTemplate(t.id, { name: "Docs", assignee: "", workdir: " ~/code/site " });
    assert.equal(u.name, "Docs");
    assert.equal(u.assignee, null, "an empty assignee means none");
    assert.equal(u.workdir, "~/code/site");
    assert.equal(u.description, "Write it.", "fields not given are kept");
    assert.ok(u.updated_at >= t.updated_at);

    tpl.deleteTemplate(t.id);
    assert.throws(() => tpl.getTemplate(t.id), /not found/);
    assert.equal(events("template.created").length, 1);
    assert.equal(events("template.updated").length, 1);
    assert.deepEqual(JSON.parse(events("template.deleted")[0].payload), { id: t.id, name: "Docs" });
  });

  test("are checked", () => {
    assert.throws(() => tpl.createTemplate({ title: "x" }), /name is required/);
    assert.throws(() => tpl.createTemplate({ name: "x".repeat(61) }), /at most 60/);
    assert.throws(() => tpl.createTemplate({ name: "42" }), /only digits/);
    assert.throws(() => tpl.createTemplate({ name: "BUG FIX" }), /already exists/);
    assert.throws(() => tpl.createTemplate({ name: "x", type: "chore" as never }), /type must be/);
    assert.throws(() => tpl.createTemplate({ name: "x", priority: 7 }), /priority must be 0 to 3/);
    assert.throws(() => tpl.createTemplate({ name: "x", description: "d".repeat(20_001) }), /20,000/);
    const other = tpl.createTemplate({ name: "Other" });
    assert.throws(() => tpl.updateTemplate(other.id, { name: "feature" }), /already exists/);
    assert.equal(tpl.updateTemplate(other.id, { name: "OTHER" }).name, "OTHER", "its own name, in other case, is fine");
    tpl.deleteTemplate(other.id);
  });

  test("are capped", () => {
    const made = [];
    for (let i = tpl.listTemplates().length; i < tpl.MAX_TEMPLATES; i++) made.push(tpl.createTemplate({ name: `t${i}` }).id);
    assert.throws(() => tpl.createTemplate({ name: "one more" }), /at most 100/);
    for (const id of made) tpl.deleteTemplate(id);
  });
});

describe("a task from a template", () => {
  const bug = () => tpl.getTemplate("Bug fix");

  test("takes the template's fields, and what is given wins", () => {
    const f = tpl.taskFields(bug(), { title: "Login returns 500", description: "Only with a wrong password.", assignee: "dev", status: "backlog" });
    assert.equal(f.title, "Login returns 500");
    assert.ok(f.description.startsWith("Only with a wrong password.\n\n## What happens"), "the details go above the checklist");
    assert.equal(f.type, "bug");
    assert.equal(f.priority, 2);
    assert.equal(f.assignee, "dev");
    assert.equal(f.status, "backlog");
  });

  test("keeps the template's title when none is given, and needs one", () => {
    assert.equal(tpl.taskFields(bug()).title, "Fix:");
    const empty = tpl.createTemplate({ name: "Untitled" });
    assert.throws(() => tpl.taskFields(empty, { title: "  " }), /has no title/);
    tpl.deleteTemplate(empty.id);
  });

  test("is created on the board, and does not follow later changes to the template", () => {
    const t = tpl.createTemplate({ name: "Scan", title: "Scan the repo", description: "Run semgrep.", workdir: "~/code/app" });
    const task = tpl.createFromTemplate("scan", { priority: 3 }, "human");
    assert.equal(task.title, "Scan the repo");
    assert.equal(task.description, "Run semgrep.");
    assert.equal(task.priority, 3);
    assert.equal(task.workdir, "~/code/app");
    tpl.updateTemplate(t.id, { description: "Run something else." });
    assert.equal(board.getTask(task.id).description, "Run semgrep.");
    assert.throws(() => tpl.createFromTemplate("missing", {}), /not found/);
  });
});

test("deleting every template keeps them deleted after a restart", () => {
  for (const t of tpl.listTemplates()) tpl.deleteTemplate(t.id);
  // a restart: a new process opens the same database and loads templates.ts again
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const t = await import(${JSON.stringify(join(import.meta.dirname, "templates.ts"))}); console.log(t.listTemplates().length)`,
    ],
    { env: { ...process.env, BOARD_DB: process.env.BOARD_DB }, encoding: "utf8" },
  );
  assert.equal(out.trim(), "0");
});

test("agents cannot reach them: no MCP tool reads or uses templates", () => {
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "mcp.ts"), "utf8"), /template/i);
});
