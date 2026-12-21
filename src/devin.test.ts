import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import. Nothing here reaches Devin: DEVIN_API_URL points at a server in this process
// that answers like Devin's v3 API, and records what the board asked.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-devin-"));
process.env.BOARD_DB = join(dir, "board.db");
// built here, so that no key-shaped string sits in the source
const KEY = ["cog", "testkey", "0123456789abcdef"].join("_");
process.env.DEVIN_API_KEY = KEY;
process.env.DEVIN_ORG_ID = "org-test123";

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}
const seen: Seen[] = [];
/** What the fake Devin answers: by "METHOD /path" (path without the query string), a status and a body. */
let routes: Record<string, (q: URLSearchParams, body: any) => [number, unknown]> = {};
const server = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const u = new URL(req.url ?? "/", "http://x");
  const body = raw ? JSON.parse(raw) : undefined;
  seen.push({ method: req.method ?? "", path: u.pathname + u.search, auth: req.headers.authorization, body });
  const route = routes[`${req.method} ${u.pathname}`];
  const [status, out] = route ? route(u.searchParams, body) : [404, { detail: "Not Found" }];
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
});
before(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.DEVIN_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const board = await import("./db.ts");
const findings = await import("./findings.ts");
const devin = await import("./devin.ts");
const { agentEnv } = await import("./runner.ts");
const credentials = await import("./credentials.ts");
credentials.unlock("d".repeat(43));

const ORG = "/v3/organizations/org-test123";
const finding = (id: string, extra: Record<string, unknown> = {}) => ({
  finding_id: id,
  title: `SQL injection in ${id}`,
  description: "User input reaches a raw query (CWE-89).",
  recommendation: "Use a parameterized query.",
  note: null,
  code_owners: [],
  reference_snippets: [{ file_path: `src/${id}.ts`, start_line: 12, end_line: 14, commentary: "", code: "q(`...${x}`)" }],
  severity: "high",
  category: "sql-injection",
  repo_name: "acme/shop",
  pr_url: null,
  scan_id: "scan-1",
  code_scan_run_id: "run-1",
  session_id: null,
  orchestrator_session_id: null,
  status: "open",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  url: `https://app.devin.ai/findings/${id}`,
  ...extra,
});
const page = (items: unknown[], end_cursor: string | null = null) => ({ items, end_cursor, has_next_page: !!end_cursor, total: null });

beforeEach(() => {
  seen.length = 0;
  routes = {};
  board.setSetting("devin", {});
});

describe("Devin's findings as a report", () => {
  test("a page of the API: open ones are tasks, resolved ones are not reported, dismissed and false ones are muted", () => {
    const parsed = findings.parseReport(
      JSON.stringify(
        page([
          finding("f1"),
          finding("f2", { status: "resolved" }),
          finding("f3", { status: "dismissed" }),
          finding("f4", { validation_result: "false_positive" }),
          finding("f5", { severity: "critical", validation_result: "confirmed", pr_url: "https://github.com/acme/shop/pull/9" }),
          finding("../evil"),
        ]),
      ),
    );
    assert.deepEqual(
      parsed.map((p) => [p.key, !!p.muted]),
      [
        ["f1", false],
        ["f3", true],
        ["f4", true],
        ["f5", false],
      ],
    );
    const f5 = parsed.find((p) => p.key === "f5")!;
    assert.equal(f5.tool, "Devin");
    assert.equal(f5.severity, "critical");
    assert.equal(f5.cwe, "CWE-89");
    assert.deepEqual(f5.locations, ["src/f5.ts:12"]);
    assert.match(f5.detail, /Devin confirmed it\. Devin opened a fix: https:\/\/github\.com\/acme\/shop\/pull\/9/);
    assert.equal(f5.fix, "Use a parameterized query.");
    assert.deepEqual(JSON.parse(f5.ref!), { finding_id: "f5", scan_id: "scan-1", repo_name: "acme/shop" });
  });

  test("links that are not plain https are dropped; a bare list of findings works too", () => {
    const [p] = findings.parseReport(JSON.stringify([finding("f1", { url: "javascript:alert(1)", pr_url: "https://evil@x.example/" })]));
    assert.equal(p.link, null);
    assert.doesNotMatch(p.detail, /opened a fix/);
    assert.equal(findings.detectFormat([[finding("f1")]]), "devin");
  });
});

describe("syncing", () => {
  test("every page of a repository's findings, with the key, and a later sync verifies the fix", async () => {
    routes[`GET ${ORG}/code-scans/findings`] = (q) => (q.get("after") === "c2" ? [200, page([finding("b")])] : [200, page([finding("a")], "c2")]);
    const r = { repo_name: "acme/shop", workdir: join(dir, "shop") };
    const res = await devin.syncRepo(r);
    assert.equal(res.created.length, 2);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].auth, `Bearer ${KEY}`);
    assert.match(seen[0].path, /^\/v3\/organizations\/org-test123\/code-scans\/findings\?first=200&scan_type=security&repo_name=acme%2Fshop$/);
    assert.match(seen[1].path, /&after=c2$/);
    const task = board.getTask(res.created[0]);
    assert.equal(findings.getFinding(task.id)?.tool, "Devin");
    assert.match(JSON.parse(findings.getFinding(task.id)!.ref!).finding_id, /^[ab]$/);

    // the board fixed "a"; Devin now says it is resolved: verified
    const a = res.created.find((id) => JSON.parse(findings.getFinding(id)!.ref!).finding_id === "a")!;
    board.updateTask(a, { status: "done" }, "human");
    routes[`GET ${ORG}/code-scans/findings`] = () => [200, page([finding("a", { status: "resolved" }), finding("b")])];
    const again = await devin.syncRepo(r);
    assert.deepEqual(again.verified, [a]);
    assert.equal(again.created.length, 0);
  });

  test("Devin's errors are told, never with the key in them; a sync of several goes on past one that fails", async () => {
    routes[`GET ${ORG}/code-scans/findings`] = (q) =>
      q.get("repo_name") === "acme/bad" ? [403, { detail: `forbidden for ${KEY}` }] : [200, page([])];
    devin.setSettings({
      repos: [
        { repo_name: "acme/bad", workdir: "/x" },
        { repo_name: "acme/ok", workdir: "/y" },
      ],
    });
    const out = await devin.syncAll();
    assert.match(out[0].error!, /Devin answered 403: forbidden for …/);
    assert.ok(!out[0].error!.includes(KEY));
    assert.equal(out[1].result?.total, 0);
  });

  test("without a key and an organization, nothing is called", async () => {
    const k = process.env.DEVIN_API_KEY;
    delete process.env.DEVIN_API_KEY;
    try {
      assert.equal(devin.configured(), false);
      await assert.rejects(devin.fetchFindings("acme/shop"), /not set up: add its API key/);
      assert.equal(seen.length, 0);
    } finally {
      process.env.DEVIN_API_KEY = k;
    }
  });

  test("settings are checked, and what the API shows has no key", () => {
    assert.throws(() => devin.setSettings({ repos: [{ repo_name: "not a repo", workdir: "/x" }] }), /not a repository name/);
    assert.throws(() => devin.setSettings({ sync_minutes: 5 }), /0 \(on demand\) or 15 to 1440/);
    assert.throws(() => devin.setSettings({ max_acu: 0 }), /1 to 1000/);
    assert.equal(devin.setSettings({ sync_minutes: 60, max_acu: null }).max_acu, null);
    assert.ok(!JSON.stringify(devin.state()).includes(KEY));
    assert.equal(devin.state().org_id, "org-test123");
  });
});

describe("asking Devin to fix a finding", () => {
  test("only a finding Devin reported, once at a time, on the finding's own scan", async () => {
    routes[`GET ${ORG}/code-scans/findings`] = () => [200, page([finding("fx")])];
    const [id] = (await devin.syncRepo({ repo_name: "acme/shop", workdir: "/x" })).created;
    routes[`POST ${ORG}/code-scans/scan-1/findings/fx/remediate`] = () => [201, { finding_id: "fx", session_id: "sess1" }];
    assert.deepEqual(await devin.remediate(id), { session_id: "sess1" });
    const call = seen.find((s) => s.method === "POST")!;
    assert.equal(call.path, `${ORG}/code-scans/scan-1/findings/fx/remediate`);
    assert.deepEqual(call.body, {});
    assert.match(board.getTask(id).messages.at(-1)!.body, /Asked Devin to fix this finding \(session sess1\)/);
    await assert.rejects(devin.remediate(id), /already working on this task/);

    const other = findings.importFindings({
      report: JSON.stringify({
        version: "2.1.0",
        runs: [{ tool: { driver: { name: "Semgrep" } }, results: [{ ruleId: "r", message: { text: "x" } }] }],
      }),
      workdir: "/x",
    }).created[0];
    await assert.rejects(devin.remediate(other), /only fix the findings it reported/);
  });
});

describe("handing a task to Devin, and following its session", () => {
  test("the task's title and description, on its GitHub repository, with the credit cap", async () => {
    const repo = join(dir, "app");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/app.git"]);
    writeFileSync(join(repo, "README.md"), "x");
    const t = board.createTask({ title: "Rate-limit the login", description: "Five tries a minute.", workdir: repo });
    routes[`POST ${ORG}/sessions`] = () => [
      200,
      { session_id: "devin-s2", url: "https://app.devin.ai/sessions/s2", status: "new", pull_requests: [] },
    ];
    const r = await devin.handOff(t.id, "keep the API");
    assert.equal(r.url, "https://app.devin.ai/sessions/s2");
    const body = seen.find((s) => s.method === "POST")!.body;
    assert.deepEqual(body.repos, ["acme/app"]);
    assert.equal(body.max_acu_limit, 10);
    assert.deepEqual(body.tags, ["goatboard", `goatboard-task-${t.id}`]);
    assert.match(body.prompt, /Rate-limit the login[\s\S]*Five tries a minute\.[\s\S]*Notes from the person: keep the API[\s\S]*acme\/app/);

    // the session runs, opens a pull request, waits for the person, then ends: each said once
    let status = { status: "running", status_detail: "working", pull_requests: [] as unknown[] };
    routes[`GET ${ORG}/sessions/devin-s2`] = () => [
      200,
      { session_id: "devin-s2", url: "https://app.devin.ai/sessions/s2", acus_consumed: 3.5, ...status },
    ];
    await devin.pollSessions();
    status = {
      status: "running",
      status_detail: "waiting_for_user",
      pull_requests: [{ pr_url: "https://github.com/acme/app/pull/4", pr_state: "open" }],
    };
    await devin.pollSessions();
    await devin.pollSessions();
    status = { status: "exit", status_detail: "finished", pull_requests: [{ pr_url: "https://github.com/acme/app/pull/4", pr_state: "open" }] };
    await devin.pollSessions();
    const asked = () => seen.filter((x) => x.path === `${ORG}/sessions/devin-s2`).length;
    const before = asked();
    await devin.pollSessions();
    assert.equal(asked(), before, "an ended session is not asked about again");
    const said = board
      .getTask(t.id)
      .messages.map((m) => m.body)
      .filter((b) => /Devin/.test(b));
    assert.deepEqual(said.slice(1), [
      "@human Devin opened https://github.com/acme/app/pull/4. Review it there: the board does not merge Devin's pull requests.",
      "@human Devin's session needs you (waiting for user): https://app.devin.ai/sessions/s2",
      "Devin's session ended (3.5 ACUs): https://app.devin.ai/sessions/s2",
    ]);
    const [s] = devin.listSessions(t.id);
    assert.equal(s.open, 0);
  });

  test("a session Devin still does not know after ten minutes is let go", async () => {
    const t = board.createTask({ title: "Gone" });
    routes[`POST ${ORG}/sessions`] = () => [200, { session_id: "s3" }];
    await devin.handOff(t.id);
    await devin.pollSessions();
    assert.equal(devin.listSessions(t.id)[0].open, 1, "new: Devin may not know it yet");
    board.db.prepare("UPDATE devin_sessions SET created_at = ? WHERE session_id = 's3'").run(Date.now() - 11 * 60_000);
    await devin.pollSessions();
    assert.ok(
      seen.some((x) => x.path === `${ORG}/sessions/devin-s3`),
      "the get path takes the devin- prefix",
    );
    assert.equal(devin.listSessions(t.id)[0].open, 0);
  });
});

describe("a key typed in Settings", () => {
  const TYPED = ["cog", "typed", "abcdef0123456789"].join("_");
  async function withoutEnv(fn: () => Promise<void>) {
    const k = process.env.DEVIN_API_KEY;
    const o = process.env.DEVIN_ORG_ID;
    delete process.env.DEVIN_API_KEY;
    delete process.env.DEVIN_ORG_ID;
    try {
      await fn();
    } finally {
      process.env.DEVIN_API_KEY = k;
      process.env.DEVIN_ORG_ID = o;
      credentials.remove("devin");
    }
  }

  test("is tried first: a key or organization Devin turns down is not saved", () =>
    withoutEnv(async () => {
      routes["GET /v3/organizations/org-typed/sessions"] = () => [401, { detail: "Invalid token" }];
      await assert.rejects(devin.setCredentials({ api_key: TYPED, org_id: "org-typed" }), /did not take.*401/);
      routes["GET /v3/organizations/org-typed/sessions"] = () => [404, { detail: "Organization not found" }];
      await assert.rejects(devin.setCredentials({ api_key: TYPED, org_id: "org-typed" }), /did not take.*404/);
      assert.equal(devin.state().configured, false);
      await assert.rejects(devin.setCredentials({ api_key: "nope", org_id: "org-typed" }), /starts with cog_/);
      await assert.rejects(devin.setCredentials({ api_key: TYPED, org_id: "../x" }), /organization id/);
    }));

  test("one Devin takes is kept encrypted, used for calls, and never shown", () =>
    withoutEnv(async () => {
      routes["GET /v3/organizations/org-typed/sessions"] = () => [200, { items: [] }];
      const st = await devin.setCredentials({ api_key: TYPED, org_id: "org-typed" });
      assert.equal(st.configured, true);
      assert.equal(st.org_id, "org-typed");
      assert.deepEqual(st.credentials, { source: "saved", hint: `…${TYPED.slice(-4)}` });
      assert.ok(!JSON.stringify(st).includes(TYPED));
      assert.equal(seen.at(-1)!.auth, `Bearer ${TYPED}`);
      assert.equal(devin.removeCredentials().configured, false);
    }));

  test("a key in the environment wins, and is not changed from Settings", async () => {
    assert.equal(devin.state().credentials.source, "env");
    await assert.rejects(devin.setCredentials({ api_key: TYPED, org_id: "org-x" }), /DEVIN_API_KEY/);
    assert.throws(() => devin.removeCredentials(), /DEVIN_API_KEY/);
  });
});

test("DEVIN_API_KEY never reaches an agent, even when BOARD_AGENT_ENV names it", () => {
  const env = agentEnv({ PATH: "/bin", DEVIN_API_KEY: KEY, BOARD_AGENT_ENV: "DEVIN_API_KEY,DEVIN_ORG_ID", DEVIN_ORG_ID: "org" });
  assert.equal(env.DEVIN_API_KEY, undefined);
  assert.equal(env.DEVIN_ORG_ID, "org");
});
