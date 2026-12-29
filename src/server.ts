import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { AGENTS_DIR, deleteAgent, saveAgent } from "./agents.ts";
import { auditJsonl } from "./audit.ts";
import { type Caller, cookieOf, identify, loadBoardToken, sameSecret, secretOf, TOKEN_FILE, tokenCreated } from "./auth.ts";
import * as credentials from "./credentials.ts";
import * as board from "./db.ts";
import * as devin from "./devin.ts";
import { taskDiff } from "./diff.ts";
import * as findings from "./findings.ts";
import * as findingsCsv from "./findings-csv.ts";
import { approveAsPerson } from "./gate.ts";
import { approveMerge, cancelMerge, requestMerge } from "./github.ts";
import * as githubAlerts from "./github-alerts.ts";
import { allowedHosts, hostOf, isAllowed, isRemoteHost, sessionCookie } from "./hosts.ts";
import { handleMcp } from "./mcp.ts";
import * as notify from "./notify.ts";
import * as prFeedback from "./pr-feedback.ts";
import * as report from "./report.ts";
import * as runner from "./runner.ts";
import * as schedules from "./schedules.ts";
import { bindSessions, cookieName, endAllSessions, endSession, SESSION_DAYS, startSession, validSession } from "./sessions.ts";
import * as templates from "./templates.ts";

const app = new Hono<{ Variables: { caller: Caller } }>();
// what the board writes (its database, logs, reports) is its owner's alone, whatever umask it was started with
process.umask(0o077);
const BOARD_TOKEN = loadBoardToken();
// credentials typed in Settings are encrypted under a key derived from the board token (credentials.ts)
credentials.unlock(BOARD_TOKEN);
// the browsers' sessions belong to this token: a new one signs them all out
bindSessions(BOARD_TOKEN);
const port = Number(process.env.PORT ?? 7777);
// names other than localhost that the person put a proxy or tunnel on (see hosts.ts); a bad list stops the server
const ALLOWED_HOSTS = allowedHosts();

app.onError((err, c) => {
  const code = err instanceof board.BoardError ? err.code : 500;
  if (code === 500) console.error(err);
  // internal errors stay in the server's log: their messages can hold file paths and SQL
  return c.json({ error: code === 500 ? "internal error" : err.message }, code as 400);
});

// The UI may not be framed by another site, which could trick a click on "start agents".
// The UI runs only the board's own scripts (no inline ones, nothing from elsewhere); the API's answers are data, never
// a page, and are never cached; no page leaks its address to another site.
const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
app.use("*", async (c, next) => {
  await next();
  const api = c.req.path.startsWith("/api/") || c.req.path === "/mcp";
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", api ? "default-src 'none'; frame-ancestors 'none'" : UI_CSP);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cross-Origin-Opener-Policy", "same-origin");
  if (api) c.header("Cache-Control", "no-store");
});

// only accept requests addressed to localhost, or to a name the person listed (blocks DNS-rebinding from web pages)
app.use("*", async (c, next) => {
  if (!isAllowed(hostOf(c.req.header("host")), ALLOWED_HOSTS)) return c.text("forbidden host", 403);
  await next();
});

// Writes only from this machine's own pages or from non-browser clients (CLI, MCP). A web page you
// visit could otherwise send a "simple" cross-site POST that skips the CORS preflight.
app.use("*", async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") return next();
  // browsers say where a request comes from: only the board's own pages (or the address bar) may change things
  const site = c.req.header("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return c.text("forbidden origin", 403);
  const origin = c.req.header("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).hostname;
    } catch {}
    if (!isAllowed(host, ALLOWED_HOSTS)) return c.text("forbidden origin", 403);
  }
  // /mcp too: the MCP SDK refuses other types already, and this does not depend on it
  if ((c.req.path.startsWith("/api/") || c.req.path === "/mcp") && !(c.req.header("content-type") ?? "").startsWith("application/json")) {
    return c.text("content-type must be application/json", 415);
  }
  await next();
});

// No request needs more than this; a bigger one is refused before it is read.
const MAX_BODY = 1024 * 1024;
const limit = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: `request body is larger than ${MAX_BODY} bytes` }, 413) });
// a scanner's report can be large (CodeQL's SARIF often is)
const MAX_REPORT = 32 * 1024 * 1024;
const reportLimit = bodyLimit({ maxSize: MAX_REPORT, onError: (c) => c.json({ error: `the report is larger than ${MAX_REPORT} bytes` }, 413) });
app.use("/api/*", (c, next) => (c.req.path === "/api/findings/import" ? reportLimit(c, next) : limit(c, next)));
app.use("/mcp", limit);

// Every API and MCP request needs a secret (see auth.ts): other accounts on this machine can reach
// 127.0.0.1 too. Only the health check (used by CI) and the UI's sign-in are open.
/**
 * Wrong secrets, board-wide: past this many a minute, more are answered 429 without being checked. A right secret
 * still works (it is checked first), so this slows guessing down without locking the person out.
 */
const MAX_FAILED_PER_MINUTE = 30;
const failures: number[] = [];
const failed = () => {
  const now = Date.now();
  while (failures.length && failures[0] < now - 60_000) failures.shift();
  failures.push(now);
  return failures.length > MAX_FAILED_PER_MINUTE;
};
const remote = (c: { req: { header: (k: string) => string | undefined } }) => isRemoteHost(hostOf(c.req.header("host")), ALLOWED_HOSTS);
const sessionOf = (c: { req: { raw: Request; header: (k: string) => string | undefined } }) =>
  cookieOf(c.req.raw.headers, cookieName(port, remote(c)));

app.use("*", async (c, next) => {
  const path = c.req.path;
  const open = path === "/api/health" || (path === "/api/session" && c.req.method === "POST");
  if (!(path.startsWith("/api/") || path === "/mcp") || open) return next();
  const bearer = secretOf(c.req.raw.headers);
  // the UI's session cookie is the person, on the REST API (an agent has no cookie)
  const caller: Caller | null = bearer ? identify(bearer, BOARD_TOKEN) : validSession(sessionOf(c)) ? { kind: "owner" } : null;
  // run tokens are for the board's MCP tools only, not for the REST API
  if (!caller || (caller.kind === "run" && path !== "/mcp")) {
    if (bearer && failed()) return c.json({ error: "too many wrong tokens: wait a minute" }, 429);
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("caller", caller);
  await next();
});

/** The UI signs in once with the link the server prints: the browser gets a session of its own, never the token. */
app.post("/api/session", async (c) => {
  const { token } = await c.req.json<{ token?: unknown }>().catch(() => ({ token: undefined }));
  if (typeof token !== "string" || !sameSecret(token, BOARD_TOKEN)) {
    if (failed()) return c.json({ error: "too many wrong tokens: wait a minute" }, 429);
    return c.json({ error: "wrong token" }, 401);
  }
  const old = sessionOf(c);
  if (old) endSession(old);
  c.header("Set-Cookie", sessionCookie(cookieName(port, remote(c)), startSession(), remote(c), SESSION_DAYS * 86_400));
  return c.json({ ok: true });
});
// whether this browser is signed in (the middleware already answered 401 if not)
app.get("/api/session", (c) => c.json({ ok: true }));
// signs this browser out, or with ?all=1 every browser
app.delete("/api/session", (c) => {
  const all = c.req.query("all") === "1";
  const ended = all ? endAllSessions() : (endSession(sessionOf(c)), 1);
  c.header("Set-Cookie", sessionCookie(cookieName(port, remote(c)), "", remote(c), 0));
  return c.json({ ok: true, ended });
});

const actor = (c: { req: { header: (k: string) => string | undefined } }) => c.req.header("x-actor") ?? "human";
const id = (s: string) => {
  const n = Number(s);
  if (!Number.isInteger(n)) throw new board.BoardError(`invalid id: ${s}`);
  return n;
};

// ---------- MCP (agents) ----------
app.all("/mcp", (c) => handleMcp(c.req.raw, c.get("caller")));

// ---------- board ----------
app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/tasks", (c) =>
  c.json(
    board.listTasks({
      status: c.req.query("status"),
      type: c.req.query("type"),
      assignee: c.req.query("assignee"),
      parent_id: c.req.query("parent") ? id(c.req.query("parent")!) : undefined,
      label: c.req.query("label"),
    }),
  ),
);
app.get("/api/labels", (c) => c.json(board.allLabels()));
// labels pinned as views in the sidebar
app.get("/api/label-views", (c) => c.json(board.getLabelViews()));
app.put("/api/label-views", async (c) => c.json(board.setLabelViews(((await c.req.json()) as { labels?: unknown }).labels)));
app.post("/api/tasks", async (c) => c.json(board.createTask(await c.req.json(), actor(c)), 201));
app.get("/api/tasks/:id", (c) => c.json(board.getTask(id(c.req.param("id")))));
// what the task's branch changes; 204 while it has no branch to show
app.get("/api/tasks/:id/diff", async (c) => {
  const d = await taskDiff(id(c.req.param("id")));
  return d ? c.json(d) : c.body(null, 204);
});
app.patch("/api/tasks/:id", async (c) => {
  const { note, ...patch } = await c.req.json<any>();
  return c.json(board.updateTask(id(c.req.param("id")), patch, actor(c), note));
});
app.delete("/api/tasks/:id", (c) => {
  const taskId = id(c.req.param("id"));
  const doomed = new Set(board.subtreeIds(taskId));
  for (const r of runner.liveRuns()) if (doomed.has(r.task_id)) runner.killRun(r.id);
  board.deleteTask(taskId, actor(c));
  return c.body(null, 204);
});
app.post("/api/tasks/:id/messages", async (c) => {
  const { body } = await c.req.json<any>();
  return c.json(board.addMessage(id(c.req.param("id")), actor(c), body), 201);
});
app.post("/api/tasks/:id/heartbeat", (c) => c.json(board.heartbeat(id(c.req.param("id")), actor(c))));

app.post("/api/claim", async (c) => {
  const { taskId, role, from } = await c.req.json<any>().catch(() => ({}));
  const task = board.claimTask(actor(c), { taskId, role, from });
  return c.json({ task });
});

// the person merges a task in review, or approves the merge an agent asked for
app.post("/api/tasks/:id/merge", async (c) => {
  const taskId = id(c.req.param("id"));
  if (board.getTask(taskId).merge_state === "requested") approveMerge(taskId, actor(c));
  else await requestMerge(taskId, actor(c), { trusted: true });
  return c.json(board.getTask(taskId));
});
app.delete("/api/tasks/:id/merge", (c) => {
  cancelMerge(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});

// ---------- security findings ----------
app.post("/api/findings/import", async (c) => c.json(findings.importFindings(await c.req.json(), actor(c)), 201));

// Devin Security (devin.ts): the person's only; agents never reach these (run tokens work on /mcp alone)
app.get("/api/devin", (c) => c.json(devin.state()));
app.patch("/api/devin", async (c) => {
  devin.setSettings(await c.req.json());
  return c.json(devin.state());
});
app.put("/api/devin/credentials", async (c) => c.json(await devin.setCredentials(await c.req.json())));
app.delete("/api/devin/credentials", (c) => c.json(devin.removeCredentials()));
app.post("/api/devin/sync", async (c) => {
  const { repo_name } = await c.req.json<{ repo_name?: string }>().catch(() => ({ repo_name: undefined }));
  if (!repo_name) return c.json(await devin.syncAll(actor(c)));
  const r = devin.getSettings().repos.find((x) => x.repo_name === repo_name);
  if (!r) return c.json({ error: `${repo_name} is not in the Devin settings` }, 404);
  return c.json([{ repo_name, result: await devin.syncRepo(r, actor(c)) }]);
});
app.post("/api/tasks/:id/devin/remediate", async (c) => c.json(await devin.remediate(id(c.req.param("id"))), 201));
app.post("/api/tasks/:id/devin/handoff", async (c) => {
  const { note } = await c.req.json<{ note?: string }>().catch(() => ({ note: undefined }));
  return c.json(await devin.handOff(id(c.req.param("id")), typeof note === "string" ? note.slice(0, 4000) : undefined), 201);
});
app.get("/api/tasks/:id/devin", (c) => c.json(devin.listSessions(id(c.req.param("id")))));
// task templates (templates.ts): the person's only, like schedules; agents never reach these
app.get("/api/templates", (c) => c.json(templates.listTemplates()));
app.post("/api/templates", async (c) => c.json(templates.createTemplate(await c.req.json(), actor(c)), 201));
app.get("/api/templates/:ref", (c) => c.json(templates.getTemplate(c.req.param("ref"))));
app.patch("/api/templates/:id", async (c) => c.json(templates.updateTemplate(id(c.req.param("id")), await c.req.json(), actor(c))));
app.delete("/api/templates/:id", (c) => {
  templates.deleteTemplate(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
app.post("/api/templates/:ref/tasks", async (c) => c.json(templates.createFromTemplate(c.req.param("ref"), await c.req.json(), actor(c)), 201));

// recurring tasks (schedules.ts): the person's only, like the integrations; agents never reach these
app.get("/api/schedules", (c) => c.json(schedules.listSchedules()));
app.post("/api/schedules", async (c) => c.json(schedules.createSchedule(await c.req.json(), actor(c)), 201));
app.get("/api/schedules/:id", (c) => c.json(schedules.getSchedule(id(c.req.param("id")))));
app.patch("/api/schedules/:id", async (c) => c.json(schedules.updateSchedule(id(c.req.param("id")), await c.req.json(), actor(c))));
app.delete("/api/schedules/:id", (c) => {
  schedules.deleteSchedule(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
// run it now, even if the task it created last is still open: the person asked
app.post("/api/schedules/:id/run", (c) => c.json(schedules.runSchedule(id(c.req.param("id")), actor(c), true), 201));

// what a task's pull request says back (pr-feedback.ts): read it now instead of on the next pass
app.post("/api/tasks/:id/pr/feedback", async (c) => c.json({ result: await prFeedback.checkTask(id(c.req.param("id"))) }));

// GitHub's security alerts (github-alerts.ts), with the person's gh login: the person's only, like Devin
app.get("/api/github-alerts", async (c) => c.json(await githubAlerts.state()));
app.patch("/api/github-alerts", async (c) => {
  githubAlerts.setSettings(await c.req.json());
  return c.json(await githubAlerts.state());
});
app.post("/api/github-alerts/sync", async (c) => {
  const { repo } = await c.req.json<{ repo?: unknown }>().catch(() => ({ repo: undefined }));
  return c.json(await githubAlerts.syncAll(actor(c), typeof repo === "string" && repo.trim() ? repo.trim() : undefined));
});
app.delete("/api/devin/sessions/:sid", (c) => {
  devin.forget(c.req.param("sid"));
  return c.json({ ok: true });
});
app.get("/api/findings/metrics", (c) => c.json(findings.findingMetrics()));
// the security report (report.ts): ?format=md|html|pdf|json&since=&until=YYYY-MM-DD&workdir=&min_severity=&label=&lang=en|es
app.get("/api/findings/report", (c) => {
  const q = c.req.query();
  const format = (q.format ?? "json") as report.ReportFormat;
  if (!report.REPORT_FORMATS.includes(format)) throw new board.BoardError(`format is one of ${report.REPORT_FORMATS.join(", ")}`);
  const out = report.render(report.buildReport(report.parseOptions(q)), format);
  const body = typeof out.body === "string" ? out.body : new Uint8Array(out.body);
  return c.body(body, 200, {
    "content-type": out.type,
    // a download, never rendered as the board's own page
    "content-disposition": `${c.req.query("inline") === "1" && format !== "html" ? "inline" : "attachment"}; filename="${out.filename}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
});
// every finding as CSV (findings-csv.ts), for a spreadsheet or another tracker
app.get("/api/findings/csv", (c) => {
  const out = findingsCsv.findingsCsv(findingsCsv.parseCsvOptions(c.req.query()));
  return c.body(out.body, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${out.filename}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
});
// how long a finding may stay open, by severity (findings.ts): the person's call, never an agent's
const slaState = () => ({ sla_days: findings.getSlaDays(), defaults: findings.DEFAULT_SLA_DAYS, by_label: findings.getLabelSlas() });
app.get("/api/findings/sla", (c) => c.json(slaState()));
app.patch("/api/findings/sla", async (c) => {
  findings.setSlaDays(await c.req.json());
  return c.json(slaState());
});
// the board's SLAs only: a label's own stay
app.delete("/api/findings/sla", (c) => {
  findings.resetSlaDays();
  return c.json(slaState());
});
// a label's own SLAs (a client's, a product's): the given severities replace what it had; {} removes them
app.put("/api/findings/sla/labels/:label", async (c) => {
  findings.setLabelSla(c.req.param("label"), await c.req.json());
  return c.json(slaState());
});
app.delete("/api/findings/sla/labels/:label", (c) => {
  findings.setLabelSla(c.req.param("label"), {});
  return c.json(slaState());
});
// saved reports (report.ts): made by a recurring report, or here on request
app.get("/api/reports", (c) => c.json(report.listReports()));
app.post("/api/reports", async (c) => {
  const b = (await c.req.json()) as Record<string, unknown>;
  const str = (v: unknown) => (v == null || v === "" ? undefined : String(v));
  const labels = Array.isArray(b.labels) ? b.labels.join(",") : str(b.labels ?? b.label);
  const o = report.parseOptions({
    since: str(b.since),
    until: str(b.until),
    workdir: str(b.workdir),
    min_severity: str(b.min_severity),
    label: labels,
    lang: str(b.lang),
  });
  return c.json(report.saveReport(o, (str(b.format) ?? "pdf") as report.SavedFormat, { title: str(b.title) }, actor(c)), 201);
});
app.get("/api/reports/:id", (c) => {
  const r = report.getReport(id(c.req.param("id")));
  let body: Buffer;
  try {
    body = readFileSync(report.reportFile(r));
  } catch {
    throw new board.BoardError(`report ${r.id}'s file is gone`, 404);
  }
  return c.body(new Uint8Array(body), 200, {
    "content-type": report.CONTENT_TYPES[r.format],
    "content-disposition": `attachment; filename="${r.filename}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
});
app.delete("/api/reports/:id", (c) => {
  report.deleteReport(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
// the audit log as JSON lines (audit.ts): a download for a SIEM or for compliance
app.get("/api/audit", (c) => {
  const body = auditJsonl({ since: c.req.query("since"), until: c.req.query("until"), tools: c.req.query("tools") !== "false" });
  c.header("Content-Type", "application/x-ndjson; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="goatboard-audit-${new Date().toISOString().slice(0, 10)}.jsonl"`);
  return c.body(body);
});
app.get("/api/findings", (c) => c.json(findings.listFindings({ state: c.req.query("state"), severity: c.req.query("severity") })));
app.post("/api/tasks/:id/dismiss", async (c) => {
  const { reason } = await c.req.json<{ reason?: string }>().catch(() => ({ reason: undefined }));
  return c.json(findings.dismissFinding(id(c.req.param("id")), reason ?? "", actor(c)));
});
app.post("/api/tasks/:id/security-approval", (c) => c.json(approveAsPerson(id(c.req.param("id")))));
app.delete("/api/tasks/:id/dismiss", (c) => c.json(findings.restoreFinding(id(c.req.param("id")), actor(c))));

app.get("/api/needs-you", (c) => c.json(board.needsYou()));
app.post("/api/tasks/:id/handled", (c) => {
  board.markHandled(id(c.req.param("id")), actor(c));
  return c.body(null, 204);
});
app.get("/api/inbox/:agent", (c) => c.json(board.inbox(c.req.param("agent"), Number(c.req.query("since") ?? 0))));
app.get("/api/events", (c) => c.json(board.listEvents(Number(c.req.query("since") ?? 0))));

app.get("/api/agents", (c) => {
  const state = new Map((board.listAgents() as any[]).map((a) => [a.name, a]));
  const configured = runner.getAgents().map(({ prompt, file, ...cfg }) => ({
    ...cfg,
    file: relative(process.cwd(), file),
    status: state.get(cfg.name)?.status ?? "idle",
    current_task: state.get(cfg.name)?.current_task ?? null,
    last_seen: state.get(cfg.name)?.last_seen ?? null,
    configured: true,
  }));
  const others = [...state.values()].filter((a) => !configured.some((c) => c.name === a.name)).map((a) => ({ ...a, configured: false }));
  return c.json([...configured, ...others]);
});

// The agent editor: the same agents/*.md files the runner reads.
const agentError = (e: unknown) => new board.BoardError((e as Error).message, /not found/.test((e as Error).message) ? 404 : 400);
const agentChanged = (name: string, c: Parameters<typeof actor>[0]) => {
  runner.getAgents();
  board.emit("agent.updated", actor(c), null, { name });
};
app.get("/api/agents/:name/config", (c) => {
  const a = runner.getAgents().find((x) => x.name === c.req.param("name"));
  if (!a) throw new board.BoardError("agent not found", 404);
  return c.json({ ...a, file: relative(process.cwd(), a.file) });
});
app.post("/api/agents", async (c) => {
  let a: ReturnType<typeof saveAgent>;
  try {
    a = saveAgent(AGENTS_DIR, await c.req.json());
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(a.name, c);
  return c.json({ ...a, file: relative(process.cwd(), a.file) }, 201);
});
app.put("/api/agents/:name", async (c) => {
  const previous = c.req.param("name");
  let a: ReturnType<typeof saveAgent>;
  try {
    a = saveAgent(AGENTS_DIR, await c.req.json(), previous);
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(a.name, c);
  return c.json({ ...a, file: relative(process.cwd(), a.file) });
});
app.delete("/api/agents/:name", (c) => {
  const name = c.req.param("name");
  if (runner.liveRuns().some((r) => r.agent === name)) throw new board.BoardError(`${name} is running; stop it first`, 409);
  try {
    deleteAgent(AGENTS_DIR, name);
  } catch (e) {
    throw agentError(e);
  }
  agentChanged(name, c);
  return c.json({ ok: true });
});

// ---------- runner ----------
app.get("/api/runner", (c) => c.json(runner.runnerState()));
app.patch("/api/runner", async (c) => {
  const patch = await c.req.json<any>();
  const next = runner.setSettings({
    ...(patch.enabled != null && { enabled: !!patch.enabled }),
    // clamped to 1–MAX_CONCURRENCY by setSettings
    ...(patch.concurrency != null && { concurrency: Number(patch.concurrency) }),
    ...(patch.daily_budget_usd != null && { daily_budget_usd: Math.max(0, Number(patch.daily_budget_usd)) }),
    ...(patch.pull_requests != null && { pull_requests: patch.pull_requests }),
    ...(patch.security_gate != null && { security_gate: patch.security_gate }),
    ...(patch.sensitive_paths != null && { sensitive_paths: patch.sensitive_paths }),
    ...(patch.daily_token_limits != null && { daily_token_limits: patch.daily_token_limits }),
  });
  return c.json({ ...runner.runnerState(), ...next });
});
// ---------- notifications ----------
app.get("/api/notifications", (c) => c.json(notify.getNotifySettings()));
app.patch("/api/notifications", async (c) => c.json(notify.setNotifySettings(await c.req.json())));
app.post("/api/notifications/test", async (c) => c.json(await notify.sendTest()));

app.post("/api/runner/stop-all", (c) => {
  runner.setSettings({ enabled: false });
  runner.killAll();
  return c.json({ ok: true });
});
app.get("/api/runs", (c) =>
  c.json(board.listRuns({ task_id: c.req.query("task") ? id(c.req.query("task")!) : undefined, status: c.req.query("status") })),
);
app.get("/api/runs/:id/log", (c) => {
  const run = board.getRun(id(c.req.param("id")));
  if (!run) throw new board.BoardError("run not found", 404);
  return c.json(runner.readRunLog(run));
});
app.post("/api/runs/:id/kill", (c) => {
  runner.killRun(id(c.req.param("id")));
  return c.json({ ok: true });
});

// ---------- live stream for the UI ----------
app.get("/api/stream", (c) =>
  streamSSE(c, async (stream) => {
    const send = (ev: board.BoardEvent) => stream.writeSSE({ event: ev.type, data: JSON.stringify(ev), id: String(ev.id) });
    board.bus.on("event", send);
    const ping = setInterval(() => stream.writeSSE({ event: "ping", data: "" }), 20_000);
    await new Promise<void>((resolve) => stream.onAbort(resolve));
    clearInterval(ping);
    board.bus.off("event", send);
  }),
);

// an unknown API path is an error, not the UI's index.html
app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

// ---------- UI (built by `npm run build`) ----------
const dist = resolve(import.meta.dirname, "../web/dist");
if (existsSync(dist)) {
  const root = relative(process.cwd(), dist) || ".";
  app.use("/*", serveStatic({ root }));
  app.get("*", serveStatic({ path: join(root, "index.html") }));
} else {
  app.get("/", (c) => c.text("UI not built: run `npm run build` (or `npm run dev` and open http://localhost:5173)"));
}

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`GoatBoard on http://localhost:${port}`);
  // the link is the token: into a terminal, or a log the first time only (`board url` prints it again)
  if (process.stdout.isTTY || tokenCreated)
    console.log(`Open http://localhost:${port}/#token=${BOARD_TOKEN} to sign the browser in (once per browser).`);
  else console.log("Run `board url` for the link that signs a browser in.");
  if (ALLOWED_HOSTS.length) console.log(`Also answering to ${ALLOWED_HOSTS.join(", ")}, through your proxy or tunnel (HTTPS).`);
  runner.startRunner(port);
  notify.startNotifications(`http://localhost:${port}`);
  devin.startDevin();
  githubAlerts.startGithubAlerts();
  prFeedback.startFeedback();
  schedules.startSchedules();
});
