import { execFile } from "node:child_process";
import * as credentials from "./credentials.ts";
import * as board from "./db.ts";
import { clean, getFinding, type ImportResult, importFindings, SEVERITIES, type Severity } from "./findings.ts";
import { forgeOf, repoOf, rootOf } from "./github.ts";
import { parseRemote } from "./gitlab.ts";

/**
 * Devin Security (https://devin.ai/security), through its v3 API:
 *
 * - its findings become tasks, like a scanner's report (format "devin" in findings.ts), on demand or on a schedule;
 * - the person can ask Devin to fix a finding it reported (remediate), or hand a task to a Devin session;
 * - the board follows those sessions and posts what they did (pull requests, a wait for the person) in the task.
 *
 * Only the person: Devin works in Devin's cloud, with Devin's credentials, and every session costs credits. No agent
 * of the board can call Devin, and its key never reaches a run. The key and organization come from DEVIN_API_KEY and
 * DEVIN_ORG_ID (dropped by runner/env.ts's agentEnv), or else from Settings, where they are kept encrypted
 * (credentials.ts).
 */

export const API = () => (process.env.DEVIN_API_URL ?? "https://api.devin.ai").replace(/\/+$/, "");
interface Saved extends Record<string, string> {
  api_key: string;
  org_id: string;
}
const fromEnv = () => !!process.env.DEVIN_API_KEY;
const saved = () => (fromEnv() ? null : credentials.read<Saved>("devin"));
const key = () => (fromEnv() ? (process.env.DEVIN_API_KEY ?? "") : (saved()?.api_key ?? ""));
const org = () => (fromEnv() ? (process.env.DEVIN_ORG_ID ?? "") : (saved()?.org_id ?? ""));
const KEY = /^cog_[A-Za-z0-9_-]{8,500}$/;

/** Whether the board can talk to Devin: an API key and an organization id, from its environment or saved in Settings. */
export const configured = () => KEY.test(key()) && ORG.test(org());
const ORG = /^[A-Za-z0-9_-]{1,100}$/;
/** Ids Devin hands back, before they go into a path. */
const ID = /^[A-Za-z0-9_-]{1,100}$/;
/** owner/repo, group/subgroup/repo: how Devin names repositories. */
const REPO = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/;

export class DevinError extends board.BoardError {}

/** One call to the API. Errors carry Devin's status and its short reason, never the key. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!configured()) throw new DevinError("Devin is not set up: add its API key and organization in Settings → Integrations", 400);
  return request<T>({ key: key(), org: org() }, method, path, body);
}

async function request<T>(to: { key: string; org: string }, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API()}/v3/organizations/${encodeURIComponent(to.org)}${path}`, {
      method,
      headers: { Authorization: `Bearer ${to.key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new DevinError(`could not reach Devin at ${API()}: ${(e as Error).message}`, 502);
  }
  const text = await res.text();
  if (!res.ok) {
    let reason = text;
    try {
      const j = JSON.parse(text);
      reason = j.detail?.toString?.() ?? j.message ?? j.error ?? text;
    } catch {}
    throw new DevinError(
      // the key out first: clean() could cut or change it, and then it would no longer be found
      `Devin answered ${res.status}: ${clean(String(reason).split(to.key).join("…"), 200) || res.statusText}`,
      res.status === 404 ? 404 : res.status === 409 ? 409 : 502,
    );
  }
  return (text ? JSON.parse(text) : {}) as T;
}

// ---------- settings ----------

export interface DevinRepo {
  /** how Devin names it: owner/repo */
  repo_name: string;
  /** the board's working directory for its tasks */
  workdir: string;
}
export interface DevinSettings {
  /** repositories whose findings the board syncs */
  repos: DevinRepo[];
  /** how often, in minutes; 0 only on demand */
  sync_minutes: number;
  /** findings below this severity are left out */
  min_severity: Severity;
  /** the most ACUs (Devin's credits) one session the board starts may use; null for Devin's own limit */
  max_acu: number | null;
}
const DEFAULTS: DevinSettings = { repos: [], sync_minutes: 0, min_severity: "low", max_acu: 10 };

export const getSettings = (): DevinSettings => ({ ...DEFAULTS, ...board.getSetting<Partial<DevinSettings>>("devin", {}) });

export function setSettings(patch: Partial<DevinSettings>): DevinSettings {
  const next = { ...getSettings() };
  if (patch.repos !== undefined) {
    if (!Array.isArray(patch.repos) || patch.repos.length > 50) throw new board.BoardError("repos must be a list of at most 50");
    next.repos = patch.repos.map((r) => {
      const repo_name = String(r?.repo_name ?? "").trim();
      const workdir = String(r?.workdir ?? "").trim();
      if (!REPO.test(repo_name) || repo_name.length > 200) throw new board.BoardError(`not a repository name: ${repo_name} (owner/repo)`);
      if (!workdir || workdir.length > 500) throw new board.BoardError(`${repo_name} needs a working directory`);
      return { repo_name, workdir };
    });
  }
  if (patch.sync_minutes !== undefined) {
    const n = Number(patch.sync_minutes);
    if (!Number.isInteger(n) || (n !== 0 && (n < 15 || n > 24 * 60))) throw new board.BoardError("sync_minutes is 0 (on demand) or 15 to 1440");
    next.sync_minutes = n;
  }
  if (patch.min_severity !== undefined) {
    if (!SEVERITIES.includes(patch.min_severity)) throw new board.BoardError(`invalid min_severity: ${patch.min_severity}`);
    next.min_severity = patch.min_severity;
  }
  if (patch.max_acu !== undefined) {
    const n = patch.max_acu === null ? null : Number(patch.max_acu);
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 1000)) throw new board.BoardError("max_acu is a whole number from 1 to 1000, or null");
    next.max_acu = n;
  }
  board.setSetting("devin", next);
  return next;
}

/** What the UI and the API show: never the key. */
/**
 * Saves a key and organization typed in Settings, unless Devin turns them down: the board lists one session with them
 * first. A key in the environment wins, and is changed there.
 */
export async function setCredentials(input: { api_key?: unknown; org_id?: unknown }) {
  if (fromEnv()) throw new board.BoardError("the key comes from DEVIN_API_KEY in the board's environment: change it there", 409);
  const k = typeof input.api_key === "string" ? input.api_key.trim() : "";
  const o = typeof input.org_id === "string" ? input.org_id.trim() : "";
  if (!KEY.test(k)) throw new board.BoardError("paste the whole API key Devin showed you: it starts with cog_");
  if (!ORG.test(o)) throw new board.BoardError("the organization id is on Devin's API settings page, such as org-…");
  try {
    await request({ key: k, org: o }, "GET", "/sessions?limit=1");
  } catch (e) {
    // turned down (bad key, no access, unknown organization) or no answer is a no; another error says nothing of the key
    if (/^Devin answered (401|403|404)\b|^could not reach/.test((e as Error).message))
      throw new board.BoardError(
        /^could not reach/.test((e as Error).message)
          ? `The board could not check the key: ${(e as Error).message}`
          : `Devin did not take this key and organization: ${(e as Error).message}`,
        400,
      );
  }
  credentials.save("devin", { api_key: k, org_id: o });
  return state();
}

export function removeCredentials() {
  if (fromEnv()) throw new board.BoardError("the key comes from DEVIN_API_KEY in the board's environment: remove it there", 409);
  credentials.remove("devin");
  return state();
}

export const state = () => ({
  configured: configured(),
  org_id: configured() ? org() : null,
  credentials: { source: fromEnv() ? "env" : credentials.status("devin"), hint: configured() ? credentials.hint(key()) : null },
  ...getSettings(),
  sessions: listSessions(),
});

// ---------- findings ----------

interface Page {
  items: unknown[];
  end_cursor: string | null;
  has_next_page: boolean;
}

/** Every security finding Devin has on a repository, page by page (at most 50 pages of 200). */
export async function fetchFindings(repo_name: string): Promise<unknown[]> {
  if (!REPO.test(repo_name)) throw new board.BoardError(`not a repository name: ${repo_name}`);
  const items: unknown[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ first: "200", scan_type: "security", repo_name });
    if (after) q.set("after", after);
    const p: Page = await call<Page>("GET", `/code-scans/findings?${q}`);
    if (!Array.isArray(p.items)) throw new DevinError("Devin's answer has no items", 502);
    items.push(...p.items);
    if (!p.has_next_page || !p.end_cursor) return items;
    after = p.end_cursor;
  }
  throw new DevinError(`${repo_name} has over 10,000 findings: import them from a file instead`, 502);
}

/**
 * Imports Devin's findings for one repository, like a scan: new ones become tasks, Devin's resolved ones verify the
 * board's fixes, dismissed ones are muted.
 */
export async function syncRepo(r: DevinRepo, actor = "human"): Promise<ImportResult> {
  const items = await fetchFindings(r.repo_name);
  const res = importFindings(
    {
      report: JSON.stringify({ items, end_cursor: null, has_next_page: false }),
      format: "devin",
      workdir: r.workdir,
      min_severity: getSettings().min_severity,
    },
    actor,
  );
  board.emit("devin.synced", actor, null, { repo_name: r.repo_name, created: res.created.length, verified: res.verified.length });
  return res;
}

/** Syncs every configured repository; one failing does not stop the others. */
export async function syncAll(actor = "human") {
  const out: { repo_name: string; result?: ImportResult; error?: string }[] = [];
  for (const r of getSettings().repos) {
    try {
      out.push({ repo_name: r.repo_name, result: await syncRepo(r, actor) });
    } catch (e) {
      out.push({ repo_name: r.repo_name, error: (e as Error).message });
    }
  }
  return out;
}

// ---------- sessions ----------

board.db.exec(`
  CREATE TABLE IF NOT EXISTS devin_sessions (
    session_id TEXT PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    url TEXT,
    status TEXT,
    detail TEXT,
    prs TEXT NOT NULL DEFAULT '[]',
    acus REAL,
    open INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    checked_at INTEGER
  );
`);

export interface DevinSession {
  session_id: string;
  task_id: number;
  kind: "remediate" | "task";
  url: string | null;
  status: string | null;
  detail: string | null;
  prs: string;
  acus: number | null;
  open: number;
  created_at: number;
  checked_at: number | null;
}

export const listSessions = (taskId?: number) =>
  (taskId == null
    ? board.db.prepare("SELECT * FROM devin_sessions ORDER BY created_at DESC LIMIT 100").all()
    : board.db.prepare("SELECT * FROM devin_sessions WHERE task_id = ? ORDER BY created_at DESC").all(taskId)) as unknown as DevinSession[];

function track(taskId: number, kind: DevinSession["kind"], sessionId: string, url: string | null) {
  board.db
    .prepare("INSERT OR IGNORE INTO devin_sessions (session_id, task_id, kind, url, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(sessionId, taskId, kind, url, Date.now());
}

const link = (v: unknown) => {
  const s = typeof v === "string" ? v : "";
  return /^https:\/\/[!#-;=?-~]+$/.test(s) && s.length < 300 && !s.includes("@") ? s : null;
};

/** Asks Devin to fix a finding it reported: the task's finding must come from a Devin sync. */
export async function remediate(taskId: number) {
  const f = getFinding(taskId);
  if (!f) throw new board.BoardError(`task ${taskId} is not a finding`, 404);
  const ref = (() => {
    try {
      return JSON.parse(f.ref ?? "") as { finding_id?: string; scan_id?: string };
    } catch {
      return {};
    }
  })();
  if (f.tool !== "Devin" || !ref.finding_id || !ID.test(ref.finding_id) || !ref.scan_id || !ID.test(ref.scan_id))
    throw new board.BoardError("Devin can only fix the findings it reported: sync them from Devin first", 409);
  if (listSessions(taskId).some((s) => s.open)) throw new board.BoardError("Devin is already working on this task", 409);
  const r = await call<{ finding_id: string; session_id: string }>(
    "POST",
    `/code-scans/${encodeURIComponent(ref.scan_id)}/findings/${encodeURIComponent(ref.finding_id)}/remediate`,
    {},
  );
  if (!ID.test(String(r.session_id ?? ""))) throw new DevinError("Devin did not say which session fixes it", 502);
  track(taskId, "remediate", r.session_id, null);
  board.addMessage(taskId, "human", `Asked Devin to fix this finding (session ${r.session_id}). The board posts what it does here.`);
  void pollSessions();
  return { session_id: r.session_id };
}

/** The repository a task's tree is in, as Devin names it: owner/repo from its origin on GitHub or GitLab. */
async function repoName(taskId: number): Promise<string | null> {
  const root = rootOf(taskId);
  const configuredRepo = getSettings().repos.find((r) => r.workdir === root.workdir);
  if (configuredRepo) return configuredRepo.repo_name;
  const repo = await repoOf(root);
  if (!repo) return null;
  const forge = await forgeOf(repo);
  if (forge.name === "server") return null;
  const url = await new Promise<string>((ok) =>
    execFile("git", ["-C", repo, "config", "--get", "remote.origin.url"], (e, out) => ok(e ? "" : out.trim())),
  );
  return parseRemote(url)?.path ?? null;
}

/**
 * Hands a task to a new Devin session: its title and description as the prompt, on the task's repository. Devin
 * works there with its own access and opens its own pull request; the board follows the session.
 */
export async function handOff(taskId: number, note?: string) {
  const t = board.getTask(taskId);
  if (listSessions(taskId).some((s) => s.open)) throw new board.BoardError("Devin is already working on this task", 409);
  const repo = await repoName(taskId);
  const prompt = [
    `Task #${t.id} from GoatBoard: ${t.title}`,
    t.description,
    note ? `Notes from the person: ${note}` : "",
    repo ? `Work in the repository ${repo} and open a pull request with the fix.` : "Report what you did.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const s = getSettings();
  const body: Record<string, unknown> = {
    prompt: prompt.slice(0, 30_000),
    title: clean(t.title, 120),
    tags: ["goatboard", `goatboard-task-${t.id}`],
    structured_output_required: false,
  };
  if (repo) body.repos = [repo];
  if (s.max_acu) body.max_acu_limit = s.max_acu;
  const r = await call<{ session_id: string; url?: string }>("POST", "/sessions", body);
  if (!ID.test(String(r.session_id ?? ""))) throw new DevinError("Devin did not say which session it started", 502);
  const url = link(r.url);
  track(taskId, "task", r.session_id, url);
  board.addMessage(
    taskId,
    "human",
    `Handed this task to Devin${repo ? ` on ${repo}` : ""}: ${url ?? r.session_id}. The board posts what it does here.`,
  );
  void pollSessions();
  return { session_id: r.session_id, url };
}

/** Stops following a session (Devin's session itself goes on; stop it in Devin). */
export function forget(sessionId: string) {
  board.db.prepare("UPDATE devin_sessions SET open = 0 WHERE session_id = ?").run(sessionId);
}

const DONE = new Set(["exit", "error"]);
/** Waits Devin reports that only a person can end: said once, with a mention. */
const NEEDS_PERSON = new Set([
  "waiting_for_user",
  "waiting_for_approval",
  "usage_limit_exceeded",
  "out_of_credits",
  "out_of_quota",
  "no_quota_allocation",
  "payment_declined",
  "org_usage_limit_exceeded",
  "user_usage_limit_exceeded",
  "total_session_limit_exceeded",
  "contract_expired",
]);
const GIVE_UP_MS = 7 * 24 * 3600_000;

interface SessionResponse {
  session_id: string;
  url?: string;
  status?: string;
  status_detail?: string | null;
  pull_requests?: { pr_url: string; pr_state: string | null }[];
  acus_consumed?: number;
}

/** Looks at one session and tells the task what changed: pull requests, a wait for the person, the end. */
async function check(s: DevinSession) {
  const id = s.session_id.startsWith("devin-") ? s.session_id : `devin-${s.session_id}`;
  const r = await call<SessionResponse>("GET", `/sessions/${encodeURIComponent(id)}`);
  const status = String(r.status ?? "");
  const detail = r.status_detail ? String(r.status_detail) : null;
  const url = link(r.url) ?? s.url;
  const known = new Set(JSON.parse(s.prs) as string[]);
  const say = (body: string) => board.addMessage(s.task_id, "system", body);
  for (const pr of Array.isArray(r.pull_requests) ? r.pull_requests : []) {
    const u = link(pr?.pr_url);
    if (u && !known.has(u)) {
      known.add(u);
      say(`@human Devin opened ${u}. Review it there: the board does not merge Devin's pull requests.`);
    }
  }
  if (detail && detail !== s.detail && NEEDS_PERSON.has(detail))
    say(`@human Devin's session needs you (${detail.replaceAll("_", " ")}): ${url ?? id}`);
  const done = DONE.has(status) || Date.now() - s.created_at > GIVE_UP_MS;
  if (done)
    say(
      status === "error"
        ? `@human Devin's session ended with an error: ${url ?? id}`
        : `Devin's session ended (${typeof r.acus_consumed === "number" ? `${r.acus_consumed} ACUs` : "done"}): ${url ?? id}`,
    );
  board.db
    .prepare("UPDATE devin_sessions SET url = ?, status = ?, detail = ?, prs = ?, acus = ?, open = ?, checked_at = ? WHERE session_id = ?")
    .run(
      url,
      status,
      detail,
      JSON.stringify([...known]),
      typeof r.acus_consumed === "number" ? r.acus_consumed : null,
      done ? 0 : 1,
      Date.now(),
      s.session_id,
    );
}

let polling: Promise<void> | null = null;
/** Checks every open session once; one at a time. */
export function pollSessions(): Promise<void> {
  if (polling) return polling;
  polling = (async () => {
    if (!configured()) return;
    const open = board.db.prepare("SELECT * FROM devin_sessions WHERE open = 1").all() as unknown as DevinSession[];
    for (const s of open)
      await check(s).catch((e) => {
        // a session Devin still does not know after ten minutes is not followed any more; other errors are tried again
        if (e instanceof DevinError && e.code === 404 && Date.now() - s.created_at > 10 * 60_000) forget(s.session_id);
        else console.error("[devin]", (e as Error).message);
      });
  })().finally(() => {
    polling = null;
  });
  return polling;
}

let timer: ReturnType<typeof setInterval> | null = null;
let lastSync = 0;

/** Every minute: follow open sessions, and sync findings when it is time. */
export function startDevin() {
  if (timer) return;
  timer = setInterval(() => {
    if (!configured()) return;
    void pollSessions();
    const every = getSettings().sync_minutes;
    if (every && Date.now() - lastSync >= every * 60_000) {
      lastSync = Date.now();
      void syncAll("devin").catch((e) => console.error("[devin]", e));
    }
  }, 60_000);
  timer.unref();
}

export function stopDevin() {
  if (timer) clearInterval(timer);
  timer = null;
}
