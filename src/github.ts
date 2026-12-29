import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import * as board from "./db.ts";
import { AGENT_CONFIG_FILES, CI_FILES, ciIncludes, gitlabForge, isGitlabHost, LOG_CHECKS, type PrFeedback, parseRemote, tail } from "./gitlab.ts";
import { HOME } from "./paths.ts";
import { isMirror, localPath } from "./remote.ts";
import { pinWorktree } from "./worktree.ts";

/**
 * Pull requests (merge requests on GitLab) for the board's branches. Agents never push or call GitHub or GitLab
 * themselves: the board does, with the credentials of the person running it, and only for a task's own
 * `board/task-N` branch. Which forge a repository is on comes from its `origin` remote (see forgeOf).
 */

const exec = promisify(execFile);

/**
 * What the board does on GitHub: nothing; open a pull request when a task reaches review; also merge it when an
 * agent allowed to asks, after the person approves (ask) or as soon as its checks pass (auto).
 */
export const PR_MODES = ["off", "open", "ask", "auto"] as const;
export type PrMode = (typeof PR_MODES)[number];
export const prMode = (): PrMode => board.getSetting<{ pull_requests?: PrMode }>("runner", {}).pull_requests ?? "off";
const merging = () => prMode() === "ask" || prMode() === "auto";

/** How long an approved merge waits for its checks before the board gives up and asks the person. */
const CHECKS_TIMEOUT_MS = 60 * 60_000;

const WORKTREES = join(HOME, ".worktrees");

/**
 * Files a pushed branch may not change: a GitHub workflow or a GitLab pipeline on a pushed branch runs with the
 * repository's secrets. Both forges' files, whatever the remote: a repository may be mirrored on both.
 */
const PROTECTED = [...CI_FILES, ...AGENT_CONFIG_FILES];

/**
 * Variables that point git at one repository whatever its cwd (set, for example, while a git hook runs): the board
 * always works on the repository it names, so it never inherits them.
 */
export const GIT_REPO_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"];
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_REPO_VARS.includes(k))),
  GH_PROMPT_DISABLED: "1",
  GIT_TERMINAL_PROMPT: "0",
  NO_COLOR: "1",
};

/** A git or gh command that failed: its message (the command and git's own words) is safe to show to an agent. */
export class CommandError extends Error {}

async function cmd(bin: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await exec(bin, args, { cwd, env: { ...ENV, PATH: process.env.PATH }, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    const detail = (err.stderr || err.message).trim().split("\n").slice(-3).join(" ");
    throw new CommandError(`${bin} ${args[0]}: ${detail}`);
  }
}

/** git for the board itself: the repository's hooks and fsmonitor never run with the board's rights. */
const git = (cwd: string, args: string[]) => cmd("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], cwd);
const gh = (cwd: string, args: string[]) => cmd("gh", args, cwd);

export const branchOf = (rootId: number) => `board/task-${rootId}`;

/** The task at the top of a task's tree: its branch and pull request are the tree's. */
export function rootOf(taskId: number): board.Task {
  let t = board.getTask(taskId) as board.Task;
  while (t.parent_id) t = board.getTask(t.parent_id) as board.Task;
  return t;
}

/** The folder of a top-level task's worktree (see the runner's prepareWorkdir). */
export function worktreeOf(root: Pick<board.Task, "id" | "workdir">): string | null {
  if (!root.workdir) return null;
  try {
    return join(WORKTREES, `${basename(localPath(root.workdir))}-task-${root.id}`);
  } catch {
    return null; // an ssh:// workdir the board may not use has no worktree
  }
}

/** The repository a tree works in, or null when it has none (no working directory, or not a git repository). */
export async function repoOf(root: board.Task): Promise<string | null> {
  if (!root.workdir) return null;
  let dir: string;
  try {
    dir = localPath(root.workdir); // a repository on a server: its clone here
  } catch {
    return null;
  }
  if (!existsSync(dir)) return null;
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])) || null;
  } catch {
    return null;
  }
}

/** The branch pull requests go into: the GitHub repository's default branch. */
export const baseBranch = (repo: string) => gh(repo, ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);

/** What the board does on a forge, the same on GitHub (gh) and GitLab (glab api). */
export type Forge = ReturnType<typeof githubForge> | ReturnType<typeof gitlabForge> | ReturnType<typeof serverForge>;

const NO_MERGE = "merging needs a repository on GitHub or GitLab: this one is on a server over SSH, so merge its branch there";

/**
 * A repository on a server over SSH (remote.ts): no pull requests, no checks and no merges. The board pushes the
 * task's branch to it, and the person merges it there.
 */
function serverForge(url: string) {
  const refuse = async (): Promise<never> => {
    throw new board.BoardError(NO_MERGE, 409);
  };
  return {
    name: "server" as const,
    noun: "branch",
    url,
    /** the server's default branch, as the clone last saw it */
    async baseBranch(repo: string) {
      await git(repo, ["remote", "set-head", "origin", "--auto"]).catch(() => {});
      const head = await git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
      if (head) return head.replace(/^origin\//, "");
      for (const b of ["main", "master"])
        if (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`]).catch(() => "")) return b;
      throw new Error("the server's default branch is unknown");
    },
    find: async (_repo: string, _branch: string, _base: string): Promise<Pr | null> => null,
    create: refuse as (repo: string, branch: string, base: string, title: string, body: string) => Promise<Pr>,
    view: refuse as (
      repo: string,
      n: number,
    ) => Promise<{ head: string; state: "open" | "merged" | "closed"; conflict: boolean; unknown: boolean; blocked?: string }>,
    checks: refuse as (repo: string, n: number, sha: string, hasCi: boolean) => Promise<{ name: string; bucket: string }[]>,
    merge: refuse as (repo: string, n: number, sha: string) => Promise<void>,
    feedback: refuse as (repo: string, n: number) => Promise<PrFeedback>,
  };
}

/** Who may be someone that pushes, as GitHub tells it: then canPush asks GitHub for their permission. */
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const REVIEW_STATES: Record<string, PrFeedback["reviews"][number]["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
};

/** A pull request's failed checks (with the end of their GitHub Actions logs), reviews and comments. */
async function githubFeedback(repo: string, n: number): Promise<PrFeedback> {
  const v = JSON.parse(await gh(repo, ["pr", "view", String(n), "--json", "headRefOid,state,reviews,comments"])) as {
    headRefOid: string;
    state: string;
    reviews?: { id: string; author?: { login: string }; authorAssociation?: string; body?: string; state: string; submittedAt?: string }[];
    comments?: { id: string; author?: { login: string }; authorAssociation?: string; body?: string; createdAt?: string }[];
  };
  const out: PrFeedback = {
    state: v.state === "OPEN" ? "open" : v.state === "MERGED" ? "merged" : "closed",
    head: v.headRefOid,
    failed: [],
    reviews: [],
    comments: [],
  };
  for (const r of v.reviews ?? []) {
    const state = Object.hasOwn(REVIEW_STATES, r.state) ? REVIEW_STATES[r.state] : null;
    if (!state || !r.author) continue;
    out.reviews.push({
      id: `review:${r.id}`,
      author: r.author.login,
      trusted: TRUSTED_ASSOCIATIONS.has(r.authorAssociation ?? ""),
      state,
      body: r.body ?? "",
      at: Date.parse(r.submittedAt ?? "") || 0,
    });
  }
  for (const c of v.comments ?? []) {
    if (!c.author) continue;
    out.comments.push({
      id: `comment:${c.id}`,
      author: c.author.login,
      trusted: TRUSTED_ASSOCIATIONS.has(c.authorAssociation ?? ""),
      body: c.body ?? "",
      at: Date.parse(c.createdAt ?? "") || 0,
      path: null,
      line: null,
    });
  }
  // comments on lines of the diff are not in `gh pr view`: the REST API has them
  const inline = await gh(repo, [
    "api",
    "--paginate",
    `repos/{owner}/{repo}/pulls/${n}/comments`,
    "--jq",
    ".[] | {id, user: .user.login, association: .author_association, body, path, line: (.line // .original_line), created_at}",
  ]);
  for (const l of inline.split("\n").filter((x) => x.trim())) {
    const c = JSON.parse(l) as { id: number; user: string; association: string; body: string; path: string; line: number | null; created_at: string };
    out.comments.push({
      id: `inline:${c.id}`,
      author: c.user,
      trusted: TRUSTED_ASSOCIATIONS.has(c.association),
      body: c.body ?? "",
      at: Date.parse(c.created_at) || 0,
      path: c.path ?? null,
      line: c.line ?? null,
    });
  }
  const list = (await checks(repo, n, "name,bucket,link")) as { name: string; bucket: string; link?: string }[];
  for (const c of list.filter((x) => x.bucket === "fail" || x.bucket === "cancel")) {
    const job = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(c.link ?? "")?.[1];
    let log = "";
    if (job && out.failed.length < LOG_CHECKS)
      // each line is "job<TAB>step<TAB>time text": the text is what matters
      log = tail(
        (await gh(repo, ["run", "view", "--job", job, "--log-failed"]).catch(() => ""))
          .split("\n")
          .map((line) => (line.split("\t").pop() ?? "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""))
          .join("\n"),
      );
    out.failed.push({ name: c.name, url: c.link || null, log });
  }
  // an organization member or a read-only collaborator is not someone who may push: ask GitHub for each one's permission
  const allowed = new Map<string, boolean>();
  for (const login of new Set([...out.reviews, ...out.comments].filter((x) => x.trusted).map((x) => x.author)))
    allowed.set(login, await canPush(repo, login));
  for (const x of [...out.reviews, ...out.comments]) if (x.trusted) x.trusted = allowed.get(x.author) === true;
  return out;
}

/** Whether a person may push to the repository (write, maintain or admin), as GitHub says; remembered for an hour. */
const pushers = new Map<string, { ok: boolean; at: number }>();
async function canPush(repo: string, login: string): Promise<boolean> {
  if (!/^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(login)) return false;
  const key = `${repo}\0${login}`;
  const hit = pushers.get(key);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.ok;
  const permission = await gh(repo, ["api", `repos/{owner}/{repo}/collaborators/${login}/permission`, "--jq", ".permission"]).catch(() => "");
  const ok = ["admin", "maintain", "write"].includes(permission.trim());
  pushers.set(key, { ok, at: Date.now() });
  return ok;
}

function githubForge() {
  return {
    name: "github" as const,
    noun: "pull request",
    baseBranch,
    find: findPr,
    async create(repo: string, branch: string, base: string, title: string, body: string): Promise<Pr> {
      const url = (await gh(repo, ["pr", "create", "--head", branch, "--base", base, "--title", title, "--body", body])).split("\n").pop()!;
      return { number: Number(url.match(/\/pull\/(\d+)/)?.[1]), url };
    },
    async view(repo: string, n: number) {
      const v = JSON.parse(await gh(repo, ["pr", "view", String(n), "--json", "headRefOid,mergeable,state"])) as {
        headRefOid: string;
        mergeable: string;
        state: string;
      };
      return {
        head: v.headRefOid,
        state: v.state === "OPEN" ? ("open" as const) : v.state === "MERGED" ? ("merged" as const) : ("closed" as const),
        conflict: v.mergeable === "CONFLICTING",
        unknown: v.mergeable === "UNKNOWN",
        blocked: undefined as string | undefined,
      };
    },
    checks: (repo: string, n: number, _sha: string, _hasCi: boolean) => checks(repo, n),
    feedback: githubFeedback,
    async merge(repo: string, n: number, sha: string) {
      // --match-head-commit: GitHub refuses if the head moved since the checks; never --admin, so branch protection holds
      await gh(repo, ["pr", "merge", String(n), "--squash", "--match-head-commit", sha]);
    },
  };
}

/**
 * The forge of a repository, from the URL its `origin` remote is configured with: GitLab for gitlab.com, a host with
 * "gitlab" in its name or one listed in BOARD_GITLAB_HOSTS; GitHub otherwise, as before GitLab was supported.
 */
export async function forgeOf(repo: string): Promise<Forge> {
  const url = await git(repo, ["config", "--get", "remote.origin.url"]).catch(() => "");
  if (isMirror(repo)) return serverForge(url);
  const remote = parseRemote(url);
  if (remote && isGitlabHost(remote.host)) return gitlabForge(cmd, remote);
  return githubForge();
}

/** What a branch may not change: the CI files, and the local files the base's .gitlab-ci.yml includes. */
async function ciPatterns(repo: string, base: string): Promise<RegExp[]> {
  const yaml = await git(repo, ["show", `origin/${base}:.gitlab-ci.yml`]).catch(() => "");
  return yaml ? ciIncludes(yaml) : [];
}

/**
 * Files a commit changes against the base, as of the last fetch: NUL-separated (never quoted, so `é.yml` is seen as
 * such), renames as a deletion plus an addition, and with their new mode (symlinks and submodules stand out).
 */
export async function changedFiles(repo: string, base: string, rev: string): Promise<{ path: string; mode: string }[]> {
  const out = await git(repo, ["diff", "-z", "--raw", "--no-renames", "--no-abbrev", `origin/${base}...${rev}`, "--"]);
  const parts = out.split("\0");
  const files: { path: string; mode: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].replace(/^\n/, "");
    if (!meta.startsWith(":")) break;
    files.push({ path: parts[i + 1], mode: meta.slice(1).split(" ")[1] });
  }
  return files;
}

/**
 * The changes the board will not push: workflows and actions, GitLab CI files (and the ones `extra` names, such as
 * what .gitlab-ci.yml includes), and any symlink or submodule under .github or .gitlab.
 */
export const protectedFiles = (files: { path: string; mode: string }[], extra: RegExp[] = []) =>
  files
    .filter(
      (f) =>
        [...PROTECTED, ...extra].some((re) => re.test(f.path)) ||
        (/^\.git(hub|lab)(\/|$)/i.test(f.path) && (f.mode === "120000" || f.mode === "160000")),
    )
    .map((f) => f.path);

export interface Pr {
  number: number;
  url: string;
}

/**
 * The open pull request of a board branch, into the base branch. `--head` matches the branch name in forks too: a
 * fork's pull request with the same branch name (and maybe the same commit) is never the board's.
 */
export async function findPr(repo: string, branch: string, base?: string): Promise<Pr | null> {
  const out = await gh(repo, [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number,url,isCrossRepository,baseRefName",
    "--limit",
    "20",
  ]);
  const list = JSON.parse(out || "[]") as (Pr & { isCrossRepository?: boolean; baseRefName?: string })[];
  const pr = list.find((p) => p.isCrossRepository === false && (!base || p.baseRefName === base));
  return pr ? { number: pr.number, url: pr.url } : null;
}

/**
 * Pushes a tree's branch and opens its pull request if it has none. Nothing happens when the branch has no
 * commits of its own. Refused, with a message mentioning @human, when the push would not fast-forward or the
 * branch changes GitHub workflows.
 */
async function sync(rootId: number): Promise<Pr | null> {
  const root = board.getTask(rootId) as board.Task;
  const repo = await repoOf(root);
  if (!repo) return null;
  const branch = branchOf(rootId);
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return null;
  }
  const say = (body: string) => board.addMessage(rootId, "system", body);
  const forge = await forgeOf(repo);
  try {
    const base = await forge.baseBranch(repo);
    await git(repo, ["fetch", "--quiet", "origin", `refs/heads/${base}:refs/remotes/origin/${base}`]);
    // one commit, settled now: what is checked below is exactly what gets pushed, whatever lands on the branch meanwhile
    const sha = await git(repo, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    const ahead = Number(await git(repo, ["rev-list", "--count", `origin/${base}..${sha}`]));
    if (!ahead) return null;
    const blocked = protectedFiles(await changedFiles(repo, base, sha), await ciPatterns(repo, base));
    if (blocked.length) {
      say(
        `@human the board will not push ${branch}: it changes ${blocked.join(", ")}. A CI workflow or pipeline on a pushed branch runs with the repository's secrets, and agent settings, git hooks and .envrc run on your machine and in every later run, so push it yourself after reading it.`,
      );
      return null;
    }
    const pushedBefore = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).catch(() => "");
    // never forced: a push that would rewrite the remote branch is refused by git
    await git(repo, ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`]);
    if (forge.name === "server") {
      // no pull request on a plain server: the branch is there for the person to merge
      if (!pushedBefore) say(`Pushed ${branch} to ${forge.url}: merge it on the server when you are happy with it.`);
      return null;
    }
    const existing = await forge.find(repo, branch, base);
    if (existing) {
      if (existing.url !== root.pr_url) board.setPrUrl(rootId, existing.url);
      return existing;
    }
    const body = `${root.description || root.title}\n\n---\nOpened by GoatBoard for task #${rootId}.`;
    const pr = await forge.create(repo, branch, base, root.title, body);
    board.setPrUrl(rootId, pr.url);
    say(`Opened ${forge.noun} ${pr.url}`);
    return pr;
  } catch (e) {
    say(`@human could not push ${branch} or open its ${forge.noun}: ${(e as Error).message}`);
    return null;
  }
}

const queue = new Map<number, Promise<unknown>>();

/** One sync at a time per tree; a call while one runs waits for it and then syncs again. */
export function syncPr(rootId: number): Promise<Pr | null> {
  const prev = queue.get(rootId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => sync(rootId));
  queue.set(rootId, next);
  next.finally(() => queue.get(rootId) === next && queue.delete(rootId)).catch(() => {});
  return next;
}

// ---------- merging ----------

const short = (sha: string | null) => (sha ?? "").slice(0, 7);

/**
 * What can be checked synchronously about a merge request: merging is on, a top-level task in review with no merge
 * pending and, for an agent, claimed by it for review and not worked on by it. Run before anything is recorded.
 */
export function checkMergeRequest(taskId: number, agent: string, opts: { trusted: boolean }) {
  if (!merging()) throw new board.BoardError('merging is off: the person can turn it on in Settings → Pull requests ("ask" or "auto")', 403);
  const t = board.getTask(taskId);
  if (t.parent_id)
    throw new board.BoardError(
      `task ${taskId} is a subtask: merge its top-level task #${rootOf(taskId).id}, whose pull request has the whole branch`,
    );
  if (t.status !== "review") throw new board.BoardError(`task ${taskId} is ${t.status}: only a task in review can be merged`, 409);
  if (t.merge_state === "requested" || t.merge_state === "approved")
    throw new board.BoardError(`a merge of task ${taskId} is already ${t.merge_state}`, 409);

  const tree = board.subtreeIds(taskId);
  if (!opts.trusted) {
    if (t.claimed_by !== agent) throw new board.BoardError(`claim task ${taskId} for review before merging it`, 409);
    if (board.workedOn(agent, tree)) throw new board.BoardError(`${agent} worked on task ${taskId}: another agent has to review and merge it`, 403);
  }
  return { t, tree };
}

/**
 * An agent (or the person) asks for a top-level task's pull request to be merged. Everything that can be checked
 * now is checked now, and the answer says what is wrong; the merge itself happens later, in processMerges, once the
 * person approves (ask mode; the person's own request counts as approval) and the pull request's checks pass.
 * The commit merged is the one the branch points at now: the one that was reviewed.
 */
export async function requestMerge(taskId: number, agent: string, opts: { trusted: boolean; expect?: string | null }, note?: string) {
  const { t, tree } = checkMergeRequest(taskId, agent, opts);
  const open = tree.filter((id) => id !== taskId && board.getTask(id).status !== "done");
  if (open.length) throw new board.BoardError(`subtasks not done yet: ${open.map((id) => `#${id}`).join(", ")}`, 409);
  const repo = await repoOf(t);
  if (!repo) throw new board.BoardError(`task ${taskId} is not on a git repository`);
  if (isMirror(repo)) throw new board.BoardError(`${NO_MERGE}; a reviewer approves by setting the task to done`, 409);
  const branch = branchOf(taskId);
  let sha: string;
  try {
    sha = await git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  } catch {
    throw new board.BoardError(`${branch} does not exist`, 409);
  }
  if (opts.expect && sha !== opts.expect)
    throw new board.BoardError(`${branch} moved to ${short(sha)} after the review of ${short(opts.expect)}: it needs a new review`, 409);
  const wt = worktreeOf(t);
  if (wt && existsSync(wt)) {
    try {
      pinWorktree(repo, wt);
    } catch (e) {
      throw new board.BoardError(`the task's worktree is not a worktree of ${repo} any more: ${(e as Error).message}`, 409);
    }
  }
  if (wt && existsSync(wt) && (await git(wt, ["status", "--porcelain"])))
    throw new board.BoardError(`the worktree has uncommitted changes: commit or discard them first (${wt})`, 409);

  const approved = opts.trusted || prMode() === "auto";
  board.setMerge(taskId, { state: approved ? "approved" : "requested", by: agent, sha }, agent);
  const what = `${t.pr_url ?? branch} at ${short(sha)}${note ? `: ${note}` : ""}`;
  board.addMessage(
    taskId,
    agent,
    approved
      ? `Merge requested for ${what}. The board merges it once its checks pass.`
      : `@human I ask to merge ${what}. Approve it from the task, or call it off.`,
  );
  void processMerges();
  return { merge_state: approved ? "approved" : "requested", sha };
}

/** The person approves a requested merge. */
export function approveMerge(taskId: number, actor = "human") {
  const t = board.getTask(taskId);
  if (t.merge_state !== "requested") throw new board.BoardError(`task ${taskId} has no merge waiting for approval`, 409);
  board.setMerge(taskId, { state: "approved", by: t.merge_by ?? undefined, sha: t.merge_sha ?? undefined }, actor);
  board.addMessage(taskId, actor, `Approved the merge of ${short(t.merge_sha)}.`);
  board.markHandled(taskId, actor);
  void processMerges();
}

/** Calls off a requested or approved merge; the task stays in review. */
export function cancelMerge(taskId: number, actor = "human") {
  const t = board.getTask(taskId);
  if (t.merge_state !== "requested" && t.merge_state !== "approved") throw new board.BoardError(`task ${taskId} has no merge pending`, 409);
  board.setMerge(taskId, null, actor);
  board.addMessage(taskId, actor, "Called off the merge.");
}

/** Ends a merge that cannot go ahead: the task moves on with the reason in its thread. */
function fail(t: board.Task, status: board.Status, reason: string) {
  board.setMerge(t.id, null);
  board.updateTask(t.id, { status }, "system", `merge of ${short(t.merge_sha)} stopped: ${reason}`);
}

/** The state of a pull request's checks: gh exits non-zero while any is pending or failing, with the list on stdout. */
async function checks(repo: string, n: number, fields = "name,bucket"): Promise<{ name: string; bucket: string }[]> {
  try {
    const { stdout } = await exec("gh", ["pr", "checks", String(n), "--json", fields], {
      cwd: repo,
      env: { ...ENV, PATH: process.env.PATH },
      timeout: 120_000,
    });
    return JSON.parse(stdout || "[]");
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    if (/no checks reported/i.test(err.stderr ?? "")) return [];
    if (err.stdout?.trim().startsWith("[")) return JSON.parse(err.stdout);
    throw new Error(`gh pr checks: ${(err.stderr ?? "").trim().split("\n").pop()}`);
  }
}

async function mergeOne(t: board.Task) {
  const repo = await repoOf(t);
  if (!repo) return fail(t, "blocked", "@human the task is no longer on a git repository");
  const branch = branchOf(t.id);
  const now = await git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]).catch(() => "");
  if (now !== t.merge_sha) return fail(t, "review", `${branch} changed since the merge was asked for (now ${short(now)}): it needs another review`);
  const forge = await forgeOf(repo);
  const pr = await syncPr(t.id);
  if (!pr) return fail(t, "blocked", `@human there is no ${forge.noun} to merge (see the messages above)`);
  const view = await forge.view(repo, pr.number);
  if (view.state !== "open") return fail(t, "blocked", `@human ${forge.noun} ${pr.url} is ${view.state}`);
  if (view.head !== t.merge_sha) return fail(t, "review", `the ${forge.noun}'s head is ${short(view.head)}, not the reviewed commit`);
  if (view.conflict) return fail(t, "blocked", `@human ${pr.url} conflicts with its base branch`);
  if (view.blocked) return fail(t, "blocked", `@human ${pr.url} cannot be merged yet: ${view.blocked}`);
  const hasCi = await git(repo, ["cat-file", "-e", `${t.merge_sha}:.gitlab-ci.yml`]).then(
    () => true,
    () => false,
  );
  const list = await forge.checks(repo, pr.number, t.merge_sha!, hasCi);
  const failed = list.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
  if (failed.length) return fail(t, "todo", `checks failed on ${pr.url}: ${failed.map((c) => c.name).join(", ")}`);
  if (view.unknown || list.some((c) => c.bucket === "pending")) {
    if (Date.now() - (t.merge_at ?? 0) > CHECKS_TIMEOUT_MS) fail(t, "blocked", `@human the checks of ${pr.url} were still pending after an hour`);
    return; // try again on the next pass
  }
  // the forge refuses if the head moved since the checks above; never an admin override, so branch protection holds
  await forge.merge(repo, pr.number, t.merge_sha!);
  board.setMerge(t.id, { state: "merged" });
  board.updateTask(t.id, { status: "done" }, "system", `merged ${pr.url} (${short(t.merge_sha)})`);
  const wt = worktreeOf(t);
  if (wt && existsSync(wt)) await git(repo, ["worktree", "remove", wt]).catch(() => {});
}

let processing: Promise<void> | null = null;
let again = false;

/**
 * Merges every approved request whose pull request is ready; the rest wait for the next pass. One pass at a time:
 * a call during a pass makes another one follow it, and its promise settles after that one.
 */
export function processMerges(): Promise<void> {
  if (processing) {
    again = true;
    return processing;
  }
  processing = (async () => {
    // start after `processing` is set, or a pass with nothing to await would end before it and leave it set
    await null;
    try {
      do {
        again = false;
        if (!merging()) return;
        for (const t of board.approvedMerges()) {
          try {
            await mergeOne(t);
          } catch (e) {
            fail(t, "blocked", `@human ${(e as Error).message}`);
          }
        }
      } while (again);
    } finally {
      processing = null;
    }
  })();
  return processing;
}
