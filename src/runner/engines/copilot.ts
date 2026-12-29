import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "../../agents.ts";
import { clip, commitDirs, LOG_DIR, type LogLine, str, toolInput, withRolePrompt } from "../shared.ts";
import type { EngineDef } from "./types.ts";

/** Files Copilot CLI loads from a repository as configuration (settings, hooks, MCP servers): off limits to agents. */
const COPILOT_SETTINGS = [".github/copilot", ".github/hooks", ".github/mcp.json", ".mcp.json"];

/**
 * The run's Copilot CLI permissions, as --allow-tool and --deny-tool lists. In `copilot -p` a tool that is not
 * allowed is denied, and a deny always wins over an allow. So: reading and the board's tools for every agent; writing
 * in the working directory unless the agent only plans; its allowed shell commands and web fetches; and the same
 * denials as DENIED_TOOLS (git config, push and merge, gh, the engines' settings). Copilot's `read` takes no path,
 * so the board token and the run logs are kept out by Copilot's own path check: they are outside the paths it may use
 * (the working directory, the temporary folder and the --add-dir folders).
 */
export function copilotPermissions(agent: Pick<AgentConfig, "allowed_tools" | "permission_mode">) {
  const plan = agent.permission_mode === "plan";
  const tools = plan ? [] : agent.allowed_tools;
  const edits = !plan && (agent.permission_mode === "acceptEdits" || tools.some((t) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t)));
  const allow = ["read", "board"];
  if (edits) allow.push("write");
  for (const t of tools) {
    const m = /^Bash(?:\((.*)\))?$/.exec(t);
    if (m) {
      // Bash(npm test*) and Bash(npm test:*) allow what starts with `npm test`; bare Bash allows every command
      const cmd = (m[1] ?? "").replace(/:?\*$/, "").trim();
      allow.push(cmd ? `shell(${cmd}:*)` : "shell");
    }
    if (t === "WebFetch" || t === "WebSearch") allow.push("url");
  }
  const deny = [
    // shell(x) is the exact command, shell(x:*) the command followed by anything
    ...["git config", "git -c", "git -C", "git push", "git merge", "gh", "glab"].flatMap((c) => [`shell(${c})`, `shell(${c}:*)`]),
    ...[".claude", ".cursor", ".gemini", ".opencode", ...COPILOT_SETTINGS].map((p) => `write(${p})`),
    // remembering things across sessions is not a board agent's job
    "memory",
  ];
  return { allow: [...new Set(allow)], deny, edits };
}

/**
 * A Copilot CLI home of its own for this run (COPILOT_HOME): no settings, MCP servers, hooks, skills, custom agents,
 * plugins or trusted folders of the person's, so a repository's own hooks and MCP servers are not loaded either. Its
 * settings turn every hook off; the board's MCP server is in a file of its own, with the run's token, readable only
 * by the person. The person's login is in the system's credential store, which this does not touch.
 */
export function copilotHome(dir: string, url: string, token: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "settings.json"), `${JSON.stringify({ disableAllHooks: true, askUser: false }, null, 2)}\n`, { mode: 0o600 });
  const mcp = join(dir, "board-mcp.json");
  const server = { type: "http", url, headers: { Authorization: `Bearer ${token}` }, tools: ["*"] };
  writeFileSync(mcp, `${JSON.stringify({ mcpServers: { board: server } }, null, 2)}\n`, { mode: 0o600 });
  return mcp;
}

/**
 * `copilot --prompt=…`: JSON events, no questions, none of GitHub's own MCP servers (they would act on the person's
 * repositories with their login), the board's MCP server, and the run's permissions. Never --allow-all, --yolo or
 * --allow-all-paths. A worktree's commits go to the main repository's .git: only the parts a commit needs are added.
 */
export function copilotCommand(agent: AgentConfig, prompt: string, mcpFile: string, gitDirs: string[]) {
  const p = copilotPermissions(agent);
  const args = [
    // one argument with =, so a prompt starting with "-" is never read as an option
    `--prompt=${withRolePrompt(agent.prompt, prompt)}`,
    "--output-format=json",
    "--no-ask-user",
    "--no-auto-update",
    "--disable-builtin-mcps",
    `--additional-mcp-config=@${mcpFile}`,
  ];
  // one comma-separated list each, as Copilot CLI documents them (agents' tools never contain commas)
  args.push(`--allow-tool=${p.allow.join(",")}`, `--deny-tool=${p.deny.join(",")}`);
  if (p.edits) for (const d of gitDirs) args.push(`--add-dir=${d}`);
  if (agent.model) args.push(`--model=${agent.model}`);
  return {
    bin: "copilot",
    args,
    start: { type: "board.start", engine: "copilot", model: agent.model ?? null, permission_mode: agent.permission_mode },
  };
}

/**
 * GitHub Copilot CLI `--output-format json` events: session events ({ type, data, id, parentId }) and a last
 * `result` with the session id and exit code. Returns undefined for lines that are not Copilot events.
 */
export function parseCopilot(j: any): LogLine | null | undefined {
  if (j.type === "board.start") {
    if (j.engine !== "copilot") return undefined;
    return { kind: "init", text: `copilot · model ${j.model ?? "default"} · ${j.permission_mode}` };
  }
  if (j.type === "result" && "sessionId" in j && "exitCode" in j) {
    const premium = j.usage?.premiumRequests;
    const used = typeof premium === "number" ? ` · ${premium} premium ${premium === 1 ? "request" : "requests"}` : "";
    return j.exitCode === 0 ? { kind: "result", text: `completed${used}` } : { kind: "error", text: `exit ${j.exitCode}${used}` };
  }
  if (typeof j.type !== "string" || !("parentId" in j) || typeof j.data !== "object" || j.data === null) return undefined;
  const d = j.data;
  switch (j.type) {
    case "session.start":
      return { kind: "init", text: `session ${str(d.sessionId) || str(j.id)}${d.selectedModel ? ` · model ${str(d.selectedModel)}` : ""}` };
    case "assistant.message":
      return str(d.content).trim() ? { kind: "text", text: str(d.content).trim() } : null;
    case "tool.execution_start": {
      const server = str(d.mcpServerName);
      if (server)
        return {
          kind: "tool",
          text: `${server}.${str(d.mcpToolName) || str(d.toolName)} ${toolInput(str(d.mcpToolName) || str(d.toolName), d.arguments)}`,
        };
      const name = str(d.toolName);
      if (name === "bash" || name === "shell") return { kind: "tool", text: `$ ${clip(str(d.arguments?.command))}` };
      return { kind: "tool", text: `${name} ${clip(JSON.stringify(d.arguments ?? {}))}` };
    }
    case "tool.execution_complete":
      return d.success === false ? { kind: "error", text: clip(str(d.error?.message) || "tool failed", 500) } : null;
    case "session.error":
      return { kind: "error", text: clip(str(d.message) || str(d.errorType) || "error", 500) };
    case "session.warning":
      return { kind: "stderr", text: clip(str(d.message), 500) };
  }
  return null;
}

export const copilot: EngineDef = {
  label: "Copilot CLI",
  /**
   * What copilot needs on top: a token of its own if the person uses one instead of `copilot login` (a fine-grained
   * token with only the Copilot Requests permission), and their GitHub host. Never GH_TOKEN or GITHUB_TOKEN, which
   * usually reach the person's repositories, nor the rest of COPILOT_* (COPILOT_ALLOW_ALL, COPILOT_HOME…).
   */
  envPrefixes: ["COPILOT_GITHUB_TOKEN", "COPILOT_GH_HOST", "GH_HOST"],
  // a home of its own for this run, removed when it ends
  prepare(agent, prompt, ctx) {
    const dir = join(LOG_DIR, `copilot-run-${ctx.runId}`);
    const mcp = copilotHome(dir, ctx.url, ctx.token);
    const cmd = copilotCommand(agent, prompt, mcp, commitDirs(ctx.workdir));
    return { bin: cmd.bin, args: cmd.args, env: { COPILOT_HOME: dir }, start: cmd.start, cleanup: [dir] };
  },
  parse: parseCopilot,
  // premium requests, never tokens
  usage: () => null,
  // copilot reports neither cost nor tokens (only premium requests): the summary is its last answer
  observe(j, t) {
    if (j.type === "assistant.message" && typeof j.data?.content === "string" && j.data.content.trim()) t.text = j.data.content.trim().slice(0, 2000);
    if (j.type === "session.error") t.text = `failed: ${String(j.data?.message ?? "").slice(0, 1990)}`;
    if (j.type === "result" && "exitCode" in j) {
      t.cost = null;
      t.summary = t.text || (j.exitCode === 0 ? "completed" : `failed: exit ${j.exitCode}`);
      if (typeof j.sessionId === "string") t.setSession(j.sessionId);
    }
  },
};
