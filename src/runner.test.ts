import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";

// runner.ts imports db.ts, which opens its database on import.
const dir = mkdtempSync(join(tmpdir(), "agent-board-test-"));
process.env.BOARD_DB = join(dir, "board.db");
const { codexCommand, parseLine } = await import("./runner.ts");
const { loadAgents } = await import("./agents.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const line = (o: unknown) => JSON.stringify(o);

describe("parseLine (claude stream-json → log lines)", () => {
  test("init, text, tool use and result", () => {
    assert.deepEqual(parseLine(line({ type: "system", subtype: "init", session_id: "s1", model: "sonnet" })), {
      kind: "init",
      text: "session s1 · model sonnet",
    });
    assert.deepEqual(parseLine(line({ type: "assistant", message: { content: [{ type: "text", text: " hello " }] } })), {
      kind: "text",
      text: "hello",
    });
    assert.deepEqual(
      parseLine(line({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__board__comment", input: { task_id: 1 } }] } })),
      { kind: "tool", text: 'board.comment {"task_id":1}' },
    );
    assert.deepEqual(parseLine(line({ type: "result", subtype: "success", total_cost_usd: 0.0812, num_turns: 7, result: "done" })), {
      kind: "result",
      text: "success · $0.081 · 7 turns\ndone",
    });
  });

  test("long tool input is truncated", () => {
    const parsed = parseLine(
      line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { s: "x".repeat(1000) } }] } }),
    );
    assert.equal(parsed?.kind, "tool");
    assert.ok(parsed!.text.endsWith("…"));
    assert.ok(parsed!.text.length < 340);
  });

  test("tool errors and failed results are errors", () => {
    assert.equal(
      parseLine(line({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "denied" }] } }))?.kind,
      "error",
    );
    assert.equal(parseLine(line({ type: "result", subtype: "error_max_turns", is_error: true }))?.kind, "error");
  });

  test("noise is skipped and non-JSON is kept as stderr", () => {
    assert.equal(parseLine(line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } })), null);
    assert.equal(parseLine(line({ type: "assistant", message: { content: [{ type: "text", text: "   " }] } })), null);
    assert.equal(parseLine(""), null);
    assert.deepEqual(parseLine("Error: boom"), { kind: "stderr", text: "Error: boom" });
  });
});

describe("parseLine (codex exec --json → log lines)", () => {
  test("thread, commands, board tools, messages and the end of the turn", () => {
    assert.deepEqual(parseLine(line({ type: "thread.started", thread_id: "t1" })), { kind: "init", text: "thread t1" });
    assert.equal(parseLine(line({ type: "turn.started" })), null);
    assert.deepEqual(parseLine(line({ type: "item.started", item: { type: "command_execution", command: "npm test" } })), {
      kind: "tool",
      text: "$ npm test",
    });
    assert.deepEqual(
      parseLine(line({ type: "item.started", item: { type: "mcp_tool_call", server: "board", tool: "update_task", arguments: { id: 3 } } })),
      { kind: "tool", text: 'board.update_task {"id":3}' },
    );
    assert.deepEqual(parseLine(line({ type: "item.completed", item: { type: "agent_message", text: " done " } })), { kind: "text", text: "done" });
    assert.deepEqual(parseLine(line({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts", kind: "update" }] } })), {
      kind: "tool",
      text: "edit a.ts",
    });
    assert.deepEqual(parseLine(line({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 30 } })), {
      kind: "result",
      text: "completed · 120 tokens in, 30 out",
    });
  });

  test("failures are errors; a command that succeeded is not repeated", () => {
    assert.equal(parseLine(line({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0 } })), null);
    assert.deepEqual(
      parseLine(
        line({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "1 failing\n" } }),
      ),
      { kind: "error", text: "exit 1: 1 failing" },
    );
    assert.equal(parseLine(line({ type: "item.completed", item: { type: "mcp_tool_call", tool: "comment", status: "failed" } }))?.kind, "error");
    assert.equal(parseLine(line({ type: "turn.failed", error: { message: "401" } }))?.text, "failed: 401");
    assert.equal(parseLine(line({ type: "error", message: "Reconnecting... 1/5" }))?.kind, "stderr");
  });
});

describe("codexCommand", () => {
  const agent = loadAgents(resolve(import.meta.dirname, "..", "agents")).find((a) => a.name === "dev")!;
  const url = "http://127.0.0.1:7777/mcp?agent=dev&role=dev";

  test("isolated, unattended, with the board's MCP server and the role prompt first", () => {
    const { bin, args, sandbox } = codexCommand({ ...agent, engine: "codex", model: "gpt-x" }, "TASK", "/w", url, null);
    assert.equal(bin, "codex");
    assert.equal(sandbox, "workspace-write", "acceptEdits maps to workspace-write");
    assert.deepEqual(args.slice(0, 4), ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check"]);
    for (const c of ['approval_policy="never"', `mcp_servers.board.url="${url}"`, 'mcp_servers.board.default_tools_approval_mode="approve"'])
      assert.ok(args.includes(c), c);
    assert.equal(args[args.indexOf("--cd") + 1], "/w");
    assert.equal(args[args.indexOf("--model") + 1], "gpt-x");
    assert.ok(args.at(-1)!.startsWith(agent.prompt) && args.at(-1)!.endsWith("TASK"));
  });

  test("the sandbox follows the agent, and a worktree's git dir is writable", () => {
    const ro = codexCommand({ ...agent, engine: "codex", permission_mode: "default" }, "T", "/w", url, "/repo/.git");
    assert.equal(ro.sandbox, "read-only");
    assert.ok(!ro.args.includes("--add-dir"), "read-only never gets extra writable dirs");
    const rw = codexCommand({ ...agent, engine: "codex", sandbox: "workspace-write", permission_mode: "plan" }, "T", "/w", url, "/repo/.git");
    assert.equal(rw.args[rw.args.indexOf("--add-dir") + 1], "/repo/.git");
  });
});

describe("loadAgents", () => {
  test("the agents shipped in agents/ are valid", () => {
    const agents = loadAgents(resolve(import.meta.dirname, "../agents"));
    const byName = new Map(agents.map((a) => [a.name, a]));
    assert.deepEqual([...byName.keys()].sort(), ["dev", "planner", "reviewer"]);
    assert.equal(byName.get("planner")?.unassigned, true);
    assert.equal(byName.get("reviewer")?.picks, "review");
    assert.equal(byName.get("dev")?.picks, "todo");
    for (const a of agents) {
      assert.ok(a.prompt.length > 0, `${a.name} has a role prompt`);
      assert.ok(a.timeout_min > 0);
    }
  });

  test("frontmatter defaults, lists and a broken file", () => {
    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir);
    writeFileSync(join(agentsDir, "a.md"), "---\nname: a\nallowed_tools: Read, Bash(git *)\nenabled: false\n---\nDo things.\n");
    writeFileSync(join(agentsDir, "b.md"), "no frontmatter here\n");
    writeFileSync(join(agentsDir, "notes.txt"), "ignored");
    const agents = loadAgents(agentsDir);
    assert.equal(agents.length, 1, "the broken file is skipped");
    const [a] = agents;
    assert.equal(a.role, "a", "role defaults to the name");
    assert.equal(a.picks, "todo");
    assert.equal(a.permission_mode, "acceptEdits");
    assert.deepEqual(a.allowed_tools, ["Read", "Bash(git *)"]);
    assert.equal(a.enabled, false);
    assert.equal(a.max_attempts, 3);
    assert.equal(a.prompt, "Do things.");
  });

  test("a missing directory means no agents", () => {
    assert.deepEqual(loadAgents(join(dir, "nope")), []);
  });
});
