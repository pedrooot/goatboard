import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { TOKEN_FILE } from "../auth.ts";

/** GoatBoard's own folder: logs, worktrees and workspaces live in it. */
export const ROOT = resolve(import.meta.dirname, "..", "..");
export const LOG_DIR = join(ROOT, "logs");
/** The board token's path, as the engines' permission rules name it. */
export const TOKEN_PATH = resolve(TOKEN_FILE);

/** git for the runner itself: repository hooks and fsmonitor never run with the runner's rights. */
export const git = (args: string[], opts: Parameters<typeof execFileSync>[2] = { stdio: "ignore" }) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], opts);

/** Logs hold every tool result of a run, so only the board's own user may read them. */
export function ensureLogDir() {
  mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  try {
    chmodSync(LOG_DIR, 0o700);
  } catch {}
}

export interface LogLine {
  kind: "init" | "text" | "tool" | "result" | "error" | "stderr";
  text: string;
}

export const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);
export const commandText = (c: unknown) => (Array.isArray(c) ? c.join(" ") : String(c ?? ""));
export const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The role prompt, then the task's: for engines with no system prompt flag of their own. */
export const withRolePrompt = (rolePrompt: string, prompt: string) => (rolePrompt ? `${rolePrompt}\n\n---\n\n${prompt}` : prompt);

/**
 * What a worktree's commit writes outside the workdir, and nothing more: its own git folder (index, HEAD), the shared
 * objects, and its board branch and that branch's log. Never the whole shared git folder, whose config and hooks run
 * with the person's rights, and whose other branches are not the agent's.
 */
export function commitDirs(workdir: string): string[] {
  try {
    const path = (arg: string) => String(git(["-C", workdir, "rev-parse", "--path-format=absolute", arg], { encoding: "utf8" })).trim();
    const common = path("--git-common-dir");
    if (!common || common.startsWith(`${workdir}/`)) return [];
    const dirs = [path("--git-dir"), join(common, "objects"), join(common, "refs", "heads", "board"), join(common, "logs", "refs", "heads", "board")];
    for (const d of dirs) mkdirSync(d, { recursive: true });
    return dirs;
  } catch {
    return [];
  }
}
