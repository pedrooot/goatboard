import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where GoatBoard keeps its state: the database, the board token, agent files, logs, worktrees, workspaces and
 * mirrors.
 * - A checkout runs its TypeScript sources: everything stays in the checkout, as it always has (`board.db` in the
 *   folder the server starts from).
 * - An installed package (`npx goatboard`, `npm i -g goatboard`) runs the compiled `dist/`, in a folder npm may
 *   replace or delete at any update: its state lives in `~/.goatboard` instead.
 * BOARD_HOME overrides both. The narrower variables (BOARD_DB, BOARD_TOKEN_FILE, BOARD_AGENTS_DIR,
 * BOARD_MIRRORS_DIR) still win over it.
 */

/** The package's own folder: `src/..` in a checkout, `dist/..` when installed. Read-only for the board. */
export const PACKAGE_DIR = resolve(import.meta.dirname, "..");

/** Works out the board's home. Pure, for tests. */
export function homeOf(env: NodeJS.ProcessEnv, fromSource: boolean, packageDir: string, userHome: string) {
  const explicit = !!env.BOARD_HOME;
  const home = resolve(env.BOARD_HOME || (fromSource ? packageDir : join(userHome, ".goatboard")));
  // a checkout without BOARD_HOME keeps board.db where the server starts, as before
  const db = env.BOARD_DB || (fromSource && !explicit ? "board.db" : join(home, "board.db"));
  return { home, db, separate: home !== packageDir };
}

const FROM_SOURCE = import.meta.filename.endsWith(".ts");
const where = homeOf(process.env, FROM_SOURCE, PACKAGE_DIR, homedir());

/** The board's home: see above. */
export const HOME = where.home;
/** The SQLite database. */
export const DB_FILE = where.db;
/** The agent files: BOARD_AGENTS_DIR, or `agents/` in the home. */
export const AGENTS_DIR = process.env.BOARD_AGENTS_DIR ?? join(HOME, "agents");

/**
 * Makes a home outside the package ready: the folder, readable by its owner only (it holds the board token and
 * the database), and the default agents (planner, dev, reviewer and the security team) copied in the first time,
 * so the person's edits survive package updates. An existing agents folder is left alone.
 */
export function prepareHome(home: string, agentsDir: string, defaults = join(PACKAGE_DIR, "agents")) {
  privateDir(home);
  if (existsSync(agentsDir) || !existsSync(defaults)) return;
  mkdirSync(agentsDir, { recursive: true });
  for (const f of readdirSync(defaults)) if (f.endsWith(".md")) copyFileSync(join(defaults, f), join(agentsDir, f));
}

/**
 * A folder of the board's that holds secrets (its home, logs, reports, mirrors): made if missing, readable by its owner
 * only. One that is a symlink, belongs to another account or that others may write to is refused: someone else could
 * swap the files in it (the token, a report) for their own, or read them. `tighten: false` (a checkout, which the
 * person's own umask made) only refuses, and leaves the mode alone.
 */
export function privateDir(dir: string, { tighten = true } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const why = !st.isDirectory()
    ? "is not a folder (a symlink?)"
    : typeof process.getuid === "function" && st.uid !== process.getuid()
      ? "belongs to another account"
      : !tighten && st.mode & 0o002
        ? "may be written by anyone"
        : null;
  if (why) throw new Error(`${dir} ${why}: the board keeps secrets there, so it will not use it`);
  if (tighten && st.mode & 0o077) chmodSync(dir, 0o700);
}

if (where.separate) prepareHome(HOME, AGENTS_DIR);
else if (existsSync(HOME)) privateDir(HOME, { tighten: false });
