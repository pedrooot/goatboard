import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentConfig } from "../../agents.ts";
import { clip, commitDirs, DB_PATH, LOG_DIR, type LogLine, str, TOKEN_PATH, toolInput, withRolePrompt } from "../shared.ts";
import type { EngineDef, Usage } from "./types.ts";

/** The board's MCP tools, by name: Cursor approves each MCP tool on its own. */
export const BOARD_TOOLS = [
  "whoami",
  "list_tasks",
  "get_task",
  "claim_task",
  "update_task",
  "comment",
  "create_task",
  "merge_task",
  "heartbeat",
  "inbox",
  "list_findings",
  "import_findings",
  "finding_metrics",
  "list_agents",
];

/** What engines load from a repository as settings and hooks: never written by a Cursor run. */
const SETTINGS_PATHS = [".claude", ".cursor", ".gemini", ".opencode", ".github/copilot", ".github/hooks"];

/**
 * The run's Cursor CLI configuration (cli-config.json). Cursor runs every shell command in its sandbox, with no
 * network and writes only in the workspace; nothing is allowed outside it, so in `-p`, where nobody is there to
 * approve, a command that needs more is rejected. Allowed: the board's MCP tools; writing files unless the agent only
 * plans; web fetches if the agent has WebFetch. Denied, whatever else: gh, reading the board token and the run logs,
 * and writing the engines' settings.
 */
export function cursorConfig(agent: Pick<AgentConfig, "allowed_tools" | "permission_mode">, tokenFile: string, logDir: string) {
  const plan = agent.permission_mode === "plan";
  const tools = plan ? [] : agent.allowed_tools;
  const edits = !plan && (agent.permission_mode === "acceptEdits" || tools.some((t) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t)));
  const allow = ["Mcp(board:*)", ...BOARD_TOOLS.map((t) => `Mcp(board:${t})`)];
  if (edits) allow.push("Write(**)");
  if (tools.some((t) => t === "WebFetch" || t === "WebSearch")) allow.push("WebFetch(*)");
  const deny = [
    "Shell(gh)",
    "Shell(glab)",
    `Read(${tokenFile})`,
    `Read(${logDir}/**)`,
    `Read(${DB_PATH}*)`,
    ...SETTINGS_PATHS.flatMap((p) => [`Write(${p}/**)`, `Write(**/${p}/**)`]),
    "Write(.mcp.json)",
    "Write(.github/mcp.json)",
  ];
  return {
    version: 1,
    editor: { vimMode: false },
    permissions: { allow, deny },
    approvalMode: "allowlist",
    sandbox: { mode: "enabled", networkAccess: "user_config_only", networkAllowlist: [] },
    edits,
  };
}

/**
 * Files in a repository that would undo a Cursor run's isolation: MCP servers (`--approve-mcps` would approve them),
 * a sandbox.json that loosens the sandbox, and hooks, which Cursor runs outside its sandbox, including Claude Code's.
 * The board runs no Cursor agent in such a repository.
 */
export function cursorBlockers(workdir: string): string[] {
  const found = [".cursor/mcp.json", ".cursor/sandbox.json", ".cursor/hooks.json"].filter((f) => existsSync(join(workdir, f)));
  for (const f of [".claude/settings.json", ".claude/settings.local.json"]) {
    try {
      const s = JSON.parse(readFileSync(join(workdir, f), "utf8"));
      if (s && typeof s === "object" && s.hooks && Object.keys(s.hooks).length) found.push(`${f} (hooks)`);
    } catch {}
  }
  return found;
}

/**
 * A home of its own for this run (HOME, CURSOR_CONFIG_DIR, CURSOR_DATA_DIR): Cursor reads the person's MCP servers,
 * hooks, rules and Claude Code settings from their home, so none of them are loaded. Its `.cursor/` has the board's MCP
 * server, with the run's token, and the run's permissions; both readable only by the person. The person's git
 * configuration is linked in, so commits keep their name. Their login is in the system's credential store.
 */
export function cursorHome(dir: string, url: string, token: string, config: object, userHome = homedir()) {
  const cursor = join(dir, ".cursor");
  mkdirSync(cursor, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const server = { url, headers: { Authorization: `Bearer ${token}` } };
  writeFileSync(join(cursor, "mcp.json"), `${JSON.stringify({ mcpServers: { board: server } }, null, 2)}\n`, { mode: 0o600 });
  const { edits: _, ...cli } = config as { edits?: boolean };
  writeFileSync(join(cursor, "cli-config.json"), `${JSON.stringify(cli, null, 2)}\n`, { mode: 0o600 });
  for (const p of [".gitconfig", join(".config", "git")]) {
    const theirs = join(userHome, p);
    if (!existsSync(theirs)) continue;
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    try {
      symlinkSync(theirs, join(dir, p));
    } catch {}
  }
  return cursor;
}

/**
 * `cursor-agent -p`: stream-json events, the workspace trusted (it is the board's worktree; without it Cursor will not
 * start in -p) and the board's MCP server approved, no project cli.json, its sandbox on, no codebase indexing (which
 * uploads the code), and plan mode for planners. Never --force or --yolo. A worktree's commits go to the main
 * repository's .git: only the parts a commit needs are added, as extra workspace roots.
 */
export function cursorCommand(agent: AgentConfig, prompt: string, gitDirs: string[]) {
  const plan = agent.permission_mode === "plan";
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--trust",
    "--approve-mcps",
    "--disable-project-configs",
    "--sandbox",
    "enabled",
    "--disable-indexing",
    "--disable-auto-update",
  ];
  if (plan) args.push("--mode", "plan");
  else for (const d of gitDirs) args.push("--add-dir", d);
  if (agent.model) args.push("--model", agent.model);
  // the role prompt goes first; after --, so it is never read as an option
  args.push("--", withRolePrompt(agent.prompt, prompt));
  return {
    bin: "cursor-agent",
    args,
    start: { type: "board.start", engine: "cursor", model: agent.model ?? null, mode: plan ? "plan" : "agent" },
  };
}

/** A Cursor tool call's kind and value, in either JSON form of its oneof: { tool: { case, value } } or { shellToolCall: … }. */
function cursorTool(tc: any): { kind: string; value: any } {
  if (tc?.tool?.case) return { kind: str(tc.tool.case), value: tc.tool.value ?? {} };
  const kind = Object.keys(tc ?? {}).find((k) => k.endsWith("ToolCall")) ?? "";
  return { kind, value: (kind && tc[kind]) || {} };
}
/** A oneof result ({ case, value } or { error: … }) as its case and value. */
function oneof(r: any): { kind: string; value: any } {
  if (!r || typeof r !== "object") return { kind: "", value: {} };
  if (r.case) return { kind: str(r.case), value: r.value ?? {} };
  const kind = Object.keys(r)[0] ?? "";
  return { kind, value: r[kind] ?? {} };
}

/**
 * Cursor CLI `--output-format stream-json` events. Most are Claude Code's own (system init, assistant, result), which
 * the Claude parser reads; this reads what is Cursor's: tool calls, thinking, and a result with token usage instead of
 * cost. Returns undefined for lines that are not Cursor's.
 */
export function parseCursor(j: any): LogLine | null | undefined {
  if (j.type === "board.start") {
    if (j.engine !== "cursor") return undefined;
    return { kind: "init", text: `cursor · model ${j.model ?? "default"} · ${j.mode}` };
  }
  if (j.type === "thinking") return null;
  if (j.type === "tool_call") {
    const { kind, value } = cursorTool(j.tool_call);
    const args = value.args ?? {};
    if (j.subtype === "completed") {
      const r = oneof(value.result);
      if (r.kind === "error" || r.kind === "rejected" || r.kind === "permissionDenied")
        return { kind: "error", text: clip(str(r.value.error) || str(r.value.reason) || str(r.value.message) || `${kind} ${r.kind}`, 500) };
      return null;
    }
    if (kind === "shellToolCall") return { kind: "tool", text: `$ ${clip(str(args.command))}` };
    if (kind === "mcpToolCall")
      return {
        kind: "tool",
        text: `${str(args.providerIdentifier) || "mcp"}.${str(args.toolName) || str(args.name)} ${toolInput(str(args.toolName) || str(args.name), args.args)}`,
      };
    const name = kind.replace(/ToolCall$/, "");
    const path = str(args.path);
    return { kind: "tool", text: path ? `${name} ${path}` : `${name} ${clip(JSON.stringify(args))}` };
  }
  if (j.type === "result" && "request_id" in j && !("num_turns" in j)) {
    const u = cursorUsage(j);
    const used = u ? ` · ${u.in + u.out} tokens` : "";
    return { kind: j.is_error ? "error" : "result", text: `${str(j.subtype)}${used}\n${str(j.result)}`.trim() };
  }
  return undefined;
}

export function cursorUsage(j: any): Usage | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  // cursor's inputTokens leave out the cached ones, which it reports apart
  if (j?.type === "result" && j.usage) {
    const u = j.usage;
    return { mode: "set", in: n(u.inputTokens) + n(u.cacheReadTokens) + n(u.cacheWriteTokens), out: n(u.outputTokens) };
  }
  return null;
}

export const cursor: EngineDef = {
  label: "Cursor",
  /** What cursor-agent needs on top: an API key, if the person uses one instead of `cursor-agent login`. */
  envPrefixes: ["CURSOR_API_KEY"],
  // a repository that would undo a Cursor run's isolation gets no Cursor run, rather than a weaker one
  blockers: cursorBlockers,
  // a home of its own for this run, removed when it ends
  prepare(agent, prompt, ctx) {
    const dir = join(LOG_DIR, `cursor-run-${ctx.runId}`);
    cursorHome(dir, ctx.url, ctx.token, cursorConfig(agent, TOKEN_PATH, LOG_DIR));
    const cmd = cursorCommand(agent, prompt, commitDirs(ctx.workdir));
    return {
      bin: cmd.bin,
      args: cmd.args,
      env: { HOME: dir, CURSOR_CONFIG_DIR: join(dir, ".cursor"), CURSOR_DATA_DIR: join(dir, ".cursor") },
      start: cmd.start,
      cleanup: [dir],
    };
  },
  parse: parseCursor,
  usage: cursorUsage,
  // cursor reports tokens, not cost; its result is otherwise Claude Code's, read by the runner
  observe(j, t) {
    if (j.type === "system" && j.subtype === "init" && j.session_id) t.setSession(String(j.session_id));
    if (j.type === "result") t.cost = null;
  },
};
