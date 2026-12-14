import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { AGENTS_DIR, type AgentConfig, loadAgents, sandboxFor } from "./agents.ts";
import * as board from "./db.ts";

const ROOT = resolve(import.meta.dirname, "..");
const LOG_DIR = join(ROOT, "logs");
const WORKTREES = join(ROOT, ".worktrees");
const WORKSPACES = join(ROOT, "workspaces");
const MAX_MENTION_RUNS = 5;

export interface RunnerSettings {
  enabled: boolean;
  concurrency: number;
  daily_budget_usd: number;
}
const DEFAULTS: RunnerSettings = { enabled: false, concurrency: 2, daily_budget_usd: 10 };

export const getSettings = (): RunnerSettings => ({ ...DEFAULTS, ...board.getSetting<Partial<RunnerSettings>>("runner", {}) });
export const setSettings = (patch: Partial<RunnerSettings>) => {
  const next = { ...getSettings(), ...patch };
  board.setSetting("runner", next);
  return next;
};

interface Live {
  run: board.Run;
  proc: ChildProcess;
  agent: AgentConfig;
  timers: NodeJS.Timeout[];
  endReason?: board.Run["status"];
}
const live = new Map<number, Live>();
let agents: AgentConfig[] = [];
let port = 7777;
let lastBudgetWarn = 0;

export const getAgents = () => (agents = loadAgents(AGENTS_DIR));
export const liveRuns = () => [...live.values()].map((l) => l.run);
const busy = (name: string) => [...live.values()].some((l) => l.agent.name === name);

// ---------- log parsing (claude stream-json or codex exec --json → readable lines) ----------

export interface LogLine {
  kind: "init" | "text" | "tool" | "result" | "error" | "stderr";
  text: string;
}

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);
const commandText = (c: unknown) => (Array.isArray(c) ? c.join(" ") : String(c ?? ""));

/** Codex `exec --json` events. Returns undefined for lines that are not Codex events. */
function parseCodex(j: any): LogLine | null | undefined {
  const it = j.item ?? {};
  switch (j.type) {
    case "board.start":
      return { kind: "init", text: `codex · model ${j.model ?? "default"} · sandbox ${j.sandbox}` };
    case "thread.started":
      return { kind: "init", text: `thread ${j.thread_id}` };
    case "turn.started":
    case "item.updated":
      return null;
    case "item.started":
      if (it.type === "command_execution") return { kind: "tool", text: `$ ${clip(commandText(it.command))}` };
      if (it.type === "mcp_tool_call")
        return { kind: "tool", text: `${it.server === "board" ? "board" : it.server}.${it.tool} ${clip(JSON.stringify(it.arguments ?? {}))}` };
      if (it.type === "web_search") return { kind: "tool", text: `web_search ${clip(String(it.query ?? ""))}` };
      return null;
    case "item.completed":
      if (it.type === "agent_message") return it.text?.trim() ? { kind: "text", text: it.text.trim() } : null;
      if (it.type === "command_execution" && it.exit_code != null && it.exit_code !== 0)
        return { kind: "error", text: `exit ${it.exit_code}: ${clip(String(it.aggregated_output ?? "").trim(), 500)}` };
      if (it.type === "mcp_tool_call" && it.status === "failed")
        return { kind: "error", text: `${it.tool}: ${clip(String(it.error?.message ?? "failed"), 500)}` };
      if (it.type === "file_change") return { kind: "tool", text: `edit ${(it.changes ?? []).map((c: any) => c.path).join(", ")}` };
      if (it.type === "error") return { kind: "error", text: clip(String(it.message ?? ""), 500) };
      return null;
    case "turn.completed": {
      const u = j.usage ?? {};
      return { kind: "result", text: `completed · ${u.input_tokens ?? "?"} tokens in, ${u.output_tokens ?? "?"} out` };
    }
    case "turn.failed":
      return { kind: "error", text: `failed: ${clip(String(j.error?.message ?? ""), 500)}` };
    case "error":
      return { kind: "stderr", text: clip(String(j.message ?? ""), 500) };
  }
  return undefined;
}

export function parseLine(line: string): LogLine | null {
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return line.trim() ? { kind: "stderr", text: line } : null;
  }
  if (j.type === "stderr") return { kind: "stderr", text: j.text };
  const codex = parseCodex(j);
  if (codex !== undefined) return codex;
  if (j.type === "system" && j.subtype === "init") return { kind: "init", text: `session ${j.session_id} · model ${j.model}` };
  if (j.type === "assistant") {
    const parts: string[] = [];
    for (const c of j.message?.content ?? []) {
      if (c.type === "text" && c.text.trim()) parts.push(c.text.trim());
      if (c.type === "tool_use") {
        const input = JSON.stringify(c.input);
        return { kind: "tool", text: `${c.name.replace(/^mcp__board__/, "board.")} ${input.length > 300 ? `${input.slice(0, 300)}…` : input}` };
      }
    }
    return parts.length ? { kind: "text", text: parts.join("\n") } : null;
  }
  if (j.type === "user") {
    const r = j.message?.content?.find?.((c: any) => c.type === "tool_result" && c.is_error);
    if (r) return { kind: "error", text: String(typeof r.content === "string" ? r.content : JSON.stringify(r.content)).slice(0, 500) };
    return null;
  }
  if (j.type === "result") {
    const cost = j.total_cost_usd != null ? ` · $${j.total_cost_usd.toFixed(3)}` : "";
    return { kind: j.is_error ? "error" : "result", text: `${j.subtype}${cost} · ${j.num_turns ?? "?"} turns\n${j.result ?? ""}`.trim() };
  }
  return null;
}

export function readRunLog(run: board.Run): LogLine[] {
  if (!run.log_path || !existsSync(run.log_path)) return [];
  return readFileSync(run.log_path, "utf8")
    .split("\n")
    .map(parseLine)
    .filter((l): l is LogLine => l != null);
}

// ---------- workdirs ----------

function rootTask(id: number): board.Task {
  let t = board.getTask(id) as board.Task;
  while (t.parent_id) t = board.getTask(t.parent_id) as board.Task;
  return t;
}

const isGit = (dir: string) => {
  try {
    execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Each top-level task gets one git worktree (branch board/task-N) shared by its subtasks and reviews. */
function prepareWorkdir(task: board.Task): string {
  const root = rootTask(task.id);
  const repo = task.workdir ?? root.workdir;
  if (!repo) {
    const dir = join(WORKSPACES, `task-${root.id}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const abs = resolve(repo.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  if (!existsSync(abs)) throw new Error(`workdir does not exist: ${abs}`);
  if (!isGit(abs)) return abs;
  const dir = join(WORKTREES, `${basename(abs)}-task-${root.id}`);
  if (existsSync(dir)) return dir;
  mkdirSync(WORKTREES, { recursive: true });
  const branch = `board/task-${root.id}`;
  let branchExists = true;
  try {
    execFileSync("git", ["-C", abs, "rev-parse", "--verify", "--quiet", branch], { stdio: "ignore" });
  } catch {
    branchExists = false;
  }
  execFileSync("git", ["-C", abs, "worktree", "add", ...(branchExists ? [dir, branch] : ["-b", branch, dir])], { stdio: "pipe" });
  return dir;
}

// ---------- prompts ----------

function thread(taskId: number, last = 30) {
  const t = board.getTask(taskId);
  return t.messages
    .slice(-last)
    .map((m) => `- [${m.kind}] ${m.author}: ${m.body}`)
    .join("\n");
}

function describe(taskId: number) {
  const t = board.getTask(taskId);
  const lines = [`Task #${t.id}: ${t.title}`, `type: ${t.type} · status: ${t.status} · assignee: ${t.assignee ?? "-"} · priority: ${t.priority}`];
  if (t.parent_id) lines.push(`parent: #${t.parent_id} ${(board.getTask(t.parent_id) as board.Task).title}`);
  if (t.depends_on.length) lines.push(`depends on: ${t.depends_on.map((d) => `#${d}`).join(", ")}`);
  if (t.subtasks.length) lines.push(`subtasks: ${t.subtasks.map((s) => `#${s.id} [${s.status}] ${s.title}`).join("; ")}`);
  lines.push("", t.description || "(no description)");
  const th = thread(taskId);
  if (th) lines.push("", "Thread so far:", th);
  return lines.join("\n");
}

/** Extra instructions for the kind of task, for work and review runs. */
function typeNotes(kind: board.Run["kind"], type: board.TaskType) {
  if (type === "bug" && kind === "work")
    return "\nThis task is a bug. Reproduce it first, fix the root cause rather than the symptom, and add a test that fails without the fix. Say in your note how you reproduced it.";
  if (type === "bug" && kind === "review")
    return "\nThis task is a bug. Check that the fix addresses the root cause and that a test covers it (it should fail without the fix).";
  if (type === "epic" && kind === "work")
    return '\nThis task is an epic: a goal that groups subtasks. Break it down with board.create_task (parent_id = this task) instead of implementing it in one go, then set it to "blocked" with the note "waiting for subtasks".';
  if (type === "epic" && kind === "review")
    return "\nThis task is an epic whose subtasks are all done. Review that, together, they achieve its goal.";
  return "";
}

function buildPrompt(kind: board.Run["kind"], agent: AgentConfig, taskId: number, workdir: string, wakeMsg?: board.Message) {
  const common = `You are agent "${agent.name}" (role: ${agent.role}) on a shared task board, reachable through the "board" MCP tools.
Your working directory is ${workdir}. Only modify files inside it.${agent.engine === "claude" ? "\nRun one command per Bash call: a command chained with ;, && or | needs every part to be allowed, or it is denied." : ""}

${describe(taskId)}
${typeNotes(kind, (board.getTask(taskId) as board.Task).type)}`;
  if (kind === "work")
    return `${common}
You have already claimed task #${taskId} (it is in_progress and assigned to you).
Do the work. Post brief progress comments with board.comment when useful.
When you finish, call board.update_task on #${taskId} with the right status and a note:
- "review" when the work is done and should be reviewed,
- "done" only if nothing needs review (e.g. pure planning),
- "blocked" if you need input: also comment mentioning @human (or another agent) with a concrete question.
Never end your turn with the task still in_progress.`;
  if (kind === "review")
    return `${common}
You have claimed task #${taskId} for review. Inspect the changes in the working directory (e.g. git status, git diff, git log against the base branch, run tests if any).
Then call board.update_task on #${taskId}:
- status "done" with a short note if it is acceptable,
- status "todo" with a note listing concrete required changes if not (the assignee will pick it up again).
Never end your turn without updating the task.`;
  return `${common}
You were mentioned in task #${taskId} by ${wakeMsg?.author}:
"${wakeMsg?.body}"

Answer with board.comment on #${taskId}. Mention @${wakeMsg?.author} back only if you need something from them (a decision, an answer, an action): a mention of @human puts the task in their "Needs you" list, so do not mention them just to confirm or to say nothing is needed.
Do only what the message asks for; do not claim or change the task's status unless explicitly asked.`;
}

// ---------- launching ----------

function mcpConfigFor(agent: AgentConfig) {
  mkdirSync(LOG_DIR, { recursive: true });
  const file = join(LOG_DIR, `mcp-${agent.name}.json`);
  const url = `http://127.0.0.1:${port}/mcp?agent=${encodeURIComponent(agent.name)}&role=${encodeURIComponent(agent.role)}`;
  writeFileSync(file, JSON.stringify({ mcpServers: { board: { type: "http", url } } }, null, 2));
  return file;
}

const boardUrl = (agent: AgentConfig) =>
  `http://127.0.0.1:${port}/mcp?agent=${encodeURIComponent(agent.name)}&role=${encodeURIComponent(agent.role)}`;

/** `claude -p`, isolated from the person's own Claude Code setup. */
function claudeCommand(agent: AgentConfig, prompt: string, session_id: string) {
  const args = [
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    session_id,
    "--mcp-config",
    mcpConfigFor(agent),
    // isolate the agent from the person's own Claude Code setup: only the board's MCP server, no user settings
    // (plugins and hooks enabled there), no skills or slash commands. The repository's own settings still apply.
    "--strict-mcp-config",
    "--setting-sources",
    "project,local",
    "--disable-slash-commands",
    "--permission-mode",
    agent.permission_mode,
    "--allowedTools",
    ...new Set(["mcp__board", ...agent.allowed_tools]),
  ];
  if (agent.prompt) args.push("--append-system-prompt", agent.prompt);
  if (agent.model) args.push("--model", agent.model);
  if (agent.max_budget_usd) args.push("--max-budget-usd", String(agent.max_budget_usd));
  return { bin: "claude", args };
}

/** The git directory a worktree commits into, when it lives outside the workdir. */
function gitCommonDir(workdir: string): string | null {
  try {
    const dir = execFileSync("git", ["-C", workdir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
    return dir && !dir.startsWith(`${workdir}/`) ? dir : null;
  } catch {
    return null;
  }
}

/**
 * `codex exec`, isolated from the person's own config.toml (their login still works). Commands run in the agent's
 * sandbox without asking anyone, and the board's MCP tools are approved, since nobody is there to approve them.
 */
export function codexCommand(agent: AgentConfig, prompt: string, workdir: string, url: string, gitDir: string | null) {
  const sandbox = sandboxFor(agent);
  const args = [
    "exec",
    "--json",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--sandbox",
    sandbox,
    "--cd",
    workdir,
    "-c",
    'approval_policy="never"',
    "-c",
    `mcp_servers.board.url=${JSON.stringify(url)}`,
    "-c",
    'mcp_servers.board.default_tools_approval_mode="approve"',
  ];
  // a worktree's commits go to the main repository's .git, outside the workdir
  if (sandbox === "workspace-write" && gitDir) args.push("--add-dir", gitDir);
  if (agent.model) args.push("--model", agent.model);
  // codex has no separate system prompt flag: the role prompt goes first
  args.push(agent.prompt ? `${agent.prompt}\n\n---\n\n${prompt}` : prompt);
  return { bin: "codex", args, sandbox };
}

function launch(agent: AgentConfig, taskId: number, kind: board.Run["kind"], wakeMsg?: board.Message) {
  let workdir: string;
  try {
    workdir = prepareWorkdir(board.getTask(taskId) as board.Task);
  } catch (e) {
    const msg = (e as Error).message;
    if (kind !== "mention") board.releaseTask(taskId, agent.name, `cannot prepare workdir: ${msg}`, { countAttempt: true, maxAttempts: 1 });
    else board.addMessage(taskId, "system", `cannot wake ${agent.name}: ${msg}`);
    return;
  }
  const session_id = randomUUID();
  mkdirSync(LOG_DIR, { recursive: true });
  const log_path = join(LOG_DIR, `task-${taskId}-${agent.name}-${Date.now()}.jsonl`);
  const run = board.createRun({ task_id: taskId, agent: agent.name, kind, workdir, log_path, session_id });

  const prompt = buildPrompt(kind, agent, taskId, workdir, wakeMsg);
  const cmd =
    agent.engine === "codex"
      ? codexCommand(agent, prompt, workdir, boardUrl(agent), gitCommonDir(workdir))
      : claudeCommand(agent, prompt, session_id);

  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) delete env[k];

  const proc = spawn(cmd.bin, cmd.args, { cwd: workdir, env, stdio: ["ignore", "pipe", "pipe"] });
  const out = createWriteStream(log_path, { flags: "a" });
  if ("sandbox" in cmd) {
    const start = { type: "board.start", engine: "codex", model: agent.model ?? null, sandbox: cmd.sandbox };
    out.write(`${JSON.stringify(start)}\n`);
    board.emitLive("run.output", { run_id: run.id, task_id: taskId, ...parseLine(JSON.stringify(start))! });
  }
  const l: Live = { run, proc, agent, timers: [] };
  live.set(run.id, l);
  board.updateRun(run.id, { pid: proc.pid ?? null });
  board.setAgentStatus(agent.name, "working", taskId);

  let buf = "";
  let cost: number | null = null;
  let summary: string | null = null;
  proc.stdout!.on("data", (chunk: Buffer) => {
    out.write(chunk);
    buf += chunk.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const j = JSON.parse(line);
        if (j.type === "result") {
          cost = j.total_cost_usd ?? null;
          summary = String(j.result ?? j.subtype ?? "").slice(0, 2000);
        }
        // codex reports tokens, not cost: its runs have no cost and do not count towards the daily budget
        if (j.type === "thread.started" && j.thread_id) board.updateRun(run.id, { session_id: String(j.thread_id) });
        if (j.type === "item.completed" && j.item?.type === "agent_message" && j.item.text) summary = String(j.item.text).slice(0, 2000);
        if (j.type === "turn.failed") summary = `failed: ${String(j.error?.message ?? "").slice(0, 1990)}`;
      } catch {}
      const parsed = parseLine(line);
      if (parsed) board.emitLive("run.output", { run_id: run.id, task_id: taskId, ...parsed });
    }
  });
  proc.stderr!.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    out.write(`${JSON.stringify({ type: "stderr", text })}\n`);
    board.emitLive("run.output", { run_id: run.id, task_id: taskId, kind: "stderr", text });
  });

  // keep the claim alive while the process runs
  if (kind !== "mention")
    l.timers.push(
      setInterval(() => {
        try {
          board.heartbeat(taskId, agent.name);
        } catch {}
      }, 60_000),
    );
  l.timers.push(
    setTimeout(() => {
      l.endReason = "timeout";
      proc.kill("SIGTERM");
    }, agent.timeout_min * 60_000),
  );

  const finish = (code: number | null, err?: Error) => {
    if (!live.has(run.id)) return;
    live.delete(run.id);
    for (const t of l.timers) clearTimeout(t);
    out.end();
    const status: board.Run["status"] = l.endReason ?? (code === 0 ? "done" : "failed");
    try {
      board.updateRun(run.id, { status, exit_code: code, cost_usd: cost, summary: err ? `spawn error: ${err.message}` : summary });
      afterRun(status);
    } catch (e) {
      // e.g. the task was deleted while the agent was running
      if (!(e instanceof board.BoardError)) console.error("[runner] finishing run", run.id, e);
    }
    if (!busy(agent.name)) board.setAgentStatus(agent.name, "idle", null);
    setImmediate(tick);
  };
  const afterRun = (status: board.Run["status"]) => {
    if (kind !== "mention") {
      const t = board.getTask(taskId) as board.Task;
      if (t.claimed_by === agent.name) {
        // the agent stopped without moving the task on
        board.releaseTask(taskId, agent.name, `${agent.name} run #${run.id} ended (${status}) without updating the task`, {
          countAttempt: status !== "killed",
          maxAttempts: status === "killed" ? undefined : agent.max_attempts,
        });
        if (status === "killed") board.updateTask(taskId, { status: "blocked" }, "system", "run stopped by human");
      }
    }
  };
  proc.on("error", (e) => finish(null, e));
  proc.on("exit", (code) => finish(code));
}

export function killRun(runId: number) {
  const l = live.get(runId);
  if (!l) throw new board.BoardError(`run ${runId} is not running`, 404);
  l.endReason = "killed";
  l.proc.kill("SIGTERM");
  setTimeout(() => l.proc.exitCode == null && l.proc.kill("SIGKILL"), 5000);
}

export function killAll() {
  for (const id of live.keys()) killRun(id);
}

// ---------- scheduling ----------

let ticking = false;
export function tick() {
  if (ticking) return;
  ticking = true;
  try {
    board.reapExpiredLeases();
    const s = getSettings();
    if (!s.enabled) return;
    if (board.spentToday() >= s.daily_budget_usd) {
      if (Date.now() - lastBudgetWarn > 10 * 60_000) {
        lastBudgetWarn = Date.now();
        board.emit("runner.budget_reached", "system", null, { spent: board.spentToday(), budget: s.daily_budget_usd });
      }
      return;
    }
    for (const agent of agents) {
      if (live.size >= s.concurrency) break;
      if (!agent.enabled || busy(agent.name)) continue;

      // 1) someone mentioned this agent
      const w = board.nextWakeup(agent.name);
      if (w) {
        board.consumeWakeups(agent.name, w.task_id);
        const prev = board.listRuns({ task_id: w.task_id }).filter((r) => r.agent === agent.name && r.kind === "mention").length;
        if (prev >= MAX_MENTION_RUNS) {
          board.addMessage(w.task_id, "system", `@human ${agent.name} was mentioned ${prev}+ times on this task; not waking it again (loop guard).`);
          continue;
        }
        launch(agent, w.task_id, "mention", board.getMessage(w.message_id));
        continue;
      }

      // 2) new work from its column
      const task = board.claimTask(agent.name, { role: agent.role, from: agent.picks, unassigned: agent.unassigned });
      if (task) launch(agent, task.id, agent.picks === "review" ? "review" : "work");
    }
    // mentions of unknown names (e.g. @human) just stay in their inbox
  } catch (e) {
    console.error("[runner]", e);
  } finally {
    ticking = false;
  }
}

export function startRunner(p: number) {
  port = p;
  getAgents();
  for (const r of board.failOrphanRuns()) {
    const t = board.getTask(r.task_id) as board.Task;
    if (t.claimed_by === r.agent) board.releaseTask(r.task_id, r.agent, `run #${r.id} lost (server restarted)`);
  }
  board.bus.on("event", (ev: board.BoardEvent) => {
    if (["task.created", "task.updated", "message.created", "settings.updated", "task.released"].includes(ev.type)) setImmediate(tick);
  });
  setInterval(() => {
    getAgents();
    tick();
  }, 5_000);
  const stop = () => {
    killAll();
    setTimeout(() => process.exit(0), 300);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(
    `[runner] ${agents.length} agents: ${agents.map((a) => a.name).join(", ") || "(none)"} · ${getSettings().enabled ? "ENABLED" : "paused (enable it from the UI)"}`,
  );
}
