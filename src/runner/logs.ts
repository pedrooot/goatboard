import { existsSync, readFileSync } from "node:fs";
import type * as board from "../db.ts";
import { parseClaude } from "./engines/claude.ts";
import { ENGINE_DEFS, engineDef } from "./engines/index.ts";
import { type LogLine, str } from "./shared.ts";

export type { LogLine };

/**
 * Which engine wrote a line is not known from the line alone, so each engine's parser is asked in turn; each returns
 * undefined for lines that are not its own. Claude Code goes last: Cursor's output is mostly in its format.
 */
const PARSERS = [ENGINE_DEFS.copilot, ENGINE_DEFS.cursor, ENGINE_DEFS.opencode, ENGINE_DEFS.gemini, ENGINE_DEFS.codex].map((e) => e.parse);

/** Turns one line of a run's output into something readable. Never throws: the output is the agent's. */
export function parseLine(line: string): LogLine | null {
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return line.trim() ? { kind: "stderr", text: line } : null;
  }
  if (!j || typeof j !== "object") return null;
  try {
    return describeLine(j);
  } catch {
    return null;
  }
}

function describeLine(j: any): LogLine | null {
  if (j.type === "stderr") return { kind: "stderr", text: str(j.text) };
  for (const parse of PARSERS) {
    const line = parse(j);
    if (line !== undefined) return line;
  }
  return parseClaude(j);
}

export function readRunLog(run: board.Run): LogLine[] {
  if (!run.log_path || !existsSync(run.log_path)) return [];
  return readFileSync(run.log_path, "utf8")
    .split("\n")
    .map(parseLine)
    .filter((l): l is LogLine => l != null);
}

/**
 * The tokens a line of an engine's output reports: `add` for a model call or turn (OpenCode's step_finish, Codex's
 * turn.completed), `set` for a run's total (Claude Code's and Gemini CLI's result). In counts the prompt with its
 * cached part, out the answer with its reasoning.
 */
export function usageOf(engine: string, j: any): { mode: "add" | "set"; in: number; out: number } | null {
  return engineDef(engine)?.usage(j) ?? null;
}
