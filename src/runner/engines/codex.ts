import { type AgentConfig, sandboxFor } from "../../agents.ts";
import { clip, commandText, commitDirs, type LogLine, toolInput, withRolePrompt } from "../shared.ts";
import type { EngineDef, Usage } from "./types.ts";

/**
 * `codex exec`, isolated from the person's own config.toml (their login still works). Commands run in the agent's
 * sandbox without asking anyone, and the board's MCP tools are approved, since nobody is there to approve them.
 * The run token reaches codex in the CODEX_TOKEN_ENV variable, never on the command line.
 */
export const CODEX_TOKEN_ENV = "BOARD_RUN_TOKEN";
export function codexCommand(agent: AgentConfig, prompt: string, workdir: string, url: string, gitDirs: string[]) {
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
    `mcp_servers.board.bearer_token_env_var="${CODEX_TOKEN_ENV}"`,
    "-c",
    'mcp_servers.board.default_tools_approval_mode="approve"',
  ];
  // a worktree's commits go to the main repository's .git, outside the workdir: only the parts a commit needs
  if (sandbox === "workspace-write") for (const d of gitDirs) args.push("--add-dir", d);
  if (agent.model) args.push("--model", agent.model);
  // codex has no separate system prompt flag: the role prompt goes first. `-` reads it from stdin (Launch.stdin), out
  // of the command line that every account on the machine can list
  args.push("-");
  return { bin: "codex", args, sandbox, stdin: withRolePrompt(agent.prompt, prompt) };
}

/** Codex `exec --json` events. Returns undefined for lines that are not Codex events. */
export function parseCodex(j: any): LogLine | null | undefined {
  const it = j.item && typeof j.item === "object" ? j.item : {};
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
        return { kind: "tool", text: `${it.server === "board" ? "board" : it.server}.${it.tool} ${toolInput(String(it.tool ?? ""), it.arguments)}` };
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

export function codexUsage(j: any): Usage | null {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  // codex's input_tokens already include cached_input_tokens
  if (j?.type === "turn.completed" && j.usage) return { mode: "add", in: n(j.usage.input_tokens), out: n(j.usage.output_tokens) };
  return null;
}

export const codex: EngineDef = {
  label: "Codex",
  /** What codex needs on top: its home and login (CODEX_HOME, CODEX_API_KEY), and OpenAI's (OPENAI_API_KEY…). */
  envPrefixes: ["CODEX_", "OPENAI_"],
  prepare(agent, prompt, ctx) {
    const cmd = codexCommand(agent, prompt, ctx.workdir, ctx.url, commitDirs(ctx.workdir));
    return {
      bin: cmd.bin,
      args: cmd.args,
      stdin: cmd.stdin,
      // codex sends this as `Authorization: Bearer …` to the board (bearer_token_env_var): kept out of argv
      env: { [CODEX_TOKEN_ENV]: ctx.token },
      start: { type: "board.start", engine: "codex", model: agent.model ?? null, sandbox: cmd.sandbox },
      cleanup: [],
    };
  },
  parse: parseCodex,
  usage: codexUsage,
  // codex reports tokens, not cost: its runs have no cost and do not count towards the daily budget
  observe(j, t) {
    if (j.type === "thread.started" && j.thread_id) t.setSession(String(j.thread_id));
    if (j.type === "item.completed" && j.item?.type === "agent_message" && j.item.text) t.summary = String(j.item.text).slice(0, 2000);
    if (j.type === "turn.failed") t.summary = `failed: ${String(j.error?.message ?? "").slice(0, 1990)}`;
  },
};
