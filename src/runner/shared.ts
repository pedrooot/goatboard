import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TOKEN_FILE } from "../auth.ts";
import { DB_FILE, HOME, privateDir } from "../paths.ts";

/** GoatBoard's own folder: logs, worktrees and workspaces live in it. */
export const ROOT = HOME;
export const LOG_DIR = join(ROOT, "logs");
/** The board token's path, as the engines' permission rules name it. */
export const TOKEN_PATH = resolve(TOKEN_FILE);
/** The board's database (and its -wal, -shm): settings such as the webhook live in it, so agents' read tools are kept out. */
export const DB_PATH = resolve(DB_FILE);

/** git for the runner itself: repository hooks and fsmonitor never run with the runner's rights. */
export const git = (args: string[], opts: Parameters<typeof execFileSync>[2] = { stdio: "ignore" }) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], opts);

/** Logs hold every tool result of a run, so only the board's own user may read them. */
export function ensureLogDir() {
  privateDir(LOG_DIR);
}

export interface LogLine {
  kind: "init" | "text" | "tool" | "result" | "error" | "stderr";
  text: string;
}

export const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * A tool call's arguments, for the run's log, clipped. A report handed to import_findings is the scanner's output, and
 * a secret scanner's output holds the secrets it found: the log keeps its size, not its text.
 */
export function toolInput(tool: string, input: unknown): string {
  if (/import_findings$/.test(tool) && input && typeof input === "object") {
    const a = input as Record<string, unknown>;
    const report = typeof a.report === "string" ? `<${Buffer.byteLength(a.report)} bytes>` : undefined;
    return clip(JSON.stringify({ format: a.format, task_id: a.task_id, report }));
  }
  return clip(JSON.stringify(input ?? {}) ?? "");
}
export const commandText = (c: unknown) => (Array.isArray(c) ? c.join(" ") : String(c ?? ""));
export const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Which of these settings a repository's JSON settings file sets (dotted paths, such as `tools.discoveryCommand`):
 * keys that would run commands or widen a run's permissions when the engine loads the repository's settings.
 */
export function riskySettings(workdir: string, file: string, keys: string[]): string[] {
  let s: unknown;
  try {
    s = JSON.parse(readFileSync(join(workdir, file), "utf8"));
  } catch {
    return [];
  }
  const set = (path: string) => {
    let v: unknown = s;
    for (const k of path.split(".")) {
      if (!v || typeof v !== "object" || !Object.hasOwn(v, k)) return false;
      v = (v as Record<string, unknown>)[k];
    }
    return v != null && !(typeof v === "object" && !Object.keys(v as object).length);
  };
  const found = keys.filter(set);
  return found.length ? [`${file} (${found.join(", ")})`] : [];
}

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
