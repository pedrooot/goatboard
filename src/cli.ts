#!/usr/bin/env node
import { closeSync, constants, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TOKEN_FILE } from "./auth.ts";

/**
 * Task titles, descriptions and comments may come from agents: printed as they are, an escape sequence in one could
 * rewrite the terminal's screen or clipboard. Every line the CLI prints shows control characters as \x.. instead
 * (line breaks and tabs stay). The audit log is JSON, which escapes them already.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this shows
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const terminalSafe = (s: string) => s.replace(CONTROL, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
const print = console.log;
console.log = (...args: unknown[]) => print(...args.map((a) => (typeof a === "string" ? terminalSafe(a) : a)));

const BASE = process.env.BOARD_URL ?? "http://localhost:7777";
/**
 * The token goes only to this machine, or over https: in plain http to another machine anyone on the way would read
 * it. BOARD_INSECURE=1 sends it anyway (a network you trust, such as a VPN).
 */
function checkBase() {
  let u: URL;
  try {
    u = new URL(BASE);
  } catch {
    die(`BOARD_URL is not a URL: ${BASE}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname) || u.hostname.endsWith(".localhost");
  if (u.protocol !== "https:" && !local && process.env.BOARD_INSECURE !== "1")
    die(`${BASE} is plain http to another machine: the token would travel in the clear. Use https, or set BOARD_INSECURE=1`);
}
/** A request to the board with the token; a redirect is refused, so the token never follows one somewhere else. */
function send(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  checkBase();
  return fetch(BASE + path, { ...init, redirect: "error", headers: { ...init.headers, authorization: `Bearer ${TOKEN}` } });
}
const download = (path: string) => send(path).catch(() => die(`cannot reach ${BASE} — is the server running?`));
/** The most the CLI writes from one download. */
const MAX_DOWNLOAD = 256 * 1024 * 1024;

/**
 * Writes a downloaded file: never over one that is there (or through a link), readable by its owner only; with
 * --force over an old one, through a new file renamed in its place.
 */
function writeOut(path: string, body: Buffer) {
  if (body.length > MAX_DOWNLOAD) die(`the board sent more than ${MAX_DOWNLOAD} bytes: not written`);
  const target = o.force ? `${path}.tmp-${process.pid}` : path;
  let fd: number;
  try {
    fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") die(`${path} exists: pick another name, or add --force to replace it`);
    die(`cannot write ${path}: ${(e as Error).message}`);
  }
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  if (target !== path) {
    try {
      renameSync(target, path);
    } catch (e) {
      unlinkSync(target);
      die(`cannot write ${path}: ${(e as Error).message}`);
    }
  }
  console.log(`wrote ${path}`);
}
/** Text for the terminal, made safe there like every printed line; for a pipe or a file, as it came. */
const writeText = (body: Buffer) => process.stdout.write(process.stdout.isTTY ? terminalSafe(body.toString("utf8")) : body);
const AS = process.env.BOARD_AS ?? "human";
/** The board token the server wrote when it first started; BOARD_TOKEN overrides it. */
const TOKEN = process.env.BOARD_TOKEN ?? (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "");

async function api(method: string, path: string, body?: unknown, as = AS) {
  let res: Response;
  try {
    res = await send(path, {
      method,
      headers: { "content-type": "application/json", "x-actor": as },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    die(`cannot reach ${BASE} — is the server running? (npm run dev)`);
  }
  if (res.status === 204) return null;
  if (res.status === 401) die(`not signed in: start the server once so it writes ${TOKEN_FILE}, or set BOARD_TOKEN`);
  const data = await res.json();
  if (!res.ok) die(data.error ?? res.statusText);
  return data;
}

function die(msg: string): never {
  // a server's error message can carry an agent's text
  console.error(`error: ${terminalSafe(msg)}`);
  process.exit(1);
}

const pad = (s: unknown, n: number) =>
  String(s ?? "")
    .padEnd(n)
    .slice(0, n);
function table(tasks: any[]) {
  if (!tasks.length) return console.log("(no tasks)");
  console.log(`${pad("ID", 5)}${pad("TYPE", 9)}${pad("STATUS", 13)}${pad("P", 3)}${pad("ASSIGNEE", 12)}${pad("CLAIMED", 12)}TITLE`);
  for (const t of tasks)
    console.log(
      `${pad(t.id, 5)}${pad(t.type, 9)}${pad(t.status, 13)}${pad(t.priority, 3)}${pad(t.assignee ?? "-", 12)}${pad(t.claimed_by ?? "-", 12)}${t.title}${t.labels?.length ? `  [${t.labels.join(", ")}]` : ""}`,
    );
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** mon, monday, 1…: a day of the week as 0 (Sunday) to 6. */
function dayOf(s?: string): number {
  const v = (s ?? "").toLowerCase();
  const i = DAYS.findIndex((d) => v.startsWith(d));
  if (i >= 0) return i;
  if (/^[0-6]$/.test(v)) return Number(v);
  return die("--day is a day of the week: mon, tue, wed, thu, fri, sat or sun");
}
function cadenceText(c: { every: string; hours?: number; day?: number; at?: string }) {
  if (c.every === "hours") return c.hours === 1 ? "every hour" : `every ${c.hours} hours`;
  if (c.every === "day") return `every day at ${c.at}`;
  return `every ${DAYS[c.day ?? 0]} at ${c.at}`;
}
const when = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const HELP = `board — agent task board CLI

  board add <title> [-d desc] [-a assignee] [-p priority] [-t type] [--parent id] [--dep id]... [--status s]
            [--workdir dir] [--template name] [-l label]...
                                          with --template, the template fills what is not given; -d goes above
                                          its description
  board ls [--status todo,in_progress] [-t bug,epic] [-a assignee] [-l label]...
                                          -l more than once: tasks with every label
  board show <id>
  board mv <id> <status> [-m note]        statuses: backlog todo in_progress review blocked done
  board edit <id> [--title t] [-d desc] [-a assignee] [-p priority] [-t type]   types: task feature bug epic
            [--labels a,b] [-l label]...  --labels replaces them ("" clears), -l adds one
  board labels                            every label in use, with how many tasks carry it
  board labels pin|unpin <label>...       pin a label as a view in the board's sidebar, or unpin it
  board comment <id> <text>
  board claim [id] [--role r]             (as BOARD_AS / --as)
  board rm <id>
  board agents
  board inbox <agent>
  board url                               the link that signs a browser in to the board

  security findings (see docs: Security findings):
  board import <report> [--workdir dir] [--format f] [--todo] [--min-severity s] [--limit n] [-l label]...
                                          a scanner's report as tasks. formats: sarif trufflehog ocsf nuclei devin github
                                          (detected when left out); --workdir defaults to the current folder
  board findings [--state open,fixed,dismissed] [--severity critical,high]
  board findings --csv [-o findings.csv] [--delimiter comma|semicolon|tab] [--min-severity s] [--workdir dir] [-l label]...
  board dismiss <id> -m <reason>          a false positive or an accepted risk; later scans leave it alone
  board restore <id>                      undo a dismissal
  board metrics                           open findings by severity, time to fix, overdue ones
  board report [-o file] [--format md|html|pdf|json] [--since date] [--until date] [--workdir dir]
               [--min-severity s] [-l label]... [--lang en|es]
                                          the security report: open findings by severity and SLA, fixed and
                                          verified ones, mean time to fix, dismissals with their reason. The
                                          format comes from -o's extension (default md); the period from
                                          --since/--until, YYYY-MM-DD (default the last 30 days)
  board reports                           saved reports (recurring ones and those saved from the board)
  board reports get <id> [-o file] | rm <id>
                                          -o never replaces a file (add --force) and writes it readable by you only
  board sla [critical=7 high=30 … | reset] how long a finding may stay open, by severity (none: no SLA)
  board sla -l <label> [critical=3 … | reset]  a label's own SLAs (a client's): the strictest label wins
  board audit [--since date] [--until date] [--no-tools] > audit.jsonl
                                          the audit log as JSON lines: every board event and agent tool call
  board devin sync [owner/repo]           import Devin Security's findings for the repositories set in Settings
  board devin fix <id>                    ask Devin to fix the finding it reported in task <id> (uses Devin credits)
  board devin send <id> [-m note]         hand task <id> to a new Devin session (uses Devin credits)
  board github sync [owner/repo]          import GitHub's security alerts (Dependabot, code scanning, secret
                                          scanning) for the repositories set in Settings, with your gh login

  recurring tasks (see docs: Recurring tasks), times in the board machine's local time:
  board schedules                         list them, with their next run
  board schedule add <title> --every day --at 09:00 | --every week --day mon --at 09:00 | --every hours --hours 6
                     [-d desc] [-a assignee] [-p 0-3] [-t type] [--workdir dir] [--backlog] [--always]
                                          {date} in the title becomes the run's date; --backlog puts the tasks in
                                          Backlog instead of To do; --always runs even while the last task is open
  board schedule add [title] --report --every week --day mon --at 08:00 [--format pdf|html|md] [--period days]
                     [--min-severity s] [--workdir dir] [-l label]... [--lang en|es]
                                          a recurring security report instead of a task: saved on the board, and
                                          you are notified; --period defaults to the time between runs
  board schedule run|pause|resume|rm <id> run now (even if the last task is open), pause, resume or delete it
                                          schedule add --template <name> starts from a task template

  task templates (see docs: Task templates):
  board templates                         list them
  board template show <name|id>           its fields and description
  board template add <name> [--title t] [-d desc] [-t type] [-p 0-3] [-a assignee] [--workdir dir] [-l label]...
  board template rm <name|id>

global: --as <name> (default $BOARD_AS or "human"), $BOARD_URL (default ${BASE})`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    desc: { type: "string", short: "d" },
    assignee: { type: "string", short: "a" },
    priority: { type: "string", short: "p" },
    parent: { type: "string" },
    dep: { type: "string", multiple: true },
    status: { type: "string" },
    type: { type: "string", short: "t" },
    title: { type: "string" },
    message: { type: "string", short: "m" },
    role: { type: "string" },
    as: { type: "string" },
    workdir: { type: "string" },
    format: { type: "string" },
    todo: { type: "boolean" },
    "min-severity": { type: "string" },
    output: { type: "string", short: "o" },
    force: { type: "boolean" },
    lang: { type: "string" },
    limit: { type: "string" },
    state: { type: "string" },
    severity: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    "no-tools": { type: "boolean" },
    every: { type: "string" },
    at: { type: "string" },
    day: { type: "string" },
    hours: { type: "string" },
    backlog: { type: "boolean" },
    always: { type: "boolean" },
    report: { type: "boolean" },
    period: { type: "string" },
    csv: { type: "boolean" },
    delimiter: { type: "string" },
    template: { type: "string" },
    label: { type: "string", short: "l", multiple: true },
    labels: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const as = o.as ?? AS;
const [cmd, ...args] = positionals;
const num = (s?: string) => (s == null ? undefined : Number(s));

switch (cmd) {
  case "add": {
    if (!args.length && !o.template) die("title required");
    const fields = {
      title: args.join(" ") || undefined,
      description: o.desc,
      assignee: o.assignee,
      priority: num(o.priority),
      parent_id: num(o.parent),
      depends_on: o.dep?.map(Number),
      status: o.status,
      type: o.type,
      workdir: o.workdir,
      labels: o.label,
    };
    // with a template, its fields fill what was not given, and -d goes above its description
    const t = o.template
      ? await api("POST", `/api/templates/${encodeURIComponent(o.template)}/tasks`, fields, as)
      : await api("POST", "/api/tasks", fields, as);
    console.log(`created #${t.id} [${t.status}]${t.type !== "task" ? ` (${t.type})` : ""} ${t.title}`);
    break;
  }
  case "ls":
  case undefined: {
    if (o.help) break;
    const q = new URLSearchParams();
    if (o.status) q.set("status", o.status);
    if (o.type) q.set("type", o.type);
    if (o.assignee) q.set("assignee", o.assignee);
    if (o.label) q.set("label", o.label.join(","));
    table(await api("GET", `/api/tasks?${q}`));
    break;
  }
  case "show": {
    const t = await api("GET", `/api/tasks/${args[0]}`);
    console.log(`#${t.id} ${t.title}`);
    console.log(`type: ${t.type}   status: ${t.status}   priority: ${t.priority}   assignee: ${t.assignee ?? "-"}   claimed: ${t.claimed_by ?? "-"}`);
    if (t.labels.length) console.log(`labels: ${t.labels.join(", ")}`);
    if (t.parent_id) console.log(`parent: #${t.parent_id}`);
    if (t.depends_on.length) console.log(`depends on: ${t.depends_on.map((d: number) => `#${d}`).join(", ")}`);
    if (t.subtasks.length) console.log(`subtasks: ${t.subtasks.map((s: any) => `#${s.id}(${s.status})`).join(", ")}`);
    if (t.description) console.log(`\n${t.description}`);
    if (t.messages.length) {
      console.log("\n--- thread ---");
      for (const m of t.messages) {
        const when = new Date(m.created_at).toLocaleTimeString();
        console.log(`[${when}] ${m.author}${m.kind !== "comment" ? ` (${m.kind})` : ""}: ${m.body}`);
      }
    }
    break;
  }
  case "mv": {
    const t = await api("PATCH", `/api/tasks/${args[0]}`, { status: args[1], note: o.message }, as);
    console.log(`#${t.id} → ${t.status}`);
    break;
  }
  case "edit": {
    const patch: Record<string, unknown> = {};
    if (o.title) patch.title = o.title;
    if (o.desc) patch.description = o.desc;
    if (o.assignee) patch.assignee = o.assignee === "-" ? null : o.assignee;
    if (o.priority) patch.priority = Number(o.priority);
    if (o.type) patch.type = o.type;
    // --labels replaces the whole list ("" clears it); -l adds to it
    if (o.labels !== undefined || o.label) {
      const current: string[] = o.labels !== undefined ? o.labels.split(",") : (await api("GET", `/api/tasks/${args[0]}`)).labels;
      patch.labels = [...current, ...(o.label ?? [])];
    }
    const t = await api("PATCH", `/api/tasks/${args[0]}`, patch, as);
    console.log(`updated #${t.id}`);
    break;
  }
  case "comment": {
    await api("POST", `/api/tasks/${args[0]}/messages`, { body: args.slice(1).join(" ") }, as);
    console.log("ok");
    break;
  }
  case "claim": {
    const { task } = await api("POST", "/api/claim", { taskId: num(args[0]), role: o.role }, as);
    console.log(task ? `${as} claimed #${task.id} ${task.title}` : "nothing to claim");
    break;
  }
  case "rm": {
    await api("DELETE", `/api/tasks/${args[0]}`, undefined, as);
    console.log(`deleted #${args[0]}`);
    break;
  }
  case "agents": {
    const agents = await api("GET", "/api/agents");
    for (const a of agents)
      console.log(
        `${pad(a.name, 14)}${pad(a.status, 10)}${pad(a.current_task ? `#${a.current_task}` : "-", 6)}${new Date(a.last_seen).toLocaleTimeString()}`,
      );
    if (!agents.length) console.log("(no agents yet)");
    break;
  }
  case "inbox": {
    for (const m of await api("GET", `/api/inbox/${args[0] ?? as}`)) console.log(`#${m.task_id} ${m.author}: ${m.body}`);
    break;
  }
  case "import": {
    if (!args[0]) die("which report? board import <file> (use - for standard input)");
    const report = args[0] === "-" ? readFileSync(0, "utf8") : existsSync(args[0]) ? readFileSync(args[0], "utf8") : die(`no such file: ${args[0]}`);
    const r = await api(
      "POST",
      "/api/findings/import",
      {
        report,
        format: o.format,
        workdir: o.workdir === "-" ? null : resolve(o.workdir ?? "."),
        status: o.todo ? "todo" : "backlog",
        min_severity: o["min-severity"],
        limit: num(o.limit),
        labels: o.label,
      },
      as,
    );
    console.log(`${r.format}: ${r.total} finding${r.total === 1 ? "" : "s"} in the report`);
    if (r.created.length)
      console.log(
        `  new tasks: ${r.created.map((n: number) => `#${n}`).join(" ")}${o.todo ? "" : " (in backlog: move them to todo for the agents)"}`,
      );
    if (r.reopened.length) console.log(`  reopened (done, but still reported): ${r.reopened.map((n: number) => `#${n}`).join(" ")}`);
    if (r.updated) console.log(`  already on the board: ${r.updated}`);
    if (r.dismissed) console.log(`  dismissed earlier, left alone: ${r.dismissed}`);
    if (r.below_threshold) console.log(`  below --min-severity: ${r.below_threshold}`);
    if (r.over_limit) console.log(`  over --limit, not imported yet: ${r.over_limit}`);
    if (r.muted) console.log(`  muted in the scanner (no task): ${r.muted}`);
    break;
  }
  case "findings": {
    const q = new URLSearchParams();
    if (o.state) q.set("state", o.state);
    if (o.severity) q.set("severity", o.severity);
    if (o.csv || o.output?.endsWith(".csv")) {
      if (o.severity) die("--csv takes --min-severity, not --severity");
      if (o.delimiter) q.set("delimiter", o.delimiter);
      if (o["min-severity"]) q.set("min_severity", o["min-severity"]);
      if (o.workdir) q.set("workdir", resolve(o.workdir));
      if (o.label?.length) q.set("label", o.label.join(","));
      const res = await download(`/api/findings/csv?${q}`);
      if (!res.ok) die((await res.json().catch(() => ({}))).error ?? res.statusText);
      const body = Buffer.from(await res.arrayBuffer());
      if (!o.output) {
        writeText(body);
        break;
      }
      writeOut(o.output, body);
      break;
    }
    const rows = await api("GET", `/api/findings?${q}`);
    if (!rows.length) console.log("(no findings)");
    for (const f of rows)
      console.log(
        `${pad(`#${f.task_id}`, 6)}${pad(f.severity, 9)}${pad(f.state, 10)}${pad(f.kind, 11)}${pad(f.tool.length > 15 ? `${f.tool.slice(0, 14)}…` : f.tool, 16)}${f.title}`,
      );
    break;
  }
  case "dismiss": {
    if (!o.message) die("say why: board dismiss <id> -m <reason>");
    await api("POST", `/api/tasks/${args[0]}/dismiss`, { reason: o.message }, as);
    console.log(`#${args[0]} dismissed`);
    break;
  }
  case "restore": {
    await api("DELETE", `/api/tasks/${args[0]}/dismiss`, undefined, as);
    console.log(`#${args[0]} restored to backlog`);
    break;
  }
  case "metrics": {
    const m = await api("GET", "/api/findings/metrics");
    const sev = ["critical", "high", "medium", "low", "info"];
    console.log(`open: ${m.open_total} (${sev.map((s) => `${s} ${m.open[s]}`).join(", ")})`);
    console.log(`fixed: ${m.fixed} · verified by a rescan: ${m.verified} · dismissed: ${m.dismissed}`);
    console.log(`mean days to fix: ${m.mean_days_to_fix ?? "-"} (${sev.map((s) => `${s} ${m.mean_days_to_fix_by_severity[s] ?? "-"}`).join(", ")})`);
    console.log(`last 30 days: ${m.last_30_days.found} found, ${m.last_30_days.fixed} fixed`);
    if (m.oldest_open)
      console.log(`oldest open: #${m.oldest_open.task_id} (${m.oldest_open.severity}, ${m.oldest_open.days_open} days) ${m.oldest_open.title}`);
    console.log(`overdue: ${m.overdue.length}`);
    for (const f of m.overdue) console.log(`  #${f.task_id} ${f.severity}, ${f.days_open} days: ${f.title}`);
    break;
  }
  case "audit": {
    const q = new URLSearchParams();
    if (o.since) q.set("since", o.since);
    if (o.until) q.set("until", o.until);
    if (o["no-tools"]) q.set("tools", "false");
    const res = await download(`/api/audit?${q}`);
    if (!res.ok) die((await res.json().catch(() => ({}))).error ?? res.statusText);
    process.stdout.write(await res.text());
    break;
  }
  case "report": {
    const format = o.format ?? (o.output?.match(/\.(md|html|pdf|json)$/i)?.[1].toLowerCase() || "md");
    const q = new URLSearchParams({ format });
    for (const [k, v] of [
      ["since", o.since],
      ["until", o.until],
      ["workdir", o.workdir && resolve(o.workdir)],
      ["min_severity", o["min-severity"]],
      ["label", o.label?.join(",")],
      ["lang", o.lang],
    ] as const)
      if (v) q.set(k, v);
    const res = await download(`/api/findings/report?${q}`);
    if (res.status === 401) die(`not signed in: start the server once so it writes ${TOKEN_FILE}, or set BOARD_TOKEN`);
    if (!res.ok) die((await res.json().catch(() => ({}))).error ?? res.statusText);
    const body = Buffer.from(await res.arrayBuffer());
    if (o.output) writeOut(o.output, body);
    else if (format === "pdf" && process.stdout.isTTY) die("a PDF is not for the terminal: give -o report.pdf, or redirect the output");
    else writeText(body);
    break;
  }
  case "devin": {
    const [sub, arg] = args;
    if (sub === "sync") {
      for (const r of await api("POST", "/api/devin/sync", arg ? { repo_name: arg } : {}))
        console.log(
          r.error
            ? `${r.repo_name}: ${r.error}`
            : `${r.repo_name}: ${r.result.total} findings, ${r.result.created.length} new tasks, ${r.result.verified.length} fixes verified`,
        );
    } else if (sub === "fix") {
      const r = await api("POST", `/api/tasks/${arg}/devin/remediate`, {});
      console.log(`Devin is fixing #${arg} (session ${r.session_id})`);
    } else if (sub === "send") {
      const r = await api("POST", `/api/tasks/${arg}/devin/handoff`, o.message ? { note: o.message } : {});
      console.log(`#${arg} handed to Devin: ${r.url ?? r.session_id}`);
    } else die("board devin sync [owner/repo] | fix <id> | send <id> [-m note]");
    break;
  }
  case "schedules": {
    const list = await api("GET", "/api/schedules");
    if (!list.length) {
      console.log("(no schedules)");
      break;
    }
    for (const s of list)
      console.log(
        `#${pad(s.id, 4)}${pad(cadenceText(s.cadence), 26)}${pad(s.enabled ? `next ${when(s.next_at)}` : "paused", 23)}${s.kind === "report" ? `[report ${s.report.format}, ${s.report.period_days} days] ` : ""}${s.title}${s.last_task_id ? `  (last #${s.last_task_id})` : ""}${s.last_report_id ? `  (last report ${s.last_report_id})` : ""}${s.last_error ? `  — ${s.last_error}` : ""}`,
      );
    break;
  }
  case "labels": {
    const [sub, ...rest] = args;
    const views: string[] = await api("GET", "/api/label-views");
    if (sub === "pin" || sub === "unpin") {
      if (!rest.length) die(`board labels ${sub} <label>...`);
      const given = rest.map((l) => l.trim().toLowerCase().replace(/\s+/g, "-"));
      const next = sub === "pin" ? [...views, ...given.filter((l) => !views.includes(l))] : views.filter((l) => !given.includes(l));
      const saved: string[] = await api("PUT", "/api/label-views", { labels: next }, as);
      console.log(saved.length ? `pinned: ${saved.join(", ")}` : "(no pinned labels)");
      break;
    }
    if (sub) die("board labels [pin|unpin <label>...]");
    const list = await api("GET", "/api/labels");
    if (!list.length) console.log("(no labels)");
    for (const l of list) console.log(`${pad(l.count, 6)}${l.label}${views.includes(l.label) ? "  (pinned)" : ""}`);
    break;
  }
  case "sla": {
    const sev = ["critical", "high", "medium", "low", "info"];
    let r: {
      sla_days: Record<string, number | null>;
      defaults: Record<string, number | null>;
      by_label: Record<string, Record<string, number | null>>;
    };
    if ((o.label?.length ?? 0) > 1) die("one label at a time: board sla -l customer-x critical=3");
    const label = o.label?.[0];
    const path = label ? `/api/findings/sla/labels/${encodeURIComponent(label)}` : "/api/findings/sla";
    if (args[0] === "reset") r = await api("DELETE", path, undefined, as);
    else if (args.length) {
      const patch: Record<string, string | null> = {};
      for (const a of args) {
        const [k, v] = a.split("=");
        if (!k || v === undefined) die("board sla [-l label] critical=7 high=30 … (a number of days, or none)");
        patch[k.toLowerCase()] = v === "none" ? null : v;
      }
      // a label's SLAs are set whole: the severities left out follow the board's
      r = await api(label ? "PUT" : "PATCH", path, patch, as);
    } else r = await api("GET", "/api/findings/sla");
    const days = (d: number | null) => (d == null ? "none" : `${d} days`);
    for (const s of sev)
      console.log(`${pad(s, 10)}${pad(days(r.sla_days[s]), 12)}${r.sla_days[s] === r.defaults[s] ? "" : `(default ${r.defaults[s] ?? "none"})`}`);
    const own = Object.entries(r.by_label ?? {});
    if (own.length) console.log("\nby label (the strictest wins; other severities follow the above):");
    for (const [l, d] of own)
      console.log(
        `  ${pad(l, 20)}${sev
          .filter((s) => s in d)
          .map((s) => `${s} ${days(d[s])}`)
          .join(", ")}`,
      );
    break;
  }
  case "reports": {
    const [sub, ref] = args;
    if (sub === "rm" && ref) {
      await api("DELETE", `/api/reports/${ref}`, undefined, as);
      console.log(`deleted report ${ref}`);
      break;
    }
    if (sub === "get" && ref) {
      if (!/^\d+$/.test(ref)) die("a report's id is a number: see `board reports`");
      const res = await download(`/api/reports/${ref}`);
      if (!res.ok) die((await res.json().catch(() => ({}))).error ?? res.statusText);
      // the name is the board's own, never one the server sends: report-<id>.<a known extension>
      const given = res.headers
        .get("content-disposition")
        ?.match(/\.(pdf|html|md|json|csv)"?\s*$/i)?.[1]
        ?.toLowerCase();
      writeOut(o.output ?? `report-${ref}${given ? `.${given}` : ""}`, Buffer.from(await res.arrayBuffer()));
      break;
    }
    if (sub) die("board reports [get <id> [-o file] | rm <id>]");
    const list = await api("GET", "/api/reports");
    if (!list.length) console.log("(no saved reports)");
    for (const r of list)
      console.log(
        `${pad(r.id, 6)}${pad(when(r.created_at), 18)}${pad(r.format, 6)}${pad(`${r.summary.open_total} open, ${r.summary.overdue} late`, 22)}${r.title}`,
      );
    break;
  }
  case "templates": {
    const list = await api("GET", "/api/templates");
    if (!list.length) {
      console.log("(no templates)");
      break;
    }
    console.log(`${pad("ID", 5)}${pad("NAME", 24)}${pad("TYPE", 9)}${pad("P", 3)}${pad("ASSIGNEE", 12)}TITLE`);
    for (const t of list)
      console.log(`${pad(t.id, 5)}${pad(t.name, 24)}${pad(t.type, 9)}${pad(t.priority, 3)}${pad(t.assignee ?? "-", 12)}${t.title || "-"}`);
    break;
  }
  case "template": {
    const [sub, ...rest] = args;
    if (sub === "show" && rest.length) {
      const t = await api("GET", `/api/templates/${encodeURIComponent(rest.join(" "))}`);
      console.log(
        `#${t.id} ${t.name}  (${t.type}, P${t.priority}${t.assignee ? `, @${t.assignee}` : ""}${t.workdir ? `, ${t.workdir}` : ""}${t.labels.length ? `, [${t.labels.join(", ")}]` : ""})`,
      );
      if (t.title) console.log(`title: ${t.title}`);
      if (t.description) console.log(`\n${t.description}`);
    } else if (sub === "add" && rest.length) {
      const t = await api(
        "POST",
        "/api/templates",
        {
          name: rest.join(" "),
          title: o.title,
          description: o.desc,
          assignee: o.assignee,
          priority: num(o.priority),
          type: o.type,
          workdir: o.workdir,
          labels: o.label,
        },
        as,
      );
      console.log(`template #${t.id}: ${t.name}`);
    } else if (sub === "rm" && rest.length) {
      const t = await api("GET", `/api/templates/${encodeURIComponent(rest.join(" "))}`);
      await api("DELETE", `/api/templates/${t.id}`, undefined, as);
      console.log(`deleted template #${t.id} ${t.name}`);
    } else die("board template show|add|rm <name> [--title t] [-d desc] [-t type] [-p 0-3] [-a assignee] [--workdir dir]");
    break;
  }
  case "schedule": {
    const [sub, ...rest] = args;
    if (sub === "add") {
      // a template fills what was not given: title, description, type, priority, assignee, working directory
      const tp = o.template ? await api("GET", `/api/templates/${encodeURIComponent(o.template)}`) : null;
      if (tp) {
        o.desc ??= tp.description || undefined;
        o.assignee ??= tp.assignee ?? undefined;
        o.priority ??= String(tp.priority);
        o.type ??= tp.type;
        o.workdir ??= tp.workdir ?? undefined;
        if (!rest.length && tp.title.trim()) rest.push(tp.title.trim());
      }
      if (!rest.length && !o.report) die("title required");
      const every = o.every === "daily" ? "day" : o.every === "weekly" ? "week" : o.every;
      const cadence =
        every === "hours"
          ? { every, hours: num(o.hours) }
          : every === "week"
            ? { every, day: dayOf(o.day), at: o.at }
            : every === "day"
              ? { every, at: o.at }
              : die("--every is day, week or hours");
      const s = await api(
        "POST",
        "/api/schedules",
        o.report
          ? {
              kind: "report",
              title: rest.join(" ") || undefined,
              cadence,
              report: {
                format: o.format ?? "pdf",
                period_days: num(o.period),
                min_severity: o["min-severity"],
                workdir: o.workdir && resolve(o.workdir),
                labels: o.label,
                lang: o.lang,
              },
            }
          : {
              title: rest.join(" "),
              description: o.desc,
              assignee: o.assignee,
              priority: num(o.priority),
              type: o.type,
              workdir: o.workdir,
              labels: o.label ?? tp?.labels,
              status: o.backlog ? "backlog" : "todo",
              skip_if_open: !o.always,
              cadence,
            },
        as,
      );
      console.log(`schedule #${s.id}: ${s.title}, ${cadenceText(s.cadence)}; next ${when(s.next_at)}`);
    } else if (["run", "pause", "resume", "rm"].includes(sub) && rest[0]) {
      const path = `/api/schedules/${rest[0]}`;
      if (sub === "rm") {
        await api("DELETE", path, undefined, as);
        console.log(`deleted schedule #${rest[0]}`);
      } else if (sub === "run") {
        const r = await api("POST", `${path}/run`, {}, as);
        console.log(r.task_id ? `created #${r.task_id}` : r.report_id ? `saved report ${r.report_id}` : `no task: ${r.skipped}`);
      } else {
        const s = await api("PATCH", path, { enabled: sub === "resume" }, as);
        console.log(`schedule #${s.id} ${s.enabled ? `resumed; next ${when(s.next_at)}` : "paused"}`);
      }
    } else die("board schedule add <title> --every … | run|pause|resume|rm <id>");
    break;
  }
  case "github": {
    const [sub, arg] = args;
    if (sub !== "sync") die("board github sync [owner/repo]");
    const sources = (r: { sources: Record<string, { ok: boolean; alerts?: number; error?: string }> }) =>
      Object.entries(r.sources)
        .map(([k, v]) => `${k.replace("_", " ")} ${v.ok ? v.alerts : `skipped (${v.error})`}`)
        .join(", ");
    for (const r of await api("POST", "/api/github-alerts/sync", arg ? { repo: arg } : {}))
      console.log(
        r.error
          ? `${r.repo}: ${r.error}${Object.keys(r.sources).length ? ` [${sources(r)}]` : ""}`
          : `${r.repo}: ${r.result.created.length} new tasks, ${r.result.verified.length} fixes verified [${sources(r)}]`,
      );
    break;
  }
  case "url": {
    if (!TOKEN) die(`no board token yet: start the server once so it writes ${TOKEN_FILE}`);
    console.log(`${BASE}/#token=${TOKEN}`);
    break;
  }
  default:
    console.log(HELP);
}
if (o.help) console.log(HELP);
