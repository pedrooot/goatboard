import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentConfig, TOOL_PATTERN } from "../../agents.ts";
import { DB_PATH, ensureLogDir, LOG_DIR, type LogLine, riskySettings, str, TOKEN_PATH, toolInput } from "../shared.ts";
import type { EngineDef, Usage } from "./types.ts";

/**
 * Tools no agent gets, whatever its allowed tools say. `git config`, `git -c` and `git -C <dir> config` can set hooks,
 * fsmonitor or aliases that run commands, in the repository's shared config; `.claude/` holds the
 * settings (hooks, permissions) that the next run in the same worktree would load. Pushing and GitHub are the
 * board's job (github.ts), done with the person's credentials and its own checks, never an agent's.
 */
export const DENIED_TOOLS = [
  "Bash(git config*)",
  "Bash(git -c*)",
  "Bash(git -C*)",
  "Bash(git push*)",
  "Bash(git merge*)",
  // `git log/diff/show --output=<file>` writes any file, .git/config included (guard.ts puts such changes back)
  "Bash(git *--output*)",
  "Bash(gh *)",
  "Bash(glab *)",
  "Edit(.claude/**)",
  "Write(.claude/**)",
  "Edit(.cursor/**)",
  "Write(.cursor/**)",
  // the board token is the person's key to the board; logs hold other runs' tokens and transcripts
  `Read(/${TOKEN_PATH})`,
  `Read(/${LOG_DIR}/**)`,
  `Read(/${DB_PATH}*)`,
];

/**
 * A run loads the repository's .claude/settings.json and settings.local.json (--setting-sources project,local). These
 * keys there would run commands with the person's rights or widen what the run may do, whatever the agent file says,
 * so a repository that sets them gets no Claude Code run, rather than one that obeys the repository.
 */
const CLAUDE_RISKY = [
  "hooks",
  "permissions.allow",
  "permissions.defaultMode",
  "permissions.additionalDirectories",
  "env",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
  "statusLine",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
];
export const claudeBlockers = (workdir: string) =>
  [".claude/settings.json", ".claude/settings.local.json"].flatMap((f) => riskySettings(workdir, f, CLAUDE_RISKY));

/** The run's MCP config: the board's URL and a token that makes this run its agent, and nothing else. */
function mcpConfigFor(runId: number, url: string, token: string) {
  ensureLogDir();
  const file = join(LOG_DIR, `mcp-run-${runId}.json`);
  const server = { type: "http", url, headers: { Authorization: `Bearer ${token}` } };
  writeFileSync(file, JSON.stringify({ mcpServers: { board: server } }, null, 2), { mode: 0o600 });
  return file;
}

/** `claude -p`, isolated from the person's own Claude Code setup. */
export function claudeCommand(agent: AgentConfig, prompt: string, session_id: string, mcpConfig: string) {
  // the prompt on stdin (Launch.stdin): `claude -p` without one reads it from there
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    session_id,
    "--mcp-config",
    mcpConfig,
    // isolate the agent from the person's own Claude Code setup: only the board's MCP server, no user settings
    // (plugins and hooks enabled there), no skills or slash commands. The repository's own settings still apply.
    "--strict-mcp-config",
    "--setting-sources",
    "project,local",
    "--disable-slash-commands",
    "--permission-mode",
    agent.permission_mode,
    // agents.ts already checks the tools; filtering again keeps anything shaped like a flag out of argv
    "--allowedTools",
    ...new Set(["mcp__board", ...agent.allowed_tools.filter((t) => TOOL_PATTERN.test(t))]),
    "--disallowedTools",
    ...DENIED_TOOLS,
  ];
  if (agent.prompt) args.push("--append-system-prompt", agent.prompt);
  if (agent.model) args.push("--model", agent.model);
  if (agent.max_budget_usd) args.push("--max-budget-usd", String(agent.max_budget_usd));
  return { bin: "claude", args, stdin: prompt };
}

/**
 * Claude Code `--output-format stream-json` events. Read last, after every other engine's parser: Cursor's output is
 * mostly in this same format.
 */
export function parseClaude(j: any): LogLine | null {
  if (j.type === "system" && j.subtype === "init") return { kind: "init", text: `session ${j.session_id} · model ${j.model}` };
  if (j.type === "assistant") {
    const parts: string[] = [];
    for (const c of j.message?.content ?? []) {
      if (c?.type === "text" && str(c.text).trim()) parts.push(str(c.text).trim());
      if (c?.type === "tool_use") {
        return { kind: "tool", text: `${str(c.name).replace(/^mcp__board__/, "board.")} ${toolInput(str(c.name), c.input)}` };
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
    const cost = typeof j.total_cost_usd === "number" ? ` · $${j.total_cost_usd.toFixed(3)}` : "";
    return { kind: j.is_error ? "error" : "result", text: `${j.subtype}${cost} · ${j.num_turns ?? "?"} turns\n${j.result ?? ""}`.trim() };
  }
  return null;
}

export function claudeUsage(j: any): Usage | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  if (j?.type === "result" && j.usage) {
    const u = j.usage;
    return { mode: "set", in: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens), out: n(u.output_tokens) };
  }
  return null;
}

export const claude: EngineDef = {
  label: "Claude Code",
  envPrefixes: ["ANTHROPIC_"],
  blockers: claudeBlockers,
  prepare(agent, prompt, ctx) {
    const mcpConfig = mcpConfigFor(ctx.runId, ctx.url, ctx.token);
    return { ...claudeCommand(agent, prompt, ctx.sessionId, mcpConfig), cleanup: [mcpConfig] };
  },
  parse: parseClaude,
  usage: claudeUsage,
};
