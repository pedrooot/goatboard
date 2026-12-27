import { ENGINES, type Engine } from "../agents.ts";
import * as board from "../db.ts";
import { DEFAULT_SENSITIVE_PATHS } from "../gate.ts";
import { PR_MODES, type PrMode } from "../github.ts";

/**
 * Most runs at once. Each run is a whole CLI process in its own worktree, often with tests or servers of its own,
 * and they share one account's rate limits: how many a machine and an account take is the person's call, this only
 * keeps a typo from starting a hundred.
 */
export const MAX_CONCURRENCY = 32;

export interface RunnerSettings {
  enabled: boolean;
  concurrency: number;
  daily_budget_usd: number;
  /** what the board does on GitHub when a task reaches review (github.ts) */
  pull_requests: PrMode;
  /** with pull requests on: failed checks and reviews on a task's pull request come back to the task (pr-feedback.ts) */
  pr_feedback: boolean;
  /** two keys (review and security review) for branches that change sensitive files (gate.ts) */
  security_gate: boolean;
  sensitive_paths: string[];
  /** tokens (in and out) each engine may use a day; absent or null is no limit */
  daily_token_limits: Partial<Record<Engine, number | null>>;
}
const DEFAULTS: RunnerSettings = {
  enabled: false,
  concurrency: 2,
  daily_budget_usd: 10,
  pull_requests: "off",
  pr_feedback: true,
  security_gate: false,
  sensitive_paths: DEFAULT_SENSITIVE_PATHS,
  daily_token_limits: {},
};
/** A limit's ceiling: a typo of a few extra zeros is still a number, but not this one. */
const MAX_TOKEN_LIMIT = 1e12;

export const getSettings = (): RunnerSettings => ({ ...DEFAULTS, ...board.getSetting<Partial<RunnerSettings>>("runner", {}) });
export const setSettings = (patch: Partial<RunnerSettings>) => {
  for (const k of ["concurrency", "daily_budget_usd"] as const) {
    if (patch[k] != null && !Number.isFinite(patch[k])) throw new board.BoardError(`${k} must be a number`);
  }
  if (patch.concurrency != null) patch.concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(patch.concurrency)));
  if (patch.pull_requests != null && !PR_MODES.includes(patch.pull_requests))
    throw new board.BoardError(`pull_requests must be one of: ${PR_MODES.join(", ")}`);
  if (patch.pr_feedback != null && typeof patch.pr_feedback !== "boolean") throw new board.BoardError("pr_feedback must be true or false");
  if (patch.security_gate != null && typeof patch.security_gate !== "boolean") throw new board.BoardError("security_gate must be true or false");
  if (patch.sensitive_paths != null) {
    const ok = Array.isArray(patch.sensitive_paths) && patch.sensitive_paths.every((p) => typeof p === "string" && p.length <= 200);
    if (!ok || patch.sensitive_paths.length > 200) throw new board.BoardError("sensitive_paths must be a list of at most 200 globs");
    patch.sensitive_paths = [...new Set(patch.sensitive_paths.map((p) => p.trim()).filter(Boolean))];
  }
  if (patch.daily_token_limits != null) {
    const p = patch.daily_token_limits as Record<string, unknown>;
    if (typeof p !== "object" || Array.isArray(p)) throw new board.BoardError("daily_token_limits must be an object of engine: tokens");
    // merged into the current limits: one engine at a time, null removes its limit
    const limits: Partial<Record<Engine, number | null>> = { ...getSettings().daily_token_limits };
    for (const [engine, v] of Object.entries(p)) {
      if (!ENGINES.includes(engine as Engine))
        throw new board.BoardError(`daily_token_limits: unknown engine ${engine}, expected ${ENGINES.join(", ")}`);
      // copilot reports premium requests, never tokens: a limit there could never be reached
      if (engine === "copilot" && v !== null && v !== "")
        throw new board.BoardError("daily_token_limits.copilot: Copilot CLI does not report tokens, so its runs cannot be limited by them");
      if (v === null || v === "") delete limits[engine as Engine];
      else if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_TOKEN_LIMIT) limits[engine as Engine] = Math.round(v);
      else throw new board.BoardError(`daily_token_limits.${engine} must be a number of tokens from 0 to ${MAX_TOKEN_LIMIT}, or null for no limit`);
    }
    patch.daily_token_limits = limits;
  }
  const next = { ...getSettings(), ...patch };
  board.setSetting("runner", next);
  return next;
};

/** An engine's limit, and what it used today, when it has reached it; null when it may go on. */
export function tokenLimitReached(engine: string): { used: number; limit: number } | null {
  const limit = getSettings().daily_token_limits[engine as Engine];
  if (limit == null) return null;
  const t = board.tokensToday()[engine];
  const used = t ? t.in + t.out : 0;
  return used >= limit ? { used, limit } : null;
}
