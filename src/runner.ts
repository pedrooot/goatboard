import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_DIR, type AgentConfig, loadAgents } from "./agents.ts";
import { issueRunToken, revokeRunToken } from "./auth.ts";
import * as board from "./db.ts";
import { branchHead, checkGate, startReview } from "./gate.ts";
import { processMerges, rootOf, syncPr } from "./github.ts";
import { restoreRepo, snapshotRepo } from "./guard.ts";
import { MirrorPending } from "./remote.ts";
import { ENGINE_DEFS } from "./runner/engines/index.ts";
import type { RunTrack } from "./runner/engines/types.ts";
import { agentEnv } from "./runner/env.ts";
import { parseLine, usageOf } from "./runner/logs.ts";
import { buildPrompt, findingsScope } from "./runner/prompts.ts";
import { getSettings, tokenLimitReached } from "./runner/settings.ts";
import { ensureLogDir, LOG_DIR } from "./runner/shared.ts";
import { prepareWorkdir, repinWorktree } from "./runner/workdir.ts";

export { CODEX_TOKEN_ENV, codexCommand } from "./runner/engines/codex.ts";
export { copilotCommand, copilotHome, copilotPermissions } from "./runner/engines/copilot.ts";
// The runner's parts, for the server and the tests: one module per engine (runner/engines/), and the settings, logs,
// prompts, worktrees and environment the runs share (runner/).
export { BOARD_TOOLS, cursorBlockers, cursorCommand, cursorConfig, cursorHome } from "./runner/engines/cursor.ts";
export { GEMINI_APPROVAL, geminiCommand, geminiHome, geminiPolicy } from "./runner/engines/gemini.ts";
export { OPENCODE_RUN_ENV, opencodeCommand, opencodeHome, opencodePermission, stripJsonc } from "./runner/engines/opencode.ts";
export { agentEnv } from "./runner/env.ts";
export { type LogLine, parseLine, readRunLog, usageOf } from "./runner/logs.ts";
export { findingNotes, findingsScope, gateNotes, mergesHere } from "./runner/prompts.ts";
export { getSettings, MAX_CONCURRENCY, type RunnerSettings, setSettings, tokenLimitReached } from "./runner/settings.ts";
export { baseRef, catchUp } from "./runner/workdir.ts";

const MAX_MENTION_RUNS = 5;
/** Mention runs one agent may have in an hour, across all tasks: agents cannot keep each other awake. */
export const MAX_MENTION_RUNS_PER_HOUR = 20;
/** How long a run gets to stop after SIGTERM before it is killed. */
const KILL_GRACE_MS = 5_000;

/** Signals a run and everything it started (its process group), not just the `claude` process. */
function signalRun(proc: ChildProcess, sig: NodeJS.Signals) {
  if (proc.pid && process.platform !== "win32") {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch {}
  }
  try {
    proc.kill(sig);
  } catch {}
}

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
const lastTokenWarn = new Map<string, number>();

/** The runner's state for the API: its settings, today's spend and tokens, and the runs in progress. */
export const runnerState = () => ({ ...getSettings(), spent_today: board.spentToday(), tokens_today: board.tokensToday(), running: liveRuns() });

export const getAgents = () => (agents = loadAgents(AGENTS_DIR));
export const liveRuns = () => [...live.values()].map((l) => l.run);
const lastMentionWarn = new Map<string, number>();
/** Mention runs this agent started in the last hour, on any task. */
export const mentionRunsLastHour = (agent: string) => board.countRuns(agent, "mention", Date.now() - 60 * 60_000);
const busy = (name: string) => [...live.values()].some((l) => l.agent.name === name);

// ---------- launching ----------

/** Tasks already told that their repository is being cloned. */
const announced = new Set<number>();

function launch(agent: AgentConfig, taskId: number, kind: board.Run["kind"], wakeMsg?: board.Message) {
  const engine = ENGINE_DEFS[agent.engine];
  let workdir: string;
  try {
    workdir = prepareWorkdir(board.getTask(taskId) as board.Task);
  } catch (e) {
    const msg = (e as Error).message;
    // the repository is still being cloned: the task goes back, without an attempt, and is said so once
    if (e instanceof MirrorPending) {
      if (kind !== "mention") board.releaseTask(taskId, agent.name, announced.has(taskId) ? null : msg);
      else board.addMessage(taskId, "system", `cannot wake ${agent.name} yet: ${msg}; mention it again then`);
      announced.add(taskId);
      return;
    }
    if (kind !== "mention") board.releaseTask(taskId, agent.name, `cannot prepare workdir: ${msg}`, { countAttempt: true, maxAttempts: 1 });
    else board.addMessage(taskId, "system", `cannot wake ${agent.name}: ${msg}`);
    return;
  }
  // a repository that would undo the engine's isolation gets no run on it, rather than a weaker one
  const blockers = engine.blockers?.(workdir) ?? [];
  if (blockers.length) {
    const msg = `cannot run ${agent.name} on ${engine.label} here: the repository has ${blockers.join(", ")}, which ${engine.label} would load outside its sandbox`;
    if (kind !== "mention") board.releaseTask(taskId, agent.name, msg, { countAttempt: true, maxAttempts: 1 });
    else board.addMessage(taskId, "system", msg);
    return;
  }
  const session_id = randomUUID();
  ensureLogDir();
  const log_path = join(LOG_DIR, `task-${taskId}-${agent.name}-${Date.now()}.jsonl`);
  const run = board.createRun({ task_id: taskId, agent: agent.name, kind, workdir, log_path, session_id, engine: agent.engine });
  const token = issueRunToken({ agent: agent.name, role: agent.role, run_id: run.id });
  const prompt = buildPrompt(kind, agent, taskId, workdir, wakeMsg);
  // the engine's command, and the files it needs for this run only (its home, its MCP config), removed when it ends
  const cmd = engine.prepare(agent, prompt, { runId: run.id, workdir, url: `http://127.0.0.1:${port}/mcp`, token, sessionId: session_id });

  // what the run must not change in the repository (guard.ts): checked, and put back, when it ends
  const snap = snapshotRepo(workdir);
  // whether the run commits: then its agent is one of the task's authors, whatever kind of run it was (db.workedOn)
  const headBefore = branchHead(taskId);
  const env = { ...agentEnv(process.env, agent.engine), ...cmd.env };
  // its own process group, so stopping a run also stops what it started (test servers, shells)
  const proc = spawn(cmd.bin, cmd.args, {
    cwd: workdir,
    env,
    stdio: [cmd.stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  if (cmd.stdin != null && proc.stdin) {
    // an engine that exits before reading it is reported by its exit, not by a broken pipe
    proc.stdin.on("error", () => {});
    proc.stdin.end(cmd.stdin);
  }
  const out = createWriteStream(log_path, { flags: "a", mode: 0o600 });
  if (cmd.start) {
    out.write(`${JSON.stringify(cmd.start)}\n`);
    board.emitLive("run.output", { run_id: run.id, task_id: taskId, ...parseLine(JSON.stringify(cmd.start))! });
  }
  const l: Live = { run, proc, agent, timers: [] };
  live.set(run.id, l);
  board.updateRun(run.id, { pid: proc.pid ?? null });
  board.setAgentStatus(agent.name, "working", taskId);

  let buf = "";
  const track: RunTrack = { cost: null, summary: null, text: "", setSession: (id) => board.updateRun(run.id, { session_id: id }) };
  let stopped = false;
  let tokens: { in: number; out: number } | null = null;
  const stopFor = (why: string) => {
    stopped = true;
    track.summary = why;
    l.endReason = "failed";
    stopRun(l);
  };
  proc.stdout!.on("data", (chunk: Buffer) => {
    out.write(chunk);
    buf += chunk.toString();
    // a line that never ends is not a log line: drop it rather than hold the whole output in memory
    if (buf.length > 4 * 1024 * 1024 && buf.indexOf("\n") < 0) buf = "";
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const j = JSON.parse(line);
        const used = usageOf(agent.engine, j);
        if (used) {
          tokens = used.mode === "add" && tokens ? { in: tokens.in + used.in, out: tokens.out + used.out } : { in: used.in, out: used.out };
          // stored as they come, so today's total (and the limit) sees a run in progress
          board.updateRun(run.id, { tokens_in: tokens.in, tokens_out: tokens.out });
          const over = engine.limitsMidRun && !stopped ? tokenLimitReached(agent.engine) : null;
          if (over) stopFor(`stopped: ${agent.engine} used ${over.used} tokens today, its daily limit is ${over.limit}`);
        }
        if (j?.type === "result") {
          track.cost = typeof j.total_cost_usd === "number" ? j.total_cost_usd : null;
          track.summary = String(j.result ?? j.subtype ?? "").slice(0, 2000);
        }
        if (!stopped) {
          const why = engine.observe?.(j, track, agent);
          if (why) stopFor(why);
        }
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
      stopRun(l);
    }, agent.timeout_min * 60_000),
  );

  const finish = (code: number | null, err?: Error) => {
    if (!live.has(run.id)) return;
    live.delete(run.id);
    for (const t of l.timers) clearTimeout(t);
    // whatever the run left behind in its process group goes with it
    signalRun(proc, "SIGKILL");
    revokeRunToken(token);
    for (const p of cmd.cleanup) rmSync(p, { recursive: true, force: true });
    if (snap) {
      try {
        const keep = join(LOG_DIR, `run-${run.id}-tampered`);
        // another task's branch is the board's to move while that task has a run, or had one during this one
        const busyRef = (ref: string) => {
          const root = /^refs\/heads\/board\/task-(\d+)$/.exec(ref)?.[1];
          return (
            !root ||
            board
              .listRuns()
              .some((r) => r.id !== run.id && !!r.workdir?.endsWith(`-task-${root}`) && (r.status === "running" || r.started_at >= run.started_at))
          );
        };
        const changed = [...restoreRepo(snap, keep, busyRef), ...repinWorktree(workdir)];
        if (branchHead(taskId) !== headBefore) board.updateRun(run.id, { moved: 1 });
        if (changed.length)
          board.addMessage(
            taskId,
            "system",
            `@human ${agent.name}'s run #${run.id} changed ${changed.map((p) => `\`${p}\``).join(", ")}: git's config and hooks and the worktree's .claude/, .gemini/, .opencode/, Copilot's .github/ settings, .cursor/ and .mcp.json are off limits to agents, so the board put them back. What the run wrote is in ${keep}.`,
          );
      } catch (e) {
        console.error("[runner] checking run", run.id, e);
      }
    }
    out.end();
    const status: board.Run["status"] = l.endReason ?? (code === 0 ? "done" : "failed");
    try {
      board.updateRun(run.id, {
        status,
        exit_code: code,
        cost_usd: track.cost,
        summary: err ? `spawn error: ${err.message}` : track.summary,
      });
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
  // "close" comes after stdout is drained, so the result line (and its cost) is never lost.
  // Once claude itself exits, end its process group so nothing it started keeps the pipes open.
  proc.on("exit", () => signalRun(proc, "SIGKILL"));
  proc.on("close", (code) => finish(code));
}

/** SIGTERM to the run's process group, then SIGKILL if it is still there after the grace period. */
function stopRun(l: Live) {
  signalRun(l.proc, "SIGTERM");
  l.timers.push(
    setTimeout(() => {
      if (l.proc.exitCode == null && l.proc.signalCode == null) signalRun(l.proc, "SIGKILL");
    }, KILL_GRACE_MS),
  );
}

export function killRun(runId: number) {
  const l = live.get(runId);
  if (!l) throw new board.BoardError(`run ${runId} is not running`, 404);
  l.endReason = "killed";
  stopRun(l);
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
      // an engine past its daily token limit starts nothing until tomorrow; the other engines go on
      const over = tokenLimitReached(agent.engine);
      if (over) {
        if (Date.now() - (lastTokenWarn.get(agent.engine) ?? 0) > 10 * 60_000) {
          lastTokenWarn.set(agent.engine, Date.now());
          board.emit("runner.token_limit_reached", "system", null, { engine: agent.engine, used: over.used, limit: over.limit });
        }
        continue;
      }

      // 1) someone mentioned this agent
      const w = board.nextWakeup(agent.name);
      if (w && mentionRunsLastHour(agent.name) >= MAX_MENTION_RUNS_PER_HOUR) {
        // leave the wakeup for later; say so once an hour, and let the agent take other work meanwhile
        if (Date.now() - (lastMentionWarn.get(agent.name) ?? 0) > 60 * 60_000) {
          lastMentionWarn.set(agent.name, Date.now());
          board.addMessage(
            w.task_id,
            "system",
            `@human ${agent.name} has answered ${MAX_MENTION_RUNS_PER_HOUR} mentions in the last hour; it will answer this one later (rate limit).`,
          );
        }
      } else if (w) {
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
      const task = board.claimTask(agent.name, {
        role: agent.role,
        from: agent.picks,
        unassigned: agent.unassigned,
        findings: findingsScope(agent, agents),
        security_reviewer: agent.picks === "review" && agent.scope === "findings",
      });
      if (task && agent.picks === "review") startReview(task.id);
      if (task) launch(agent, task.id, agent.picks === "review" ? "review" : "work");
    }
    // mentions of unknown names (e.g. @human) just stay in their inbox
  } catch (e) {
    console.error("[runner]", e);
  } finally {
    ticking = false;
  }
}

/** A task reaching review pushes its tree's branch and opens the pull request, when the board does that. */
function onTaskUpdated(taskId: number, { before, after }: { before: board.Task; after: board.Task }) {
  if (after.status !== "review" || before.status === "review") return;
  try {
    checkGate(taskId);
  } catch (e) {
    console.error("[gate]", e);
  }
  if (getSettings().pull_requests === "off") return;
  try {
    // a finished task's pull request, or one being merged, changes only by the person's hand
    const root = rootOf(taskId);
    if (root.id !== taskId && (root.status === "done" || root.merge_state)) return;
    syncPr(root.id).catch((e) => console.error("[github]", e));
  } catch {}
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
    if (ev.type === "task.updated" && ev.task_id) onTaskUpdated(ev.task_id, ev.payload as { before: board.Task; after: board.Task });
  });
  setInterval(() => {
    getAgents();
    tick();
  }, 5_000);
  // approved merges wait for their pull request's checks; look again every 30 seconds
  setInterval(() => void processMerges().catch((e) => console.error("[github]", e)), 30_000);
  // Stop every run before exiting: they are in their own process groups, so they would outlive the server.
  const stop = () => {
    killAll();
    const started = Date.now();
    const wait = setInterval(() => {
      if (live.size === 0 || Date.now() - started > KILL_GRACE_MS + 1_000) {
        clearInterval(wait);
        for (const l of live.values()) signalRun(l.proc, "SIGKILL");
        process.exit(0);
      }
    }, 100);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(
    `[runner] ${agents.length} agents: ${agents.map((a) => a.name).join(", ") || "(none)"} · ${getSettings().enabled ? "ENABLED" : "paused (enable it from the UI)"}`,
  );
}
