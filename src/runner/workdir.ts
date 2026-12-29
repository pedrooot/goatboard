import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import * as board from "../db.ts";
import { ensureMirror, isRemote } from "../remote.ts";
import { pinWorktree } from "../worktree.ts";
import { git, ROOT } from "./shared.ts";

/** Each worktree the runner prepared, and its repository: to pin it back after a run (worktree.ts). */
const repoOfWorktree = new Map<string, string>();

/** Puts a worktree's links to its repository back, if a run moved them; returns what it put back. */
export function repinWorktree(dir: string): string[] {
  const repo = repoOfWorktree.get(dir);
  if (!repo) return [];
  try {
    return pinWorktree(repo, dir);
  } catch {
    return [];
  }
}

const WORKTREES = join(ROOT, ".worktrees");
const WORKSPACES = join(ROOT, "workspaces");

function rootTask(id: number): board.Task {
  let t = board.getTask(id) as board.Task;
  while (t.parent_id) t = board.getTask(t.parent_id) as board.Task;
  return t;
}

export const isGit = (dir: string) => {
  try {
    git(["-C", dir, "rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
};

/** Each top-level task gets one git worktree (branch board/task-N) shared by its subtasks and reviews. */
export function prepareWorkdir(task: board.Task): string {
  const root = rootTask(task.id);
  const repo = task.workdir ?? root.workdir;
  if (!repo) {
    const dir = join(WORKSPACES, `task-${root.id}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  // a repository on a server: its clone here (remote.ts), cloned the first time
  const abs = isRemote(repo) ? ensureMirror(repo) : resolve(repo.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(abs)) throw new Error(`workdir does not exist: ${abs}`);
  // compared as the disk sees them: /Users/ME, a symlink or a firmlink to the home folder is still the home folder
  const real = (p: string) => {
    try {
      return realpathSync(p).toLowerCase();
    } catch {
      return p.toLowerCase();
    }
  };
  if (real(abs) === real("/") || real(abs) === real(homedir())) throw new Error(`workdir may not be ${abs}: pick a project folder`);
  if (!isGit(abs)) return abs;
  const dir = join(WORKTREES, `${basename(abs)}-task-${root.id}`);
  const base = baseRef(abs);
  if (existsSync(dir)) {
    repoOfWorktree.set(dir, abs);
    // before any git command in it: a run may have pointed it at a git folder of its own
    pinWorktree(abs, dir);
    // a run already working in it must not see its files change under it
    if (base && !board.listRuns({ status: "running" }).some((r) => r.workdir === dir)) catchUp(dir, base);
    return dir;
  }
  mkdirSync(WORKTREES, { recursive: true });
  const branch = `board/task-${root.id}`;
  let branchExists = true;
  try {
    git(["-C", abs, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    branchExists = false;
  }
  git(["-C", abs, "worktree", "add", ...(branchExists ? [dir, branch] : ["--no-track", "-b", branch, dir, ...(base ? [base] : [])])], {
    stdio: "pipe",
  });
  repoOfWorktree.set(dir, abs);
  if (branchExists && base) catchUp(dir, base);
  return dir;
}

/**
 * What a new task branch starts from: the remote's default branch as just fetched (origin/main), never the local
 * checkout, which may be far behind. Null when the repository has no origin or its default branch cannot be found:
 * the branch then starts from HEAD, as before. A failed fetch (offline) still uses origin's last known state.
 */
export function baseRef(repo: string): string | null {
  const out = (args: string[]) => String(git(["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  try {
    out(["remote", "get-url", "origin"]);
  } catch {
    return null;
  }
  try {
    git(["-C", repo, "fetch", "--quiet", "--no-tags", "origin"], { stdio: "ignore", timeout: 30_000 });
  } catch {}
  const head = () => {
    try {
      return out(["rev-parse", "--abbrev-ref", "origin/HEAD"]);
    } catch {
      return null;
    }
  };
  if (head()) return head();
  // a clone made with `git init` + `remote add` has no origin/HEAD: ask the remote once
  try {
    git(["-C", repo, "remote", "set-head", "origin", "--auto"], { stdio: "ignore", timeout: 30_000 });
  } catch {}
  if (head()) return head();
  for (const b of ["origin/main", "origin/master"]) {
    try {
      out(["rev-parse", "--verify", "--quiet", `refs/remotes/${b}`]);
      return b;
    } catch {}
  }
  return null;
}

/**
 * Brings a task worktree up to `base` when nobody has worked in it yet: the branch has no commits of its own and no
 * uncommitted changes, so a fast-forward loses nothing. Agents cannot merge (DENIED_TOOLS), so the board does it.
 */
export function catchUp(dir: string, base: string): boolean {
  const out = (args: string[]) => String(git(["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  try {
    if (out(["status", "--porcelain"])) return false;
    if (out(["rev-parse", "HEAD"]) === out(["rev-parse", base])) return false;
    git(["-C", dir, "merge-base", "--is-ancestor", "HEAD", base]);
    git(["-C", dir, "merge", "--ff-only", "--quiet", base], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
