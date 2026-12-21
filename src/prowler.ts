import * as credentials from "./credentials.ts";
import * as board from "./db.ts";
import { clean, dismissFinding, getFinding, type ImportResult, importFindings, SEVERITIES, type Severity } from "./findings.ts";

/**
 * Prowler Cloud (https://cloud.prowler.com), through its JSON:API (https://api.prowler.com/api/v1/docs):
 *
 * - the latest failed findings of its providers become tasks, the same ones a Prowler OCSF report makes, so a fix is
 *   verified when Prowler stops reporting it and a finding muted in Prowler is muted here;
 * - the person can re-scan just a finding's resources (a partial scan) to check a fix, or mute a finding in Prowler;
 * - optionally, the board's progress on a finding shows in Prowler's triage.
 *
 * Only the person: the API key carries the person's permissions in Prowler, so no agent can reach these calls and
 * runs never get the key. It comes from PROWLER_API_KEY (dropped by runner.ts's agentEnv), or else from Settings,
 * where it is kept encrypted (credentials.ts) together with the API it belongs to.
 */

const DEFAULT_API = "https://api.prowler.com/api/v1";
interface Saved extends Record<string, string> {
  api_key: string;
  api_url: string;
}
const fromEnv = () => !!process.env.PROWLER_API_KEY;
const saved = () => (fromEnv() ? null : credentials.read<Saved>("prowler"));
/** The API in use: a saved key is only ever sent to the API it was saved with. */
export const API = () => (saved()?.api_url || process.env.PROWLER_API_URL || DEFAULT_API).replace(/\/+$/, "");
const key = () => (fromEnv() ? (process.env.PROWLER_API_KEY ?? "") : (saved()?.api_key ?? ""));
const KEY = /^[A-Za-z0-9._-]{16,500}$/;

/** Whether the board can talk to Prowler Cloud: an API key, from its environment or saved in Settings. */
export const configured = () => KEY.test(key());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ProwlerError extends board.BoardError {}

const JSONAPI = "application/vnd.api+json";

/** One call to the API. Errors carry Prowler's status and its first error's detail, never the key. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!configured()) throw new ProwlerError("Prowler Cloud is not set up: add an API key in Settings → Integrations", 400);
  return request<T>({ api: API(), key: key() }, method, path, body);
}

async function request<T>(to: { api: string; key: string }, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${to.api}${path}`, {
      method,
      headers: { Authorization: `Api-Key ${to.key}`, "Content-Type": JSONAPI, Accept: JSONAPI },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new ProwlerError(`could not reach Prowler at ${to.api}: ${(e as Error).message}`, 502);
  }
  const text = await res.text();
  if (!res.ok) {
    let reason = text;
    try {
      const j = JSON.parse(text);
      reason = j.errors?.[0]?.detail ?? j.detail ?? text;
    } catch {}
    const msg = clean(String(reason), 200).split(to.key).join("…") || res.statusText;
    throw new ProwlerError(`Prowler answered ${res.status}: ${msg}`, [404, 409].includes(res.status) ? res.status : 502);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

interface Resource<A = Record<string, unknown>> {
  id: string;
  type: string;
  attributes?: A;
  relationships?: Record<string, { data?: { id: string; type: string } | { id: string; type: string }[] | null }>;
}
interface Doc<A = Record<string, unknown>> {
  data: Resource<A>[] | Resource<A>;
  included?: Resource[];
  links?: { next?: string | null };
  meta?: { pagination?: { page?: number; pages?: number; count?: number } };
}

/** Every page of a list (page[size] 100, at most `max` pages), with what each page included. */
async function all(path: string, max = 100) {
  const data: Resource[] = [];
  const included: Resource[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let n = 1; n <= max; n++) {
    const doc = await call<Doc>("GET", `${path}${sep}page%5Bsize%5D=100&page%5Bnumber%5D=${n}`);
    const page = Array.isArray(doc.data) ? doc.data : [doc.data];
    data.push(...page);
    included.push(...(doc.included ?? []));
    const p = doc.meta?.pagination;
    const more = p?.pages ? n < p.pages : doc.links?.next ? true : page.length === 100;
    if (!more) return { data, included };
  }
  throw new ProwlerError(`more than ${max * 100} results: narrow the sync to fewer providers`, 502);
}

// ---------- settings ----------

export interface ProwlerSettings {
  /** provider ids to sync; empty for every connected provider */
  providers: string[];
  /** the working directory of the tasks: an infrastructure-as-code repository, or none */
  workdir: string | null;
  /** how often, in minutes; 0 only on demand */
  sync_minutes: number;
  /** findings below this severity are left out */
  min_severity: Severity;
  /** show the board's progress on a finding in Prowler's triage */
  triage: boolean;
}
const DEFAULTS: ProwlerSettings = { providers: [], workdir: null, sync_minutes: 0, min_severity: "low", triage: false };

export const getSettings = (): ProwlerSettings => ({ ...DEFAULTS, ...board.getSetting<Partial<ProwlerSettings>>("prowler", {}) });

export function setSettings(patch: Partial<ProwlerSettings>): ProwlerSettings {
  const next = { ...getSettings() };
  if (patch.providers !== undefined) {
    if (!Array.isArray(patch.providers) || patch.providers.length > 500 || !patch.providers.every((p) => UUID.test(String(p))))
      throw new board.BoardError("providers is a list of Prowler provider ids");
    next.providers = [...new Set(patch.providers.map(String))];
  }
  if (patch.workdir !== undefined) {
    const w = patch.workdir === null ? "" : String(patch.workdir).trim();
    if (w.length > 500) throw new board.BoardError("workdir is too long");
    next.workdir = w || null;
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
  if (patch.triage !== undefined) next.triage = patch.triage === true;
  board.setSetting("prowler", next);
  return next;
}

export const state = () => ({
  configured: configured(),
  api: API(),
  /** where the key comes from: the board's environment, Settings, or saved but unreadable (the board token changed) */
  credentials: { source: fromEnv() ? "env" : credentials.status("prowler"), hint: configured() ? credentials.hint(key()) : null },
  ...getSettings(),
});

/** The API URL a person typed: https, or http to this machine only, with no user name or password in it. */
function checkApi(raw: unknown): string {
  if (raw == null || raw === "") return DEFAULT_API;
  let u: URL;
  try {
    u = new URL(String(raw).trim());
  } catch {
    throw new board.BoardError("api_url must be a URL, such as https://api.prowler.com/api/v1");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new board.BoardError("api_url must use https (http only to this machine)");
  if (u.username || u.password || u.search || u.hash) throw new board.BoardError("api_url must be a plain URL, with no user name, password or query");
  return u.toString().replace(/\/+$/, "");
}

/**
 * Saves an API key typed in Settings, once Prowler accepts it: the board asks for one provider with it first. A key
 * in the environment wins, and is changed there.
 */
export async function setCredentials(input: { api_key?: unknown; api_url?: unknown }) {
  if (fromEnv()) throw new board.BoardError("the key comes from PROWLER_API_KEY in the board's environment: change it there", 409);
  const k = typeof input.api_key === "string" ? input.api_key.trim() : "";
  if (!KEY.test(k)) throw new board.BoardError("paste the whole API key Prowler showed you");
  const api = checkApi(input.api_url);
  try {
    await request({ api, key: k }, "GET", "/providers?page%5Bsize%5D=1");
  } catch (e) {
    const m = (e as Error).message;
    throw new board.BoardError(/^could not reach/.test(m) ? `The board could not check the key: ${m}` : `Prowler did not take this key: ${m}`, 400);
  }
  credentials.save("prowler", { api_key: k, api_url: api });
  return state();
}

export function removeCredentials() {
  if (fromEnv()) throw new board.BoardError("the key comes from PROWLER_API_KEY in the board's environment: remove it there", 409);
  credentials.remove("prowler");
  return state();
}

// ---------- providers and findings ----------

export interface Provider {
  id: string;
  type: string;
  uid: string;
  alias: string | null;
  connected: boolean | null;
}

/** Prowler's providers (cloud accounts, subscriptions, projects, clusters…). */
export async function listProviders(): Promise<Provider[]> {
  const { data } = await all("/providers", 10);
  return data.map((p) => {
    const a = (p.attributes ?? {}) as { provider?: string; uid?: string; alias?: string | null; connection?: { connected?: boolean | null } };
    return {
      id: p.id,
      type: clean(a.provider, 40),
      uid: clean(a.uid, 200),
      alias: a.alias ? clean(a.alias, 100) : null,
      connected: a.connection?.connected ?? null,
    };
  });
}

/** A provider's failed findings from its latest scan, each with its resources. */
export async function fetchLatest(p: Provider) {
  if (!UUID.test(p.id)) throw new board.BoardError(`not a provider id: ${p.id}`);
  const q = `filter%5Bprovider%5D=${p.id}&filter%5Bstatus%5D=FAIL&include=resources`;
  const { data, included } = await all(`/findings/latest?${q}`);
  const resources = new Map(included.filter((r) => r.type === "resources").map((r) => [r.id, { id: r.id, ...(r.attributes ?? {}) }]));
  return data.map((f) => {
    const rel = f.relationships?.resources?.data;
    const ids = (Array.isArray(rel) ? rel : rel ? [rel] : []).map((r) => r.id);
    return {
      id: f.id,
      attributes: f.attributes,
      resources: ids.map((id) => resources.get(id)).filter(Boolean),
      provider: { id: p.id, type: p.type, uid: p.uid, alias: p.alias },
    };
  });
}

/** The providers a sync covers: the ones in the settings, or every connected one. */
async function chosen(): Promise<Provider[]> {
  const ps = await listProviders();
  const want = getSettings().providers;
  return want.length ? ps.filter((p) => want.includes(p.id)) : ps.filter((p) => p.connected !== false);
}

/**
 * Imports the latest failed findings of the chosen providers, like a Prowler scan of each: new ones become tasks, ones
 * Prowler no longer reports verify the board's fixes, muted ones stay muted.
 */
export async function sync(actor = "human"): Promise<ImportResult & { providers: number }> {
  const providers = await chosen();
  const items = [];
  for (const p of providers) items.push(...(await fetchLatest(p)));
  const s = getSettings();
  const report = JSON.stringify({ prowler: { providers: providers.map((p) => ({ type: p.type, uid: p.uid })) }, items });
  const res = importFindings({ report, format: "prowler", workdir: s.workdir, min_severity: s.min_severity }, actor);
  board.emit("prowler.synced", actor, null, { providers: providers.length, created: res.created.length, verified: res.verified.length });
  return { ...res, providers: providers.length };
}

// ---------- acting on a finding ----------

interface Ref {
  finding_id?: string | null;
  finding_uid?: string;
  provider_id?: string | null;
  resource_uids?: string[];
}

/** The Prowler ids of a task's finding; it must come from a Prowler Cloud sync. */
function refOf(taskId: number): Ref & { finding_id: string; provider_id: string; finding_uid: string } {
  const f = getFinding(taskId);
  if (!f) throw new board.BoardError(`task ${taskId} is not a finding`, 404);
  let ref: Ref = {};
  try {
    ref = JSON.parse(f.ref ?? "");
  } catch {}
  if (f.tool !== "Prowler" || !ref.finding_id || !UUID.test(ref.finding_id) || !ref.provider_id || !UUID.test(ref.provider_id) || !ref.finding_uid)
    throw new board.BoardError("this is not a finding synced from Prowler Cloud: sync it first", 409);
  return ref as Ref & { finding_id: string; provider_id: string; finding_uid: string };
}

/**
 * Re-runs the finding's checks on its resources only (a partial scan). The next sync then verifies the fix, or
 * reopens the task. Prowler refuses while another scan of the provider is running or queued.
 */
export async function rescan(taskId: number) {
  const ref = refOf(taskId);
  const uids = (ref.resource_uids ?? []).filter(Boolean).slice(0, 10);
  if (!uids.length) throw new board.BoardError("the finding has no resource to re-scan: scan the provider in Prowler", 409);
  const r = await call<Doc<{ state?: string }>>("POST", "/scans", {
    data: {
      type: "scans",
      attributes: { name: clean(`GoatBoard task ${taskId}`, 100), resource_uids: uids },
      relationships: { provider: { data: { type: "providers", id: ref.provider_id } } },
    },
  }).catch((e: ProwlerError) => {
    if (e.code === 409) throw new board.BoardError("Prowler is already scanning this provider: try again when that scan ends", 409);
    throw e;
  });
  const scan = Array.isArray(r.data) ? r.data[0] : r.data;
  board.addMessage(
    taskId,
    "human",
    `Asked Prowler to re-scan ${uids.length === 1 ? uids[0] : `${uids.length} resources`} (scan ${clean(scan?.id, 40) || "queued"}). The next sync shows whether the fix holds.`,
  );
  board.emit("prowler.rescan", "human", taskId, { resources: uids.length });
  return { scan_id: scan?.id ?? null, resources: uids.length };
}

/** Mutes the finding in Prowler with a mute rule, and dismisses it on the board with the same reason. */
export async function mute(taskId: number, reason: string, actor = "human") {
  const ref = refOf(taskId);
  const why = clean(reason, 500);
  if (why.length < 3) throw new board.BoardError("say why, in a few words: Prowler keeps the reason with the mute rule");
  const t = board.getTask(taskId);
  await call("POST", "/mute-rules", {
    data: {
      type: "mute-rules",
      attributes: { name: clean(`GoatBoard #${taskId}: ${t.title}`, 100).padEnd(3, "."), reason: why, finding_ids: [ref.finding_id] },
    },
  });
  return dismissFinding(taskId, `${why} (muted in Prowler)`, actor);
}

// ---------- triage ----------

const TRIAGE: Partial<Record<board.Status, string>> = { in_progress: "remediating", review: "remediating", todo: "open", backlog: "open" };

/** Shows the board's progress in Prowler's triage: working on it is remediating, back in the queue is open. */
async function triage(taskId: number, status: board.Status) {
  const want = TRIAGE[status];
  if (!want) return;
  const ref = refOf(taskId);
  const path = `/findings/${encodeURIComponent(ref.finding_uid)}/triage`;
  const now = await call<Doc<{ status?: string }>>("GET", path);
  const d = Array.isArray(now.data) ? now.data[0] : now.data;
  if (!d || d.attributes?.status === want) return;
  await call("PATCH", path, {
    data: {
      type: "finding-triages",
      id: d.id,
      attributes: { status: want, note: clean(`GoatBoard task #${taskId} is ${status.replace("_", " ")}.`, 500) },
    },
  });
}

function onEvent(ev: board.BoardEvent) {
  if (ev.type !== "task.updated" || !ev.task_id || !configured() || !getSettings().triage) return;
  const { before, after } = ev.payload as { before: board.Task; after: board.Task };
  if (before.status === after.status) return;
  const f = getFinding(ev.task_id);
  if (f?.tool !== "Prowler" || f.dismissed_reason) return;
  triage(ev.task_id, after.status).catch((e) => console.error("[prowler] triage:", (e as Error).message));
}

// ---------- schedule ----------

let timer: ReturnType<typeof setInterval> | null = null;
let lastSync = 0;
let syncing = false;

export function startProwler() {
  if (timer) return;
  board.bus.on("event", onEvent);
  timer = setInterval(() => {
    const every = getSettings().sync_minutes;
    if (!configured() || !every || syncing || Date.now() - lastSync < every * 60_000) return;
    lastSync = Date.now();
    syncing = true;
    sync("prowler")
      .catch((e) => console.error("[prowler]", (e as Error).message))
      .finally(() => {
        syncing = false;
      });
  }, 60_000);
  timer.unref();
}

export function stopProwler() {
  if (timer) clearInterval(timer);
  timer = null;
  board.bus.off("event", onEvent);
}
