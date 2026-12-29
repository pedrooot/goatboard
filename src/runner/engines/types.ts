import type { AgentConfig } from "../../agents.ts";
import type { LogLine } from "../shared.ts";

/** The tokens one line of a run's output reports: `add` for a model call or turn, `set` for the run's total. */
export interface Usage {
  mode: "add" | "set";
  in: number;
  out: number;
}

/** What an engine needs to know about the run it prepares. */
export interface RunContext {
  runId: number;
  workdir: string;
  /** the board's MCP endpoint */
  url: string;
  /** the run's token: it makes the run its agent on the board, and nothing else */
  token: string;
  sessionId: string;
}

/** A run, ready to start: the command, what it adds to the agent's environment, and what to remove when it ends. */
export interface Launch {
  bin: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * The prompt, when the engine reads it from its standard input: there no other account on the machine sees it, as
   * it would in the command line (`ps`). Engines that cannot read it from there get it as an argument.
   */
  stdin?: string;
  /** a first line for the run's log, saying how the engine was started; Claude Code writes its own */
  start?: Record<string, unknown>;
  /** files and folders made for this run only (its MCP config, its home), removed when it ends */
  cleanup: string[];
}

/** What the runner keeps from a run's output, for the run's record. */
export interface RunTrack {
  cost: number | null;
  summary: string | null;
  /** the engine's own scratch: its last answer, for engines whose result line does not carry it */
  text: string;
  setSession(id: string): void;
}

/** One engine: how to start a run on it, and how to read what it prints. */
export interface EngineDef {
  /** its name, for people */
  label: string;
  /** environment variables it needs, by name or prefix, on top of agentEnv's own */
  envPrefixes: string[];
  /** files in a repository that would undo the engine's isolation: no run there, rather than a weaker one */
  blockers?(workdir: string): string[];
  prepare(agent: AgentConfig, prompt: string, ctx: RunContext): Launch;
  /** a line of its output, readable; undefined when the line is not this engine's */
  parse(j: any): LogLine | null | undefined;
  usage(j: any): Usage | null;
  /** whether the board checks the engine's daily token limit while a run goes, not only before it starts */
  limitsMidRun?: boolean;
  /**
   * Reads a line of the run's output into its record, after the runner has read a Claude Code style `result` line.
   * Returns why to stop the run now, if it must.
   */
  observe?(j: any, t: RunTrack, agent: AgentConfig): string | undefined | void;
}
