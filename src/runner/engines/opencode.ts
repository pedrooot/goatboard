import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../agents.ts";
import { clip, DB_PATH, LOG_DIR, type LogLine, str, TOKEN_PATH, toolInput, withRolePrompt } from "../shared.ts";
import type { EngineDef, Usage } from "./types.ts";

/** Files OpenCode loads as configuration from a repository: off limits to agents, like .claude/ and .gemini/. */
const OPENCODE_SETTINGS = [".opencode/*", "*/.opencode/*", "opencode.json", "*/opencode.json", "opencode.jsonc", "*/opencode.jsonc"];

/**
 * The run's OpenCode permissions. OpenCode allows everything by default and, in `opencode run`, rejects what it
 * would ask about; the last rule that matches wins. So: everything denied, then what every agent may do (read and
 * search, the board's tools), the agent's own allowed tools, and last the same denials as DENIED_TOOLS.
 */
export function opencodePermission(agent: Pick<AgentConfig, "allowed_tools" | "permission_mode">, tokenFile: string, logDir: string) {
  const plan = agent.permission_mode === "plan";
  const tools = plan ? [] : agent.allowed_tools;
  const has = (name: string) => tools.some((t) => t === name || t.startsWith(`${name}(`));
  const edits = !plan && (agent.permission_mode === "acceptEdits" || tools.some((t) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t)));
  const bash: Record<string, string> = { "*": "deny" };
  for (const t of tools) {
    const m = /^Bash(?:\((.*)\))?$/.exec(t);
    if (!m) continue;
    const cmd = (m[1] ?? "").replace(/:?\*$/, "").trim();
    // Bash(npm test*) and Bash(npm test:*) allow what starts with `npm test`; bare Bash allows every command
    if (!cmd) bash["*"] = "allow";
    else bash[m[1].endsWith("*") ? `${cmd}*` : cmd] = "allow";
  }
  for (const c of ["git config*", "git -c*", "git -C*", "git push*", "git merge*", "git *--output*", "gh", "gh *", "glab", "glab *"])
    bash[c] = "deny";
  return {
    "*": "deny",
    read: {
      "*": "allow",
      "*.env": "deny",
      "*.env.*": "deny",
      "*.env.example": "allow",
      [tokenFile]: "deny",
      [`${logDir}/*`]: "deny",
      [`${DB_PATH}*`]: "deny",
    },
    glob: "allow",
    grep: "allow",
    list: "allow",
    lsp: "allow",
    todowrite: "allow",
    todoread: "allow",
    "board_*": "allow",
    edit: edits
      ? {
          "*": "allow",
          ".claude/*": "deny",
          "*/.claude/*": "deny",
          ".gemini/*": "deny",
          "*/.gemini/*": "deny",
          ...Object.fromEntries(OPENCODE_SETTINGS.map((p) => [p, "deny"])),
        }
      : "deny",
    bash,
    webfetch: has("WebFetch") ? "allow" : "deny",
    websearch: has("WebSearch") ? "allow" : "deny",
    // outside the working directory, subagents, skills, questions nobody is there to answer: never
    external_directory: "deny",
    task: "deny",
    skill: "deny",
    question: "deny",
    doom_loop: "deny",
  };
}

/** JSON with comments and trailing commas (opencode.jsonc) to JSON. */
export function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** From the person's own OpenCode configuration, only which providers and models they use: theirs to decide. */
const OPENCODE_KEPT = ["provider", "model", "small_model", "enabled_providers", "disabled_providers"];

/**
 * A configuration folder of its own for one OpenCode run (XDG_CONFIG_HOME): the board as the only MCP server, the
 * run's permissions, and the providers and models from the person's configuration, nothing else of it (MCP
 * servers, plugins, agents, commands, permissions). Their git configuration, which git also looks for there, is
 * linked in so commits keep their identity. With the repository's configuration off, OpenCode would not read its
 * AGENTS.md either: a copy, as it was when the run started, is put where OpenCode reads instructions for every project.
 */
export function opencodeHome(
  dir: string,
  url: string,
  token: string,
  permission: object,
  workdir?: string,
  userConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
) {
  const own = join(dir, "opencode");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const config: Record<string, unknown> = {};
  for (const name of ["opencode.json", "opencode.jsonc", "config.json"])
    try {
      const theirs = JSON.parse(stripJsonc(readFileSync(join(userConfig, "opencode", name), "utf8")));
      for (const k of OPENCODE_KEPT) if (theirs?.[k] !== undefined && config[k] === undefined) config[k] = theirs[k];
    } catch {}
  Object.assign(config, {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    mcp: { board: { type: "remote", url, headers: { Authorization: `Bearer ${token}` }, oauth: false, enabled: true } },
    permission,
  });
  writeFileSync(join(own, "opencode.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
  if (workdir)
    try {
      writeFileSync(join(own, "AGENTS.md"), readFileSync(join(workdir, "AGENTS.md")), { mode: 0o600 });
    } catch {}
  if (existsSync(join(userConfig, "git")))
    try {
      symlinkSync(join(userConfig, "git"), join(dir, "git"));
    } catch {}
  return dir;
}

/** The variables that keep a run to the board's configuration: no project config, plugins or Claude Code files. */
export const OPENCODE_RUN_ENV = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
};

/** `opencode run`, with the board's configuration (opencodeHome) and the prompt after `--`. */
export function opencodeCommand(agent: AgentConfig, prompt: string) {
  const args = ["run", "--format", "json"];
  if (agent.model) args.push("--model", agent.model);
  // after --, so a prompt starting with "-" is never read as an option
  args.push("--", withRolePrompt(agent.prompt, prompt));
  return { bin: "opencode", args, permission_mode: agent.permission_mode };
}

/** OpenCode `run --format json` events, which all carry a sessionID. Returns undefined for lines that are not. */
export function parseOpenCode(j: any): LogLine | null | undefined {
  if (j.type === "board.start") {
    if (j.engine !== "opencode") return undefined;
    return { kind: "init", text: `opencode · model ${j.model ?? "default"} · ${j.permission_mode}` };
  }
  if (typeof j.sessionID !== "string") return undefined;
  const p = j.part ?? {};
  switch (j.type) {
    case "text":
      return str(p.text).trim() ? { kind: "text", text: str(p.text).trim() } : null;
    case "tool_use": {
      const tool = str(p.tool);
      const what =
        tool === "bash" ? `$ ${clip(str(p.state?.input?.command))}` : `${tool.replace(/^board_/, "board.")} ${toolInput(tool, p.state?.input)}`;
      // a denial lists every permission rule after this sentence: the sentence is enough
      const error = str(p.state?.error).replace(/ Here are some of the relevant rules[\s\S]*/, "");
      return p.state?.status === "error" ? { kind: "error", text: clip(`${what} → ${error}`, 500) } : { kind: "tool", text: what };
    }
    case "step_finish": {
      // one per model call; the last one of the run is not "tool-calls"
      if (p.reason === "tool-calls") return null;
      const t = p.tokens ?? {};
      return { kind: "result", text: `${str(p.reason) || "done"} · ${t.input ?? "?"} tokens in, ${t.output ?? "?"} out` };
    }
    case "error":
      return { kind: "error", text: clip(str(j.error?.data?.message) || str(j.error?.name) || "error", 500) };
  }
  return null;
}

export function opencodeUsage(j: any): Usage | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  if (j?.type === "step_finish" && j.part?.tokens) {
    const t = j.part.tokens;
    return { mode: "add", in: n(t.input) + n(t.cache?.read) + n(t.cache?.write), out: n(t.output) + n(t.reasoning) };
  }
  return null;
}

export const opencode: EngineDef = {
  label: "OpenCode",
  /**
   * What opencode needs on top: the API keys of the providers it is most often used with. Its own login
   * (`opencode auth login`) is in its data folder and needs none. OPENCODE_* is not passed, so OPENCODE_CONFIG and
   * the like cannot add configuration behind the board's back; only OPENCODE_API_KEY is.
   */
  envPrefixes: [
    "ANTHROPIC_",
    "OPENCODE_API_KEY",
    "OPENAI_",
    "OPENROUTER_",
    "GEMINI_",
    "GOOGLE_GENERATIVE_AI_",
    "GROQ_",
    "MISTRAL_",
    "DEEPSEEK_",
    "XAI_",
  ],
  // a configuration folder of its own for this run, removed when it ends
  prepare(agent, prompt, ctx) {
    const dir = join(LOG_DIR, `opencode-run-${ctx.runId}`);
    opencodeHome(dir, ctx.url, ctx.token, opencodePermission(agent, TOKEN_PATH, LOG_DIR), ctx.workdir);
    const cmd = opencodeCommand(agent, prompt);
    return {
      bin: cmd.bin,
      args: cmd.args,
      env: { ...OPENCODE_RUN_ENV, XDG_CONFIG_HOME: dir },
      start: { type: "board.start", engine: "opencode", model: agent.model ?? null, permission_mode: cmd.permission_mode },
      cleanup: [dir],
    };
  },
  parse: parseOpenCode,
  usage: opencodeUsage,
  // opencode reports every model call: past the engine's daily limit, the board stops the run there
  limitsMidRun: true,
  // opencode reports the cost of every model call: added up, it counts towards the budget like claude's
  observe(j, t, agent) {
    if (typeof j.sessionID !== "string") return;
    if (t.cost === null) t.setSession(j.sessionID);
    t.cost ??= 0;
    if (j.type === "step_finish" && typeof j.part?.cost === "number") t.cost += j.part.cost;
    if (j.type === "text" && j.part?.text) t.summary = String(j.part.text).trim().slice(0, 2000);
    if (j.type === "error") t.summary = `failed: ${String(j.error?.data?.message ?? j.error?.name ?? "").slice(0, 1990)}`;
    // opencode has no spend limit of its own: the board stops the run once it is over the agent's
    if (agent.max_budget_usd != null && t.cost > agent.max_budget_usd)
      return `stopped: spent $${t.cost.toFixed(2)}, over this agent's limit of $${agent.max_budget_usd} per run`;
  },
};
