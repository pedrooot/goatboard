import * as board from "./db.ts";

/**
 * Task templates: a named starting point for a kind of task ("Bug fix", "Security review", "Dependency upgrade"),
 * with its description already laid out (what to say, what "done" means), its type, priority and, if it has one, its
 * agent and working directory. The New task dialog and the recurring tasks form fill themselves from one; the CLI
 * creates a task from one with `board add --template`.
 *
 * Only the person makes and uses templates, from the UI, the REST API or the CLI: no MCP tool reaches them. A task made
 * from a template is an ordinary task: it does not change when the template does.
 */

export interface Template {
  id: number;
  /** unique, case-insensitively */
  name: string;
  /** the title the task starts with; may be empty */
  title: string;
  description: string;
  type: board.TaskType;
  priority: number;
  assignee: string | null;
  workdir: string | null;
  /** labels the task gets */
  labels: string[];
  created_at: number;
  updated_at: number;
}

export type TemplateInput = Partial<Omit<Template, "id" | "created_at" | "updated_at">>;

/** More than this many is a mistake, not a library. */
export const MAX_TEMPLATES = 100;

/** The templates a new board starts with: examples of a good task, to keep, change or delete. */
export const DEFAULT_TEMPLATES: TemplateInput[] = [
  {
    name: "Bug fix",
    type: "bug",
    priority: 2,
    title: "Fix: ",
    description: `## What happens
Steps to reproduce, and what you see (error message, wrong output, log line).

## What should happen

## Done when
- [ ] A test reproduces the bug, and passes with the fix
- [ ] The fix is the smallest change that makes it pass
- [ ] The whole test suite passes`,
  },
  {
    name: "Feature",
    type: "feature",
    priority: 1,
    title: "",
    description: `## Why
Who needs this, and what they cannot do today.

## What
The behaviour, from the user's side. What is out of scope.

## Done when
- [ ] It works as described above
- [ ] Tests cover the new behaviour
- [ ] The docs and the changelog say what changed`,
  },
  {
    name: "Dependency upgrade",
    type: "task",
    priority: 1,
    labels: ["dependencies"],
    title: "Upgrade ",
    description: `## Upgrade
Package, current version, target version, and why (security advisory, needed feature, end of support).

## Done when
- [ ] The release notes between the two versions were read, and breaking changes handled
- [ ] The lockfile is updated, and nothing else is upgraded by accident
- [ ] The build and the whole test suite pass`,
  },
  {
    name: "Security review",
    type: "task",
    priority: 2,
    labels: ["security"],
    title: "Security review: ",
    description: `## Scope
The branch, pull request or folder to review, and what it does.

## Check
- Input validation and output encoding (injection, XSS, path traversal)
- Authentication and authorization on every new route or action
- Secrets: none in code, logs or error messages
- New dependencies: maintained, no known advisories
- Dangerous calls: shell, eval, deserialization, file and network access

## Done when
- [ ] Every finding is written in the thread with its file, line, severity and a fix
- [ ] Anything high or critical mentions @human`,
  },
];

const fresh = !board.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'templates'").get();
board.db.exec(`
  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'task',
    priority INTEGER NOT NULL DEFAULT 0,
    assignee TEXT,
    workdir TEXT,
    labels TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);
// boards that made the table before labels
if (!(board.db.prepare("PRAGMA table_info(templates)").all() as { name: string }[]).some((c) => c.name === "labels"))
  board.db.exec("ALTER TABLE templates ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'");

const row = (r: unknown): Template => {
  const t = r as Template & { labels: string };
  return { ...t, labels: JSON.parse(t.labels || "[]") as string[] };
};

/** The fields given, checked. */
function check(p: TemplateInput) {
  if (!p || typeof p !== "object") throw new board.BoardError("expected an object");
  const out: Record<string, unknown> = {};
  if (p.name !== undefined) {
    const name = String(p.name ?? "").trim();
    if (!name || name.length > 60) throw new board.BoardError("name is required, at most 60 characters");
    if (/^\d+$/.test(name)) throw new board.BoardError("name cannot be only digits: those are ids");
    out.name = name;
  }
  if (p.title !== undefined) {
    const title = String(p.title ?? "");
    if (title.length > 200) throw new board.BoardError("title is at most 200 characters");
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
  if (p.labels !== undefined) out.labels = JSON.stringify(board.normalizeLabels(p.labels));
  return out;
}

export const listTemplates = (): Template[] => board.db.prepare("SELECT * FROM templates ORDER BY name COLLATE NOCASE").all().map(row);

/** A template by id, or by name (case-insensitive). */
export function getTemplate(ref: number | string): Template {
  const r =
    typeof ref === "number" || /^\d+$/.test(ref)
      ? board.db.prepare("SELECT * FROM templates WHERE id = ?").get(Number(ref))
      : board.db.prepare("SELECT * FROM templates WHERE name = ? COLLATE NOCASE").get(ref.trim());
  if (!r) throw new board.BoardError(`template ${ref} not found`, 404);
  return row(r);
}

const taken = (name: string, except = 0) => !!board.db.prepare("SELECT 1 FROM templates WHERE name = ? COLLATE NOCASE AND id != ?").get(name, except);

function insert(v: Record<string, unknown>) {
  const now = Date.now();
  return (
    board.db
      .prepare(
        `INSERT INTO templates (name, title, description, type, priority, assignee, workdir, labels, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        v.name as string,
        (v.title as string) ?? "",
        (v.description as string) ?? "",
        (v.type as string) ?? "task",
        (v.priority as number) ?? 0,
        (v.assignee as string | null) ?? null,
        (v.workdir as string | null) ?? null,
        (v.labels as string) ?? "[]",
        now,
        now,
      ) as { id: number }
  ).id;
}

export function createTemplate(p: TemplateInput, actor = "human"): Template {
  const v = check(p);
  if (!v.name) throw new board.BoardError("name is required");
  if (taken(v.name as string)) throw new board.BoardError(`a template named "${v.name}" already exists`, 409);
  const count = (board.db.prepare("SELECT COUNT(*) AS n FROM templates").get() as { n: number }).n;
  if (count >= MAX_TEMPLATES) throw new board.BoardError(`at most ${MAX_TEMPLATES} templates`);
  const t = getTemplate(insert(v));
  board.emit("template.created", actor, null, t);
  return t;
}

export function updateTemplate(id: number, p: TemplateInput, actor = "human"): Template {
  getTemplate(id);
  const v = check(p);
  if (v.name && taken(v.name as string, id)) throw new board.BoardError(`a template named "${v.name}" already exists`, 409);
  const keys = Object.keys(v);
  if (keys.length)
    board.db
      .prepare(`UPDATE templates SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => v[k] as string | number | null), Date.now(), id);
  const t = getTemplate(id);
  board.emit("template.updated", actor, null, t);
  return t;
}

export function deleteTemplate(id: number, actor = "human") {
  const t = getTemplate(id);
  board.db.prepare("DELETE FROM templates WHERE id = ?").run(id);
  board.emit("template.deleted", actor, null, { id, name: t.name });
}

/** What a task made from a template may change: anything given wins over the template. */
export interface FromTemplate {
  title?: string;
  /** written above the template's description, which keeps its checklist */
  description?: string;
  type?: board.TaskType;
  priority?: number;
  assignee?: string | null;
  workdir?: string | null;
  status?: board.Status;
  parent_id?: number | null;
  depends_on?: number[];
  /** added to the template's */
  labels?: string[];
}

/** The new task's fields: the template's, with what was given on top. Pure, for tests and the CLI's route. */
export function taskFields(t: Template, o: FromTemplate = {}) {
  const title = (o.title ?? "").trim() ? (o.title as string).trim() : t.title.trim();
  if (!title) throw new board.BoardError(`template "${t.name}" has no title: give one`);
  const extra = (o.description ?? "").trim();
  return {
    title,
    description: [extra, t.description.trim()].filter(Boolean).join("\n\n"),
    type: o.type ?? t.type,
    priority: o.priority ?? t.priority,
    assignee: o.assignee !== undefined ? o.assignee : t.assignee,
    workdir: o.workdir !== undefined ? o.workdir : t.workdir,
    labels: board.normalizeLabels([...t.labels, ...board.normalizeLabels(o.labels)]),
    ...(o.status !== undefined && { status: o.status }),
    ...(o.parent_id !== undefined && { parent_id: o.parent_id }),
    ...(o.depends_on !== undefined && { depends_on: o.depends_on }),
  };
}

/** Creates a task from a template (by id or name). */
export function createFromTemplate(ref: number | string, o: FromTemplate, actor = "human") {
  if (!o || typeof o !== "object") throw new board.BoardError("expected an object");
  return board.createTask(taskFields(getTemplate(ref), o), actor);
}

// a new board (or one upgraded to templates) starts with the examples; deleting them all keeps them deleted
if (fresh) for (const t of DEFAULT_TEMPLATES) insert(check(t));
