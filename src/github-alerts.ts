import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as board from "./db.ts";
import { clean, GITHUB_SOURCES, type GithubSource, type ImportResult, importFindings, SEVERITIES, type Severity } from "./findings.ts";
import { GIT_REPO_VARS } from "./github.ts";

/**
 * GitHub's security alerts (Dependabot, code scanning, secret scanning) as tasks, read with the person's own `gh`
 * login, on demand or on a schedule. Like a scanner's report (format "github" in findings.ts): an open alert is a task,
 * a dismissed one is muted, and one GitHub no longer reports open (fixed, or a secret revoked) verifies its done task.
 *
 * Only the person: the sync runs from the UI, the REST API or the CLI, never through MCP, and the board stores no
 * GitHub token of its own. A secret's value is never asked for (hide_secret=true) and never kept: only the fields the
 * board shows are read from GitHub's answer.
 */

const exec = promisify(execFile);
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_REPO_VARS.includes(k))),
  GH_PROMPT_DISABLED: "1",
  NO_COLOR: "1",
};

/** owner/repo, as GitHub names it. */
// never `.` or `..` as either part: the name goes into API paths
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
export const SOURCES = Object.keys(GITHUB_SOURCES) as GithubSource[];

export class GithubAlertsError extends board.BoardError {}

/** One `gh api` call: every page, one JSON value per line as the jq filter writes them. */
async function ghApi(path: string, query: Record<string, string>, jq: string): Promise<unknown[]> {
  const args = ["api", "--method", "GET", "--paginate", "-H", "X-GitHub-Api-Version: 2022-11-28", path];
  for (const [k, v] of Object.entries(query)) args.push("-f", `${k}=${v}`);
  args.push("--jq", jq);
  let stdout: string;
  try {
    ({ stdout } = await exec("gh", args, { env: { ...ENV, PATH: process.env.PATH }, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 }));
  } catch (e) {
    const err = e as { code?: string; stderr?: string; message: string };
    if (err.code === "ENOENT") throw new GithubAlertsError("gh is not installed: see https://cli.github.com", 502);
    const said = (err.stderr || err.message).trim().split("\n").filter(Boolean).pop() ?? "";
    throw new GithubAlertsError(clean(said.replace(/^gh: /, ""), 300) || "gh failed", 502);
  }
  return stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// Only what findings.ts reads. For secrets, `.secret` is left out on purpose, on top of hide_secret.
const JQ: Record<GithubSource, string> = {
  dependabot:
    ".[] | {number, state, html_url, dependency: {package: .dependency.package, manifest_path: .dependency.manifest_path, scope: .dependency.scope}, security_advisory: {ghsa_id: .security_advisory.ghsa_id, cve_id: .security_advisory.cve_id, summary: .security_advisory.summary, description: .security_advisory.description, severity: .security_advisory.severity, cwes: .security_advisory.cwes}, security_vulnerability: {severity: .security_vulnerability.severity, vulnerable_version_range: .security_vulnerability.vulnerable_version_range, first_patched_version: .security_vulnerability.first_patched_version}}",
  code_scanning:
    ".[] | {number, state, html_url, rule: {id: .rule.id, name: .rule.name, description: .rule.description, severity: .rule.severity, security_severity_level: .rule.security_severity_level, tags: .rule.tags}, tool: {name: .tool.name}, most_recent_instance: {location: .most_recent_instance.location, message: .most_recent_instance.message}}",
  secret_scanning: ".[] | {number, state, resolution, secret_type, secret_type_display_name, validity, push_protection_bypassed, html_url}",
};
/** How many open secrets get their files and lines looked up: one call each. */
const SECRET_LOCATIONS = 100;

/** Every alert of one kind GitHub would make a task of, or mute: open and dismissed (fixed ones are left out). */
async function fetchSource(repo: string, source: GithubSource): Promise<unknown[]> {
  const base = `repos/${repo}/${source.replace("_", "-")}/alerts`;
  const page = { per_page: "100" };
  if (source === "dependabot") return ghApi(base, { ...page, state: "open,dismissed,auto_dismissed" }, JQ.dependabot);
  if (source === "code_scanning")
    return [
      ...(await ghApi(base, { ...page, state: "open" }, JQ.code_scanning)),
      ...(await ghApi(base, { ...page, state: "dismissed" }, JQ.code_scanning)),
    ];
  const secrets = { ...page, hide_secret: "true" };
  const alerts = [
    ...(await ghApi(base, { ...secrets, state: "open" }, JQ.secret_scanning)),
    ...(await ghApi(base, { ...secrets, state: "resolved" }, JQ.secret_scanning)),
  ] as Record<string, unknown>[];
  let looked = 0;
  for (const a of alerts) {
    if (a.state !== "open" || !Number.isInteger(a.number) || looked++ >= SECRET_LOCATIONS) continue;
    a.locations = await ghApi(
      `${base}/${a.number}/locations`,
      { per_page: "10" },
      '.[] | select(.type == "commit") | {path: .details.path, start_line: .details.start_line}',
    ).catch(() => []);
  }
  return alerts;
}

// ---------- settings ----------

export interface GithubAlertsRepo {
  /** owner/repo */
  repo: string;
  /** the board's working directory for its tasks: usually your clone */
  workdir: string;
}
export interface GithubAlertsSettings {
  repos: GithubAlertsRepo[];
  /** which kinds of alert to read */
  sources: Record<GithubSource, boolean>;
  /** how often, in minutes; 0 only on demand */
  sync_minutes: number;
  /** alerts below this severity are left out */
  min_severity: Severity;
}
const DEFAULTS: GithubAlertsSettings = {
  repos: [],
  sources: { dependabot: true, code_scanning: true, secret_scanning: true },
  sync_minutes: 0,
  min_severity: "low",
};

export function getSettings(): GithubAlertsSettings {
  const saved = board.getSetting<Partial<GithubAlertsSettings>>("github_alerts", {});
  return { ...DEFAULTS, ...saved, sources: { ...DEFAULTS.sources, ...saved.sources } };
}

export function setSettings(patch: Partial<GithubAlertsSettings>): GithubAlertsSettings {
  if (!patch || typeof patch !== "object") throw new board.BoardError("expected an object");
  const next = getSettings();
  if (patch.repos !== undefined) {
    if (!Array.isArray(patch.repos) || patch.repos.length > 50) throw new board.BoardError("repos must be a list of at most 50");
    const seen = new Set<string>();
    next.repos = patch.repos.map((r) => {
      const repo = String(r?.repo ?? "")
        .trim()
        .replace(/^https:\/\/github\.com\//, "")
        .replace(/\.git$/, "");
      const workdir = String(r?.workdir ?? "").trim();
      if (!REPO.test(repo)) throw new board.BoardError(`not a repository: ${clean(repo, 100)} (owner/repo)`);
      if (!workdir || workdir.length > 500) throw new board.BoardError(`${repo} needs a working directory`);
      if (seen.has(repo.toLowerCase())) throw new board.BoardError(`${repo} is in the list twice`);
      seen.add(repo.toLowerCase());
      return { repo, workdir };
    });
  }
  if (patch.sources !== undefined) {
    if (!patch.sources || typeof patch.sources !== "object") throw new board.BoardError("sources must be an object");
    for (const [k, v] of Object.entries(patch.sources)) {
      if (!SOURCES.includes(k as GithubSource)) throw new board.BoardError(`unknown source: ${clean(k, 40)} (one of ${SOURCES.join(", ")})`);
      if (typeof v !== "boolean") throw new board.BoardError(`sources.${k} must be true or false`);
      next.sources[k as GithubSource] = v;
    }
  }
  if (patch.sync_minutes !== undefined) {
    const n = Number(patch.sync_minutes);
    if (!Number.isInteger(n) || (n !== 0 && (n < 15 || n > 24 * 60))) throw new board.BoardError("sync_minutes is 0 (on demand) or 15 to 1440");
    next.sync_minutes = n;
  }
  if (patch.min_severity !== undefined) {
    if (!SEVERITIES.includes(patch.min_severity)) throw new board.BoardError(`invalid min_severity: ${clean(String(patch.min_severity), 20)}`);
    next.min_severity = patch.min_severity;
  }
  board.setSetting("github_alerts", next);
  return next;
}

// ---------- gh login ----------

let login: { at: number; value: { ok: boolean; user: string | null; error: string | null } } | null = null;
/** Who gh is signed in as, checked at most every five minutes. */
export async function ghLogin(fresh = false) {
  if (!fresh && login && Date.now() - login.at < 5 * 60_000) return login.value;
  let value: { ok: boolean; user: string | null; error: string | null };
  try {
    const [user] = await ghApi("user", {}, "{login}");
    value = { ok: true, user: clean((user as { login?: string })?.login, 100) || null, error: null };
  } catch (e) {
    value = { ok: false, user: null, error: (e as Error).message };
  }
  login = { at: Date.now(), value };
  return value;
}

export const state = async () => ({ gh: await ghLogin(), ...getSettings(), last_sync: lastResults });

// ---------- syncing ----------

export interface SourceResult {
  ok: boolean;
  /** alerts read, open and dismissed */
  alerts?: number;
  /** why GitHub would not give them: not enabled on the repository, not allowed, gh not signed in… */
  error?: string;
}
export interface RepoSync {
  repo: string;
  at: number;
  sources: Partial<Record<GithubSource, SourceResult>>;
  result?: ImportResult;
  error?: string;
}
/** The last sync of each repository, for Settings. */
const lastResults: Record<string, RepoSync> = {};

/**
 * Reads one repository's alerts and imports them. A kind GitHub would not give is left out of the import, so its
 * earlier findings are not taken for fixed.
 */
export async function syncRepo(r: GithubAlertsRepo, actor = "human"): Promise<RepoSync> {
  const s = getSettings();
  const out: RepoSync = { repo: r.repo, at: Date.now(), sources: {} };
  const doc: Record<string, unknown> = { repo: r.repo };
  for (const source of SOURCES) {
    if (!s.sources[source]) continue;
    try {
      const alerts = await fetchSource(r.repo, source);
      doc[source] = alerts;
      out.sources[source] = { ok: true, alerts: alerts.length };
    } catch (e) {
      doc[source] = null;
      out.sources[source] = { ok: false, error: (e as Error).message };
    }
  }
  if (!Object.values(out.sources).some((x) => x?.ok)) {
    out.error = Object.keys(out.sources).length ? "GitHub gave none of the alerts asked for" : "every kind of alert is turned off";
  } else {
    out.result = importFindings(
      { report: JSON.stringify({ github_alerts: doc }), format: "github", workdir: r.workdir, min_severity: s.min_severity },
      actor,
    );
    board.emit("github_alerts.synced", actor, null, {
      repo: r.repo,
      created: out.result.created.length,
      verified: out.result.verified.length,
      sources: Object.fromEntries(Object.entries(out.sources).map(([k, v]) => [k, !!v?.ok])),
    });
  }
  lastResults[r.repo] = out;
  return out;
}

let running: Promise<RepoSync[]> | null = null;
/** Syncs every repository in the settings, or one of them; one at a time, and one failing does not stop the others. */
export function syncAll(actor = "human", only?: string): Promise<RepoSync[]> {
  const repos = getSettings().repos.filter((r) => !only || r.repo.toLowerCase() === only.toLowerCase());
  if (only && !repos.length) return Promise.reject(new board.BoardError(`${clean(only, 100)} is not in the GitHub alerts settings`, 404));
  if (running) return running.then(() => syncAll(actor, only));
  running = (async () => {
    const out: RepoSync[] = [];
    for (const r of repos) {
      try {
        out.push(await syncRepo(r, actor));
      } catch (e) {
        out.push({ repo: r.repo, at: Date.now(), sources: {}, error: (e as Error).message });
      }
    }
    return out;
  })().finally(() => {
    running = null;
  });
  return running;
}

let timer: ReturnType<typeof setInterval> | null = null;
let lastRun = 0;

/** Every minute: sync when it is time. */
export function startGithubAlerts() {
  if (timer) return;
  timer = setInterval(() => {
    const s = getSettings();
    if (!s.sync_minutes || !s.repos.length || Date.now() - lastRun < s.sync_minutes * 60_000) return;
    lastRun = Date.now();
    void syncAll("github").catch((e) => console.error("[github-alerts]", (e as Error).message));
  }, 60_000);
  timer.unref();
}

export function stopGithubAlerts() {
  if (timer) clearInterval(timer);
  timer = null;
}
