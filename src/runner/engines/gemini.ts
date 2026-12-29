import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../agents.ts";
import { clip, DB_PATH, LOG_DIR, type LogLine, riskySettings, str, TOKEN_PATH, toolInput, withRolePrompt } from "../shared.ts";
import type { EngineDef, Usage } from "./types.ts";

/** The agent's permission mode as Gemini CLI's approval mode. yolo is never used, like bypassPermissions. */
export const GEMINI_APPROVAL: Record<string, string> = { default: "default", acceptEdits: "auto_edit", plan: "plan" };

const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toml = (v: unknown) => JSON.stringify(v);

/**
 * The run's Gemini CLI policy (TOML, loaded with --policy at the user tier): the board's MCP tools allowed, the agent's
 * allowed tools translated, and the same denials as DENIED_TOOLS at the highest priority. In headless mode anything a
 * policy would ask about is denied, so what is not allowed here (or by the approval mode) does not run.
 */
export function geminiPolicy(agent: Pick<AgentConfig, "allowed_tools">, tokenFile: string, logDir: string): string {
  const rules: Record<string, unknown>[] = [
    { toolName: "*", mcpName: "board", decision: "allow", priority: 900 },
    {
      toolName: "run_shell_command",
      commandPrefix: ["git config", "git -c", "git -C", "git push", "git merge", "gh", "glab"],
      decision: "deny",
      priority: 999,
      denyMessage: "Not for agents: git configuration, pushing, merging, GitHub and GitLab are the board's job.",
    },
    // `git log/diff/show --output=<file>` writes any file, .git/config included
    {
      toolName: "run_shell_command",
      commandRegex: "git\\s.*--output",
      decision: "deny",
      priority: 999,
      denyMessage: "git --output is not for agents.",
    },
    {
      toolName: ["write_file", "replace"],
      argsPattern: '"file_path":"[^"]*\\.(?:claude|gemini)/',
      decision: "deny",
      priority: 999,
      denyMessage: ".claude/ and .gemini/ hold settings the next run would load: not for agents.",
    },
    {
      toolName: ["read_file", "read_many_files", "grep_search", "glob", "list_directory"],
      argsPattern: `${regexEscape(tokenFile)}|${regexEscape(logDir)}|${regexEscape(DB_PATH)}`,
      decision: "deny",
      priority: 999,
      denyMessage: "The board token and run logs are not for agents.",
    },
  ];
  // what the agent may do without asking, as in Claude Code's allowed tools; never in plan mode, which only reads
  const modes = ["default", "autoEdit"];
  for (const t of agent.allowed_tools) {
    const m = /^(\w+)(?:\((.*)\))?$/.exec(t);
    if (!m) continue;
    const [, name, rule] = m;
    if (name === "Bash") {
      const cmd = (rule ?? "").replace(/:?\*$/, "").trim();
      if (!rule || !cmd) rules.push({ toolName: "run_shell_command", decision: "allow", priority: 500, modes });
      else if (cmd.includes("*"))
        rules.push({
          toolName: "run_shell_command",
          commandRegex: cmd.split("*").map(regexEscape).join(".*"),
          decision: "allow",
          priority: 500,
          modes,
        });
      else rules.push({ toolName: "run_shell_command", commandPrefix: cmd, decision: "allow", priority: 500, modes });
    } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name))
      rules.push({ toolName: ["write_file", "replace"], decision: "allow", priority: 500, modes });
    else if (name === "WebFetch") rules.push({ toolName: "web_fetch", decision: "allow", priority: 500, modes });
    else if (name === "WebSearch") rules.push({ toolName: "google_web_search", decision: "allow", priority: 500, modes });
    // Read, Glob, Grep and LS: Gemini CLI allows its read tools already
  }
  return rules
    .map(
      (r) =>
        `[[rule]]\n${Object.entries(r)
          .map(([k, v]) => `${k} = ${toml(v)}`)
          .join("\n")}\n`,
    )
    .join("\n");
}

/** Gemini CLI's own files a run may use: the person's login, nothing else from their ~/.gemini. */
const GEMINI_LOGIN_FILES = ["oauth_creds.json", "google_accounts.json", "installation_id"];

/**
 * A home of its own for one Gemini run (GEMINI_CLI_HOME): settings with the board as the only MCP server and no
 * hooks, and links to the person's login files, so none of their own setup (MCP servers, extensions, policies, hooks)
 * reaches the agent. Settings in a system file would be simpler, but Gemini CLI ignores one that root does not own.
 */
export function geminiHome(dir: string, url: string, token: string, userHome = process.env.GEMINI_CLI_HOME || homedir()) {
  const own = join(dir, ".gemini");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const user = join(userHome, ".gemini");
  let theirs: any = {};
  try {
    theirs = JSON.parse(readFileSync(join(user, "settings.json"), "utf8"));
  } catch {}
  const settings: Record<string, unknown> = {
    mcpServers: { board: { httpUrl: url, headers: { Authorization: `Bearer ${token}` }, trust: true } },
    mcp: { allowed: ["board"] },
    hooksConfig: { enabled: false },
  };
  // how they sign in, and whether they share usage statistics: theirs to decide, so kept
  const auth = theirs?.security?.auth?.selectedType;
  if (typeof auth === "string") settings.security = { auth: { selectedType: auth } };
  const stats = theirs?.privacy?.usageStatisticsEnabled;
  if (typeof stats === "boolean") settings.privacy = { usageStatisticsEnabled: stats };
  writeFileSync(join(own, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  for (const f of GEMINI_LOGIN_FILES)
    if (existsSync(join(user, f)))
      try {
        symlinkSync(join(user, f), join(own, f));
      } catch {}
  return dir;
}

/** `gemini -p`, in its own home (geminiHome) with the run's policy (geminiPolicy). */
export function geminiCommand(agent: AgentConfig, prompt: string, policyFile: string) {
  const approval = GEMINI_APPROVAL[agent.permission_mode] ?? "default";
  const args = [
    // one argument with =, so a prompt starting with "-" is never read as an option
    `--prompt=${withRolePrompt(agent.prompt, prompt)}`,
    "--output-format",
    "stream-json",
    "--approval-mode",
    approval,
    "--policy",
    policyFile,
    "--allowed-mcp-server-names",
    "board",
  ];
  if (agent.model) args.push("--model", agent.model);
  return { bin: "gemini", args, approval };
}

/** Gemini CLI `--output-format stream-json` events. Returns undefined for lines that are not Gemini events. */
export function parseGemini(j: any): LogLine | null | undefined {
  switch (j.type) {
    case "board.start":
      if (j.engine !== "gemini") return undefined;
      return { kind: "init", text: `gemini · model ${j.model ?? "default"} · approval mode ${j.approval_mode}` };
    case "init":
      return { kind: "init", text: `session ${j.session_id} · model ${j.model}` };
    case "message":
      return j.role === "assistant" && str(j.content).trim() ? { kind: "text", text: str(j.content).trim() } : null;
    case "tool_use": {
      const name = str(j.tool_name);
      if (name === "run_shell_command") return { kind: "tool", text: `$ ${clip(str(j.parameters?.command))}` };
      return { kind: "tool", text: `${name.replace(/^mcp_board_/, "board.")} ${toolInput(name, j.parameters)}` };
    }
    case "tool_result":
      return j.status === "error" ? { kind: "error", text: clip(str(j.error?.message) || str(j.output) || "tool failed", 500) } : null;
    case "error":
      if (!("severity" in j)) return undefined;
      return { kind: j.severity === "error" ? "error" : "stderr", text: clip(str(j.message), 500) };
    case "result": {
      // claude's result has a subtype; gemini's a status and its token counts
      if ("subtype" in j || !("status" in j)) return undefined;
      const s = j.stats ?? {};
      const tokens = `${s.input_tokens ?? "?"} tokens in, ${s.output_tokens ?? "?"} out${s.tool_calls != null ? ` · ${s.tool_calls} tool calls` : ""}`;
      return j.status === "success"
        ? { kind: "result", text: `completed · ${tokens}` }
        : { kind: "error", text: `failed: ${clip(str(j.error?.message), 500)} · ${tokens}` };
    }
  }
  return undefined;
}

export function geminiUsage(j: any): Usage | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  // gemini's input_tokens include the cached part too
  if (j?.type === "result" && "status" in j && j.stats) return { mode: "set", in: n(j.stats.input_tokens), out: n(j.stats.output_tokens) };
  return null;
}

export const gemini: EngineDef = {
  label: "Gemini CLI",
  /** What gemini needs on top: its own settings (GEMINI_API_KEY, GEMINI_MODEL…) and Google Cloud's (Vertex AI, ADC). */
  envPrefixes: ["GEMINI_", "GOOGLE_"],
  // the workspace is trusted (below), so Gemini CLI loads its .gemini/settings.json: one that runs commands gets no run
  blockers: (workdir) =>
    riskySettings(workdir, ".gemini/settings.json", [
      "hooks",
      "hooksConfig",
      "mcpServers",
      "tools.discoveryCommand",
      "tools.callCommand",
      "tools.sandbox",
      "policyPaths",
      "advanced.bugCommand",
    ]),
  // a home and a policy of its own for this run, removed when it ends
  prepare(agent, prompt, ctx) {
    const dir = join(LOG_DIR, `gemini-run-${ctx.runId}`);
    geminiHome(dir, ctx.url, ctx.token);
    const policyFile = join(dir, "policy.toml");
    writeFileSync(policyFile, geminiPolicy(agent, TOKEN_PATH, LOG_DIR), { mode: 0o600 });
    const cmd = geminiCommand(agent, prompt, policyFile);
    return {
      bin: cmd.bin,
      args: cmd.args,
      // the worktree is the board's, so trusted: without it Gemini CLI would not connect to the board in headless mode
      env: { GEMINI_CLI_HOME: dir, GEMINI_CLI_TRUST_WORKSPACE: "true" },
      start: { type: "board.start", engine: "gemini", model: agent.model ?? null, approval_mode: cmd.approval },
      cleanup: [dir],
    };
  },
  parse: parseGemini,
  usage: geminiUsage,
  // gemini, like codex, reports tokens and no cost: the summary is its last answer
  observe(j, t) {
    if (j.type === "init" && j.session_id) t.setSession(String(j.session_id));
    if (j.type === "tool_use") t.text = "";
    if (j.type === "message" && j.role === "assistant" && typeof j.content === "string") t.text = (t.text + j.content).slice(-4000);
    if (j.type === "result") {
      t.cost = null;
      t.summary = j.status === "success" ? t.text.trim().slice(0, 2000) : `failed: ${String(j.error?.message ?? "").slice(0, 1990)}`;
    }
  },
};
