import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import. Nothing here reaches Prowler Cloud: PROWLER_API_URL points at a server in this
// process that answers like Prowler's JSON:API, and records what the board asked.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-prowler-"));
process.env.BOARD_DB = join(dir, "board.db");
// built here, so that no key-shaped string sits in the source
const KEY = ["pk", "testkey0123456789abcdef"].join("_");
process.env.PROWLER_API_KEY = KEY;

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  type: string | undefined;
  body: any;
}
const seen: Seen[] = [];
/** What the fake Prowler answers: by "METHOD /path" (path without the query string), a status and a body. */
let routes: Record<string, (q: URLSearchParams, body: any) => [number, unknown]> = {};
const server = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const u = new URL(req.url ?? "/", "http://x");
  const body = raw ? JSON.parse(raw) : undefined;
  seen.push({ method: req.method ?? "", path: u.pathname + u.search, auth: req.headers.authorization, type: req.headers["content-type"], body });
  const route = routes[`${req.method} ${u.pathname}`];
  const [status, out] = route ? route(u.searchParams, body) : [404, { errors: [{ detail: "Not found." }] }];
  res.writeHead(status, { "content-type": "application/vnd.api+json" }).end(JSON.stringify(out));
});
before(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.PROWLER_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const board = await import("./db.ts");
const findings = await import("./findings.ts");
const prowler = await import("./prowler.ts");
const { agentEnv } = await import("./runner.ts");
const credentials = await import("./credentials.ts");
credentials.unlock("b".repeat(43));

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const provider = (id: string, uid: string, extra: Record<string, unknown> = {}) => ({
  type: "providers",
  id,
  attributes: { provider: "aws", uid, alias: `acct ${uid}`, connection: { connected: true }, ...extra },
});
const finding = (n: number, check: string, account: string, extra: Record<string, unknown> = {}) => ({
  type: "findings",
  id: uuid(n),
  attributes: {
    uid: `prowler-aws-${check}-${account}-eu-west-1-res${n}`,
    status: "FAIL",
    severity: "high",
    check_id: check,
    status_extended: `Bucket res${n} is public.`,
    muted: false,
    check_metadata: {
      checktitle: `Check ${check}`,
      description: "S3 buckets should not be public.",
      risk: "Anyone can read the data.",
      remediation: { recommendation: { text: "Block public access.", url: "https://hub.prowler.com/check/s3" } },
    },
    ...extra,
  },
  relationships: { resources: { data: [{ type: "resources", id: uuid(1000 + n) }] } },
});
const resource = (n: number) => ({
  type: "resources",
  id: uuid(1000 + n),
  attributes: { uid: `arn:aws:s3:::res${n}`, name: `res${n}`, region: "eu-west-1", service: "s3" },
});
const doc = (data: unknown[], included: unknown[] = [], pages = 1, page = 1) => ({
  data,
  included,
  meta: { pagination: { page, pages, count: data.length } },
});

/** A Prowler with these providers, and these findings by provider id. */
function fake(providers: unknown[], byProvider: Record<string, unknown[]>) {
  routes["GET /api/v1/providers"] = () => [200, doc(providers)];
  routes["GET /api/v1/findings/latest"] = (q) => {
    const fs = (byProvider[q.get("filter[provider]") ?? ""] ?? []) as ReturnType<typeof finding>[];
    const inc = fs.map((f) => resource(Number(f.id.slice(-4))));
    return [200, doc(fs, inc)];
  };
}

beforeEach(() => {
  seen.length = 0;
  routes = {};
  board.setSetting("prowler", {});
});

describe("Prowler Cloud's findings as a report", () => {
  test("failed ones are tasks with the check, the resource and the fix; passed ones are not; muted ones are muted", () => {
    const report = JSON.stringify({
      prowler: { providers: [{ type: "aws", uid: "123456789012" }] },
      items: [
        {
          ...finding(1, "s3_bucket_public", "123456789012"),
          resources: [resource(1).attributes],
          provider: { id: P1, type: "aws", uid: "123456789012" },
        },
        { ...finding(2, "iam_root_mfa", "123456789012", { status: "PASS" }), resources: [], provider: { id: P1, type: "aws", uid: "123456789012" } },
        { ...finding(3, "ec2_open_ssh", "123456789012", { muted: true }), resources: [], provider: { id: P1, type: "aws", uid: "123456789012" } },
      ],
    });
    assert.equal(findings.detectFormat([JSON.parse(report)]), "prowler");
    const parsed = findings.parseReport(report);
    assert.deepEqual(
      parsed.map((p) => [p.rule, !!p.muted]),
      [
        ["s3_bucket_public", false],
        ["ec2_open_ssh", true],
      ],
    );
    const p = parsed[0];
    assert.equal(p.tool, "Prowler");
    assert.equal(p.kind, "cloud");
    assert.equal(p.title, "Check s3_bucket_public");
    assert.equal(p.severity, "high");
    assert.deepEqual(p.locations, ["aws · 123456789012 · eu-west-1 · arn:aws:s3:::res1"]);
    assert.match(p.detail, /should not be public\. Bucket res1 is public\. Anyone can read/);
    // Prowler's recommendation stays with the fix; the link opens the finding in Prowler Cloud
    assert.equal(p.fix, "Block public access. https://hub.prowler.com/check/s3");
    assert.equal(
      p.link,
      "https://cloud.prowler.com/findings?filter%5Buid%5D=prowler-aws-s3_bucket_public-123456789012-eu-west-1-res1&expandedCheckId=s3_bucket_public",
    );
    // the same key and scope as Prowler's OCSF output, so a file import and a sync are one task
    assert.equal(p.key, "prowler-aws-s3_bucket_public-123456789012-eu-west-1-res1");
    assert.equal(p.scope, "aws|123456789012");
    assert.deepEqual(JSON.parse(p.ref!), { finding_id: uuid(1), finding_uid: p.key, provider_id: P1, resource_uids: ["arn:aws:s3:::res1"] });
  });

  test("a finding synced and the same one from an OCSF file are one task", async () => {
    fake([provider(P1, "123456789012")], { [P1]: [finding(1, "s3_bucket_public", "123456789012")] });
    const r = await prowler.sync();
    assert.equal(r.created.length, 1);
    const ocsf = [
      {
        status_code: "FAIL",
        severity: "High",
        metadata: { product: { name: "Prowler" }, event_code: "s3_bucket_public" },
        finding_info: { uid: "prowler-aws-s3_bucket_public-123456789012-eu-west-1-res1", title: "Check" },
        cloud: { provider: "aws", account: { uid: "123456789012" } },
        resources: [{ uid: "arn:aws:s3:::res1", region: "eu-west-1" }],
      },
    ];
    const again = findings.importFindings({ report: JSON.stringify(ocsf) }, "human");
    assert.equal(again.created.length, 0);
    assert.equal(again.updated, 1);
  });
});

describe("syncing", () => {
  test("every connected provider, every page, with the API key; a later sync verifies the fix of that account only", async () => {
    board.setSetting("prowler", {});
    const pages = [[finding(1, "s3_bucket_public", "111")], [finding(2, "ec2_open_ssh", "111")]];
    routes["GET /api/v1/providers"] = () => [200, doc([provider(P1, "111"), provider(P2, "222", { connection: { connected: false } })])];
    routes["GET /api/v1/findings/latest"] = (q) => {
      const n = Number(q.get("page[number]"));
      const fs = pages[n - 1] ?? [];
      return [
        200,
        doc(
          fs,
          fs.map((f) => resource(Number(f.id.slice(-4)))),
          2,
          n,
        ),
      ];
    };
    const r = await prowler.sync();
    assert.equal(r.providers, 1, "the provider that is not connected is left out");
    assert.equal(r.created.length, 2);
    const asked = seen.filter((s) => s.path.startsWith("/api/v1/findings/latest"));
    assert.equal(asked.length, 2);
    assert.match(asked[0].path, /filter%5Bprovider%5D=11111111-1111-4111-8111-111111111111&filter%5Bstatus%5D=FAIL&include=resources/);
    assert.ok(seen.every((s) => s.auth === `Api-Key ${KEY}` && s.type === "application/vnd.api+json"));

    // the first one is fixed and its task done: the next sync no longer reports it, and verifies it
    const [t1, t2] = r.created;
    board.updateTask(t1, { status: "done" }, "human");
    pages[0] = [];
    const r2 = await prowler.sync();
    assert.deepEqual(r2.verified, [t1]);
    assert.equal(findings.getFinding(t2)!.gone_at, null);
  });

  test("only the providers chosen, into the working directory chosen", async () => {
    const wd = mkdtempSync(join(dir, "iac-"));
    prowler.setSettings({ providers: [P2], workdir: wd });
    fake([provider(P1, "111"), provider(P2, "222")], { [P1]: [finding(1, "a", "111")], [P2]: [finding(2, "b", "222")] });
    const r = await prowler.sync();
    assert.equal(r.providers, 1);
    assert.equal(r.created.length, 1);
    assert.equal(board.getTask(r.created[0]).workdir, wd);
    assert.ok(!seen.some((s) => s.path.includes(P1) && s.path.startsWith("/api/v1/findings")));
  });

  test("Prowler's errors are told, never with the key; without a key nothing is called", async () => {
    routes["GET /api/v1/providers"] = () => [401, { errors: [{ detail: `Invalid key ${KEY}` }] }];
    await assert.rejects(prowler.sync(), (e: Error) => /Prowler answered 401/.test(e.message) && !e.message.includes(KEY));
    const saved = process.env.PROWLER_API_KEY;
    delete process.env.PROWLER_API_KEY;
    try {
      seen.length = 0;
      assert.equal(prowler.state().configured, false);
      await assert.rejects(prowler.sync(), /not set up: add an API key in Settings/);
      assert.equal(seen.length, 0);
    } finally {
      process.env.PROWLER_API_KEY = saved;
    }
  });

  test("settings are checked, and what the API shows has no key", () => {
    assert.throws(() => prowler.setSettings({ providers: ["../x"] }), /provider ids/);
    assert.throws(() => prowler.setSettings({ sync_minutes: 5 }), /sync_minutes/);
    assert.throws(() => prowler.setSettings({ min_severity: "huge" as never }), /min_severity/);
    const s = prowler.setSettings({ sync_minutes: 60, triage: true, workdir: "  " });
    assert.equal(s.sync_minutes, 60);
    assert.equal(s.workdir, null);
    assert.ok(!JSON.stringify(prowler.state()).includes(KEY));
  });
});

describe("acting on a finding in Prowler", () => {
  async function synced(n = 7) {
    fake([provider(P1, "111")], { [P1]: [finding(n, "s3_bucket_public", "111")] });
    const r = await prowler.sync();
    seen.length = 0;
    return r.created[0];
  }

  test("a re-scan is a partial scan of the finding's resources on its provider", async () => {
    const id = await synced();
    routes["POST /api/v1/scans"] = () => [202, { data: { type: "scans", id: uuid(99), attributes: { state: "scheduled" } } }];
    const r = await prowler.rescan(id);
    assert.deepEqual(r, { scan_id: uuid(99), resources: 1 });
    assert.deepEqual(seen[0].body, {
      data: {
        type: "scans",
        attributes: { name: `GoatBoard task ${id}`, resource_uids: ["arn:aws:s3:::res7"] },
        relationships: { provider: { data: { type: "providers", id: P1 } } },
      },
    });
    assert.match(board.getTask(id).messages.at(-1)!.body, /Asked Prowler to re-scan arn:aws:s3:::res7/);
  });

  test("Prowler busy with a scan is said plainly; a finding from elsewhere is refused before any call", async () => {
    const id = await synced(9);
    routes["POST /api/v1/scans"] = () => [409, { errors: [{ detail: "A scan is already running." }] }];
    await assert.rejects(prowler.rescan(id), /already scanning/);
    const other = findings.importFindings(
      {
        report: JSON.stringify({
          version: "2.1.0",
          runs: [{ tool: { driver: { name: "Semgrep" } }, results: [{ ruleId: "r", message: { text: "x" }, locations: [] }] }],
        }),
      },
      "human",
    ).created[0];
    seen.length = 0;
    await assert.rejects(prowler.rescan(other), /not a finding synced from Prowler Cloud/);
    await assert.rejects(prowler.mute(other, "accepted risk"), /not a finding synced from Prowler Cloud/);
    assert.equal(seen.length, 0);
  });

  test("muting creates a mute rule with the reason and dismisses the finding; the next sync keeps it dismissed", async () => {
    const id = await synced(10);
    routes["POST /api/v1/mute-rules"] = () => [201, { data: { type: "mute-rules", id: uuid(55) } }];
    await assert.rejects(prowler.mute(id, "no"), /say why/);
    const f = await prowler.mute(id, "Public on purpose: it hosts the website");
    assert.equal(seen.at(-1)!.body.data.type, "mute-rules");
    assert.deepEqual(seen.at(-1)!.body.data.attributes.finding_ids, [uuid(10)]);
    assert.equal(seen.at(-1)!.body.data.attributes.reason, "Public on purpose: it hosts the website");
    assert.match(f!.dismissed_reason!, /muted in Prowler/);
    assert.equal(board.getTask(id).status, "done");
    // Prowler now reports it muted
    fake([provider(P1, "111")], { [P1]: [finding(10, "s3_bucket_public", "111", { muted: true })] });
    const r = await prowler.sync();
    assert.equal(r.created.length, 0);
    assert.ok(findings.getFinding(id)!.dismissed_reason);
  });

  test("a failed mute leaves the finding open", async () => {
    const id = await synced(11);
    routes["POST /api/v1/mute-rules"] = () => [403, { errors: [{ detail: "You do not have permission." }] }];
    await assert.rejects(prowler.mute(id, "accepted risk"), /403/);
    assert.equal(findings.getFinding(id)!.dismissed_reason, null);
  });
});

describe("triage", () => {
  test("triage is on by default: an agent working on the finding marks it remediating in Prowler; off, nothing is sent", async () => {
    fake([provider(P1, "111")], { [P1]: [finding(8, "s3_bucket_public", "111")] });
    const id = (await prowler.sync()).created[0];
    const uid = "prowler-aws-s3_bucket_public-111-eu-west-1-res8";
    const path = `/api/v1/findings/${uid}/triage`;
    routes[`GET ${path}`] = () => [200, { data: { type: "finding-triages", id: uuid(77), attributes: { status: "open" } } }];
    routes[`PATCH ${path}`] = () => [200, { data: { type: "finding-triages", id: uuid(77), attributes: { status: "remediating" } } }];
    prowler.startProwler();
    try {
      assert.equal(prowler.getSettings().triage, true, "on by default");
      prowler.setSettings({ triage: false });
      seen.length = 0;
      board.updateTask(id, { status: "in_progress" }, "human");
      await new Promise((ok) => setTimeout(ok, 100));
      assert.equal(seen.length, 0, "nothing is sent with triage off");

      prowler.setSettings({ triage: true });
      board.updateTask(id, { status: "todo" }, "human");
      board.updateTask(id, { status: "in_progress" }, "human");
      await new Promise((ok) => setTimeout(ok, 200));
      const patch = seen.find((s) => s.method === "PATCH" && s.body?.data?.attributes?.status === "remediating");
      assert.ok(patch, "remediating was sent");
      assert.equal(patch.body.data.id, uuid(77));
      assert.equal(patch.body.data.type, "finding-triages");
    } finally {
      prowler.stopProwler();
    }
  });
});

describe("a key typed in Settings", () => {
  // built here, so that no key-shaped string sits in the source
  const TYPED = ["pk", "typed", "abcdef0123456789"].join("_");
  async function withoutEnv(fn: () => Promise<void>) {
    const saved = process.env.PROWLER_API_KEY;
    delete process.env.PROWLER_API_KEY;
    try {
      await fn();
    } finally {
      process.env.PROWLER_API_KEY = saved;
      credentials.remove("prowler");
    }
  }

  test("is tried first: one Prowler turns down is not saved", () =>
    withoutEnv(async () => {
      routes["GET /api/v1/providers"] = () => [401, { errors: [{ detail: "Invalid API key." }] }];
      await assert.rejects(prowler.setCredentials({ api_key: TYPED }), /did not take this key.*401/);
      assert.equal(prowler.state().configured, false);
      assert.equal(prowler.state().credentials.source, null);
      await assert.rejects(prowler.setCredentials({ api_key: "short" }), /whole API key/);
    }));

  test("one Prowler takes is kept encrypted, used with its own API, and never shown", () =>
    withoutEnv(async () => {
      fake([provider(P1, "555")], { [P1]: [] });
      const api = process.env.PROWLER_API_URL!;
      const st = await prowler.setCredentials({ api_key: TYPED });
      assert.equal(st.configured, true);
      assert.deepEqual(st.credentials, { source: "saved", hint: `…${TYPED.slice(-4)}` });
      assert.equal(st.api, api);
      assert.ok(!JSON.stringify(st).includes(TYPED));
      const row = board.db.prepare("SELECT value FROM settings WHERE key = 'credential:prowler'").get() as { value: string };
      assert.ok(!row.value.includes(TYPED));

      seen.length = 0;
      await prowler.sync();
      assert.ok(seen.length > 0 && seen.every((s) => s.auth === `Api-Key ${TYPED}`));

      const gone = prowler.removeCredentials();
      assert.equal(gone.configured, false);
      assert.equal(gone.credentials.source, null);
    }));

  test("a key shaped like Prowler's real ones (prefix, dot, padded token) is taken; others are not", () =>
    withoutEnv(async () => {
      fake([provider(P1, "777")], {});
      // a made-up key in the shape Prowler issues: pk_<prefix>.<URL-safe base64 with = padding>
      const real = ["pk", ["ABCD1234", `gAAAAAB${"x1Y-_z".repeat(20)}Q0=`].join(".")].join("_");
      const st = await prowler.setCredentials({ api_key: `  ${real}  ` });
      assert.equal(st.configured, true);
      assert.equal(st.credentials.hint, `…${real.slice(-4)}`);
      assert.equal(seen.at(-1)!.auth, `Api-Key ${real}`);
      await assert.rejects(prowler.setCredentials({ api_key: "sk_ABCD1234.gAAAAABtoken" }), /starts with pk_/);
      await assert.rejects(prowler.setCredentials({ api_key: `${real}\nX-Evil: 1` }), /starts with pk_/);
    }));

  test("the API is always Prowler Cloud's: PROWLER_API_URL is taken only for a stand-in on this machine", () => {
    const api = process.env.PROWLER_API_URL;
    try {
      for (const other of [
        "https://prowler.example.com/api/v1",
        "http://evil.example/api/v1",
        "http://127.0.0.1.evil.example/x",
        "http://u:p@127.0.0.1/x",
      ]) {
        process.env.PROWLER_API_URL = other;
        assert.equal(prowler.API(), "https://api.prowler.com/api/v1", other);
      }
      process.env.PROWLER_API_URL = "http://localhost:8080/api/v1/";
      assert.equal(prowler.API(), "http://localhost:8080/api/v1");
    } finally {
      process.env.PROWLER_API_URL = api;
    }
  });

  test("a key in the environment wins, and is not changed from Settings", async () => {
    const st = prowler.state();
    assert.equal(st.credentials.source, "env");
    await assert.rejects(prowler.setCredentials({ api_key: TYPED }), /PROWLER_API_KEY/);
    assert.throws(() => prowler.removeCredentials(), /PROWLER_API_KEY/);
  });
});

test("PROWLER_API_KEY never reaches an agent, even when BOARD_AGENT_ENV names it", () => {
  const env = agentEnv({ PATH: "/bin", PROWLER_API_KEY: KEY, BOARD_AGENT_ENV: "PROWLER_API_KEY,PROWLER_API_URL", PROWLER_API_URL: "https://x" });
  assert.equal(env.PROWLER_API_KEY, undefined);
  assert.equal(env.PROWLER_API_URL, "https://x");
});
