export const STATUSES = ["backlog", "todo", "in_progress", "review", "blocked", "done"] as const;
export type Status = (typeof STATUSES)[number];
export const TASK_TYPES = ["task", "feature", "bug", "epic"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

const AGENT_COLORS: Record<string, string> = {
  planner: "#a78bfa",
  dev: "#60a5fa",
  reviewer: "#fbbf24",
  review: "#fbbf24",
  human: "#34d399",
  system: "#6b7280",
};
const PALETTE = ["#f472b6", "#22d3ee", "#fb923c", "#a3e635", "#e879f9", "#2dd4bf", "#f87171"];

export function agentColor(name: string) {
  if (AGENT_COLORS[name]) return AGENT_COLORS[name];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export interface Task {
  id: number;
  title: string;
  description: string;
  status: Status;
  type: TaskType;
  /** lowercase, sorted */
  labels: string[];
  assignee: string | null;
  parent_id: number | null;
  priority: number;
  workdir: string | null;
  claimed_by: string | null;
  lease_until: number | null;
  created_by: string;
  attempts: number;
  pr_url: string | null;
  merge_state: "requested" | "approved" | "merged" | null;
  merge_by: string | null;
  merge_sha: string | null;
  created_at: number;
  updated_at: number;
  /** security gate: JSON list of the sensitive files its branch changes, and who gave each key */
  sensitive?: string | null;
  approved_by?: string | null;
  sec_approved_by?: string | null;
  /** set when the task tracks a security finding */
  finding_severity?: Severity | null;
  finding_kind?: string | null;
  finding_dismissed?: number | null;
}

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A scanner's finding, kept with the task created for it. */
export interface Finding {
  id: number;
  task_id: number;
  tool: string;
  kind: "code" | "dependency" | "secret" | "cloud" | "web";
  rule: string;
  severity: Severity;
  cwe: string | null;
  /** one place per line */
  location: string;
  dismissed_reason: string | null;
  dismissed_by: string | null;
  first_seen: number;
  last_seen: number;
  seen_count: number;
  closed_at?: number | null;
  verified_at?: number | null;
  gone_at?: number | null;
}

/** Where the board stands on security findings (GET /api/findings/metrics). */
export interface FindingMetrics {
  open: Record<Severity, number>;
  open_total: number;
  fixed: number;
  verified: number;
  dismissed: number;
  mean_days_to_fix: number | null;
  mean_days_to_fix_by_severity: Record<Severity, number | null>;
  sla_days: Record<Severity, number | null>;
  overdue: { task_id: number; severity: Severity; title: string; days_open: number }[];
  oldest_open: { task_id: number; severity: Severity; title: string; days_open: number } | null;
  last_30_days: { found: number; fixed: number };
}

export interface ImportResult {
  format: string;
  total: number;
  created: number[];
  reopened: number[];
  updated: number;
  dismissed: number;
  below_threshold: number;
  over_limit: number;
  muted: number;
  verified: number[];
  gone: number[];
}

export interface Message {
  id: number;
  task_id: number;
  author: string;
  kind: "comment" | "status" | "system";
  body: string;
  created_at: number;
}

export interface TaskDetail extends Task {
  depends_on: number[];
  subtasks: Task[];
  messages: Message[];
  finding: Finding | null;
}

export interface Agent {
  name: string;
  role?: string;
  description?: string;
  picks?: "todo" | "review";
  unassigned?: boolean;
  model?: string;
  enabled?: boolean;
  status: string;
  current_task: number | null;
  last_seen: number | null;
  configured: boolean;
  file?: string;
}

/** An agent definition as the editor reads and writes it (agents/<name>.md). */
export interface AgentConfig {
  name: string;
  role: string;
  description: string;
  picks: "todo" | "review";
  unassigned: boolean;
  can_merge?: boolean;
  /** "findings": takes only security findings on its own, and other agents leave those to it */
  scope?: "all" | "findings";
  /** may hand the board a scanner's report about the task it works on (board.import_findings) */
  can_import_findings?: boolean;
  engine: Engine;
  model?: string;
  sandbox?: "read-only" | "workspace-write";
  permission_mode: "default" | "acceptEdits" | "plan";
  allowed_tools: string[];
  timeout_min: number;
  max_budget_usd?: number;
  max_attempts: number;
  enabled: boolean;
  prompt: string;
  file?: string;
}

export interface Run {
  id: number;
  task_id: number;
  agent: string;
  kind: "work" | "review" | "mention";
  status: "running" | "done" | "failed" | "killed" | "timeout";
  pid: number | null;
  workdir: string | null;
  cost_usd: number | null;
  engine: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  exit_code: number | null;
  summary: string | null;
  started_at: number;
  ended_at: number | null;
}

/** What the board does on GitHub when a task reaches review. */
export type PrMode = "off" | "open" | "ask" | "auto";

export const ENGINES = ["claude", "codex", "gemini", "opencode", "copilot", "cursor"] as const;
/** The engines whose runs report tokens, so a daily token limit can apply to them: Copilot CLI reports none. */
export const TOKEN_ENGINES = ENGINES.filter((e) => e !== "copilot");
export type Engine = (typeof ENGINES)[number];

export interface RunnerState {
  enabled: boolean;
  concurrency: number;
  daily_budget_usd: number;
  pull_requests: PrMode;
  /** failed checks and reviews on a task's pull request come back to the task */
  pr_feedback: boolean;
  security_gate: boolean;
  sensitive_paths: string[];
  spent_today: number;
  /** tokens each engine may use a day; an engine that is absent has no limit */
  daily_token_limits: Partial<Record<Engine, number>>;
  /** tokens used today per engine, as each one reported them */
  tokens_today: Partial<Record<Engine, { in: number; out: number }>>;
  running: Run[];
}

export interface LogLine {
  kind: "init" | "text" | "tool" | "result" | "error" | "stderr";
  text: string;
}

export interface BoardEvent {
  id: number;
  type: string;
  task_id: number | null;
  actor: string;
  payload: any;
  created_at: number;
}

export interface InboxItem extends Message {
  task_title: string;
  task_status: Status;
  /** only in Needs you: a merge an agent asked for is approved right from the card */
  task_merge_state?: Task["merge_state"];
  /** a gated task waiting for the person's security approval */
  task_needs_security?: number;
}

/** A file a task's branch changes (src/diff.ts). */
export interface DiffFile {
  path: string;
  old_path?: string;
  status: "added" | "deleted" | "modified" | "renamed" | "copied" | "type_changed";
  additions: number;
  deletions: number;
  binary: boolean;
  mode: "file" | "executable" | "symlink" | "submodule";
  sensitive: boolean;
  patch: string | null;
  omitted?: "binary" | "large" | "budget" | "submodule";
}

export interface TaskDiff {
  task_id: number;
  root_id: number;
  branch: string;
  base: { ref: string; sha: string };
  head: string;
  merge: { state: "requested" | "approved"; sha: string; branch_head: string; moved: boolean } | null;
  files: DiffFile[];
  additions: number;
  deletions: number;
  truncated: boolean;
  uncommitted: number;
  worktree: string | null;
}

export const NOTIFY_KINDS = ["needs_you", "merge_approval", "blocked", "budget", "report"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

/** A notification from the board (src/notify.ts), sent live as the `notification` event. */
export interface BoardNotification {
  kind: NotifyKind | "test";
  task_id: number | null;
  title: string | null;
  actor: string;
  text: string;
  url: string;
  created_at: number;
  spent?: number;
  budget?: number;
  /** for a recurring report */
  report_id?: number;
  open_total?: number;
  overdue?: number;
  engine?: string;
  used?: number;
  limit?: number;
}

export interface NotifySettings {
  kinds: Record<NotifyKind, boolean>;
  /** where the webhook goes, never its whole URL */
  webhook: { url: string; format: "slack" | "discord" | "json" } | null;
  last_delivery: { at: number; ok: boolean; error?: string } | null;
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-actor": "human" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data as T;
}

export interface DevinRepo {
  repo_name: string;
  workdir: string;
}
export interface DevinSession {
  session_id: string;
  task_id: number;
  kind: "remediate" | "task";
  url: string | null;
  status: string | null;
  detail: string | null;
  /** JSON list of pull request URLs */
  prs: string;
  acus: number | null;
  open: number;
  created_at: number;
}
/** Where an integration's key comes from, and its last four characters; never the key itself. */
export interface CredentialState {
  source: "env" | "saved" | "unreadable" | null;
  hint: string | null;
}
export interface DevinState {
  configured: boolean;
  org_id: string | null;
  credentials: CredentialState;
  repos: DevinRepo[];
  sync_minutes: number;
  min_severity: string;
  max_acu: number | null;
  sessions: DevinSession[];
}
export interface DevinSync {
  repo_name: string;
  result?: { total: number; created: number[]; verified: number[] };
  error?: string;
}

export type GithubSource = "dependabot" | "code_scanning" | "secret_scanning";
export interface GithubSourceResult {
  ok: boolean;
  alerts?: number;
  error?: string;
}
export interface GithubAlertsSync {
  repo: string;
  at: number;
  sources: Partial<Record<GithubSource, GithubSourceResult>>;
  result?: { total: number; created: number[]; verified: number[]; muted: number };
  error?: string;
}
export interface GithubAlertsState {
  gh: { ok: boolean; user: string | null; error: string | null };
  repos: { repo: string; workdir: string }[];
  sources: Record<GithubSource, boolean>;
  sync_minutes: number;
  min_severity: string;
  last_sync: Record<string, GithubAlertsSync>;
}

export interface Template {
  id: number;
  name: string;
  title: string;
  description: string;
  type: TaskType;
  priority: number;
  assignee: string | null;
  workdir: string | null;
  labels: string[];
}
export type TemplateInput = Partial<Omit<Template, "id">>;

export type Cadence = { every: "hours"; hours: number } | { every: "day"; at: string } | { every: "week"; day: number; at: string };
export type ReportFormat = "pdf" | "html" | "md";
/** What a recurring report makes (src/report.ts). */
export interface ReportSchedule {
  format: ReportFormat;
  period_days: number;
  min_severity: Severity | null;
  workdir: string | null;
  labels: string[];
  lang: "en" | "es";
}
/** A report the board saved (GET /api/reports). */
export interface SavedReport {
  id: number;
  title: string;
  format: ReportFormat;
  filename: string;
  size: number;
  since: number;
  until: number;
  schedule_id: number | null;
  summary: { open_total: number; overdue: number; fixed: number; verified: number; dismissed: number };
  created_at: number;
}
export type LabelSla = Partial<Record<Severity, number | null>>;
export interface SlaState {
  sla_days: Record<Severity, number | null>;
  defaults: Record<Severity, number | null>;
  /** labels with their own SLAs: only the severities they set */
  by_label: Record<string, LabelSla>;
}

export interface Schedule {
  id: number;
  kind: "task" | "report";
  report: ReportSchedule | null;
  last_report_id: number | null;
  title: string;
  description: string;
  type: string;
  priority: number;
  assignee: string | null;
  workdir: string | null;
  labels: string[];
  status: "todo" | "backlog";
  cadence: Cadence;
  enabled: boolean;
  skip_if_open: boolean;
  next_at: number;
  last_at: number | null;
  last_task_id: number | null;
  last_error: string | null;
  runs: number;
}
export type ScheduleInput = Partial<
  Omit<Schedule, "id" | "next_at" | "last_at" | "last_task_id" | "last_report_id" | "last_error" | "runs" | "report">
> & {
  report?: Partial<ReportSchedule>;
};

export const api = {
  tasks: () => req<Task[]>("GET", "/api/tasks"),
  task: (id: number) => req<TaskDetail>("GET", `/api/tasks/${id}`),
  /** undefined while the task has no branch to show */
  taskDiff: (id: number) => req<TaskDiff | undefined>("GET", `/api/tasks/${id}/diff`),
  createTask: (t: Partial<Task> & { title: string; depends_on?: number[] }) => req<Task>("POST", "/api/tasks", t),
  updateTask: (id: number, patch: Partial<Task> & { note?: string }) => req<Task>("PATCH", `/api/tasks/${id}`, patch),
  deleteTask: (id: number) => req<void>("DELETE", `/api/tasks/${id}`),
  comment: (id: number, body: string) => req<Message>("POST", `/api/tasks/${id}/messages`, { body }),
  agents: () => req<Agent[]>("GET", "/api/agents"),
  agentConfig: (name: string) => req<AgentConfig>("GET", `/api/agents/${encodeURIComponent(name)}/config`),
  createAgent: (a: AgentConfig) => req<AgentConfig>("POST", "/api/agents", a),
  updateAgent: (name: string, a: AgentConfig) => req<AgentConfig>("PUT", `/api/agents/${encodeURIComponent(name)}`, a),
  deleteAgent: (name: string) => req<void>("DELETE", `/api/agents/${encodeURIComponent(name)}`),
  runner: () => req<RunnerState>("GET", "/api/runner"),
  setRunner: (p: Partial<RunnerState>) => req<RunnerState>("PATCH", "/api/runner", p),
  stopAll: () => req<void>("POST", "/api/runner/stop-all"),
  notifications: () => req<NotifySettings>("GET", "/api/notifications"),
  setNotifications: (p: { kinds?: Partial<Record<NotifyKind, boolean>>; webhook_url?: string | null }) =>
    req<NotifySettings>("PATCH", "/api/notifications", p),
  /** signs every browser out, this one too */
  endAllSessions: () => req<{ ok: boolean; ended: number }>("DELETE", "/api/session?all=1"),
  testNotification: () => req<{ ok: boolean; error?: string; skipped?: boolean }>("POST", "/api/notifications/test"),
  devin: () => req<DevinState>("GET", "/api/devin"),
  setDevinCredentials: (p: { api_key: string; org_id: string }) => req<DevinState>("PUT", "/api/devin/credentials", p),
  removeDevinCredentials: () => req<DevinState>("DELETE", "/api/devin/credentials"),
  setDevin: (p: Partial<Omit<DevinState, "configured" | "org_id" | "sessions" | "credentials">>) => req<DevinState>("PATCH", "/api/devin", p),
  devinSync: () => req<DevinSync[]>("POST", "/api/devin/sync", {}),
  labels: () => req<{ label: string; count: number }[]>("GET", "/api/labels"),
  templates: () => req<Template[]>("GET", "/api/templates"),
  createTemplate: (p: TemplateInput) => req<Template>("POST", "/api/templates", p),
  updateTemplate: (id: number, p: TemplateInput) => req<Template>("PATCH", `/api/templates/${id}`, p),
  deleteTemplate: (id: number) => req<null>("DELETE", `/api/templates/${id}`),
  schedules: () => req<Schedule[]>("GET", "/api/schedules"),
  labelViews: () => req<string[]>("GET", "/api/label-views"),
  setLabelViews: (labels: string[]) => req<string[]>("PUT", "/api/label-views", { labels }),
  sla: () => req<SlaState>("GET", "/api/findings/sla"),
  setSla: (p: Partial<Record<Severity, number | null>>) => req<SlaState>("PATCH", "/api/findings/sla", p),
  resetSla: () => req<SlaState>("DELETE", "/api/findings/sla"),
  /** a label's SLAs, whole: severities left out follow the board's; {} removes them */
  setLabelSla: (label: string, days: LabelSla) => req<SlaState>("PUT", `/api/findings/sla/labels/${encodeURIComponent(label)}`, days),
  reports: () => req<SavedReport[]>("GET", "/api/reports"),
  saveReport: (q: { format: ReportFormat; since: string; until: string; min_severity: Severity; lang: string }) =>
    req<SavedReport>("POST", "/api/reports", q),
  deleteReport: (id: number) => req<void>("DELETE", `/api/reports/${id}`),
  createSchedule: (p: ScheduleInput) => req<Schedule>("POST", "/api/schedules", p),
  updateSchedule: (id: number, p: ScheduleInput) => req<Schedule>("PATCH", `/api/schedules/${id}`, p),
  deleteSchedule: (id: number) => req<null>("DELETE", `/api/schedules/${id}`),
  runSchedule: (id: number) => req<{ task_id?: number; skipped?: string }>("POST", `/api/schedules/${id}/run`, {}),
  githubAlerts: () => req<GithubAlertsState>("GET", "/api/github-alerts"),
  setGithubAlerts: (p: Partial<Pick<GithubAlertsState, "repos" | "sources" | "sync_minutes" | "min_severity">>) =>
    req<GithubAlertsState>("PATCH", "/api/github-alerts", p),
  githubAlertsSync: () => req<GithubAlertsSync[]>("POST", "/api/github-alerts/sync", {}),
  devinSessions: (id: number) => req<DevinSession[]>("GET", `/api/tasks/${id}/devin`),
  devinFix: (id: number) => req<{ session_id: string }>("POST", `/api/tasks/${id}/devin/remediate`, {}),
  devinSend: (id: number) => req<{ session_id: string; url: string | null }>("POST", `/api/tasks/${id}/devin/handoff`, {}),
  runs: (taskId: number) => req<Run[]>("GET", `/api/runs?task=${taskId}`),
  runLog: (id: number) => req<LogLine[]>("GET", `/api/runs/${id}/log`),
  killRun: (id: number) => req<void>("POST", `/api/runs/${id}/kill`),
  events: () => req<BoardEvent[]>("GET", "/api/events"),
  inbox: (agent: string) => req<InboxItem[]>("GET", `/api/inbox/${agent}`),
  needsYou: () => req<InboxItem[]>("GET", "/api/needs-you"),
  markHandled: (id: number) => req<void>("POST", `/api/tasks/${id}/handled`, {}),
  /** merge a task in review, or approve the merge an agent asked for */
  merge: (id: number) => req<Task>("POST", `/api/tasks/${id}/merge`, {}),
  cancelMerge: (id: number) => req<void>("DELETE", `/api/tasks/${id}/merge`, {}),
  importFindings: (b: { report: string; workdir: string | null; status: "backlog" | "todo"; min_severity: Severity; labels?: string[] }) =>
    req<ImportResult>("POST", "/api/findings/import", b),
  dismiss: (id: number, reason: string) => req<Finding>("POST", `/api/tasks/${id}/dismiss`, { reason }),
  metrics: () => req<FindingMetrics>("GET", "/api/findings/metrics"),
  /** The security report as a file (report.ts on the server). */
  findingsReport: async (q: { format: "pdf" | "html" | "md"; since: string; until: string; min_severity: Severity; lang: string }) => {
    const res = await fetch(`/api/findings/report?${new URLSearchParams(q)}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    const name = res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? `security-report.${q.format}`;
    return { blob: await res.blob(), name };
  },
  /** every finding as CSV (GET /api/findings/csv) */
  findingsCsv: async (q: { state: string; min_severity: Severity; delimiter: "comma" | "semicolon" | "tab" }) => {
    const res = await fetch(`/api/findings/csv?${new URLSearchParams(q)}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    const name = res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "findings.csv";
    return { blob: await res.blob(), name };
  },
  securityApprove: (id: number) => req<Task>("POST", `/api/tasks/${id}/security-approval`, {}),
  restore: (id: number) => req<Finding>("DELETE", `/api/tasks/${id}/dismiss`),
};

export const ago = (ts: number | null) => {
  if (!ts) return "—";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

export const duration = (a: number, b: number | null) => {
  const s = Math.round(((b ?? Date.now()) - a) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
