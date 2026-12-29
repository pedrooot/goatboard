import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * A task worktree's link to its repository lives in files an agent can reach: the worktree's `.git` file (in the
 * agent's own folder) and, for sandboxes that may write the worktree's git folder (Codex, Cursor), that folder's
 * `commondir`. Pointed elsewhere, they make the board's next `git status`, merge or diff in that worktree read a config
 * the agent wrote (a filter driver, an fsmonitor) and run it with the person's rights.
 *
 * So before the board runs git in a worktree, it pins both back to what `git worktree add` wrote, from the repository's
 * own side, which agents never write. Returns what it had to put back, so the caller can tell the person.
 */
export function pinWorktree(repo: string, dir: string): string[] {
  const common = realpathSync(
    String(
      execFileSync(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 15_000,
        },
      ),
    ).trim(),
  );
  const want = resolve(dir, ".git");
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  // the repository's record of this worktree: <common>/worktrees/<name>/gitdir names <dir>/.git
  let entry: string | null = null;
  try {
    for (const name of readdirSync(join(common, "worktrees"))) {
      const e = join(common, "worktrees", name);
      try {
        const gitdir = readFileSync(join(e, "gitdir"), "utf8").trim();
        if (real(gitdir) === real(want) || resolve(gitdir) === want) {
          entry = e;
          break;
        }
      } catch {}
    }
  } catch {}
  if (!entry) throw new Error(`${dir} is not a worktree of ${repo}`);

  const fixed: string[] = [];
  // <entry>/commondir: git writes "../.." (the common folder, relative to the entry)
  const commondir = join(entry, "commondir");
  let cd = "";
  try {
    if (!lstatSync(commondir).isSymbolicLink()) cd = readFileSync(commondir, "utf8").trim();
  } catch {}
  if (real(resolve(entry, cd || ".")) !== common) {
    rmSync(commondir, { force: true });
    writeFileSync(commondir, "../..\n");
    fixed.push(commondir);
  }
  // <dir>/.git: a file naming the entry, never a folder or a link of the agent's
  let dotgit = "";
  try {
    const st = lstatSync(want);
    if (st.isFile()) dotgit = readFileSync(want, "utf8").trim();
  } catch {}
  const named = dotgit.startsWith("gitdir:") ? resolve(dir, dotgit.slice("gitdir:".length).trim()) : "";
  if (!named || real(named) !== real(entry)) {
    rmSync(want, { recursive: true, force: true });
    writeFileSync(want, `gitdir: ${entry}\n`);
    fixed.push(want);
  }
  return fixed;
}
