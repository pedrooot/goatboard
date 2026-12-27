import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

// db.ts opens its database on import, and the board's gh runs from PATH: point both at throwaway ones. Nothing here
// reaches GitHub: gh is a script that answers from fixtures.json, puts what it answers through the real jq filter the
// board asked for (as gh --jq does), and logs every call.
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "goatboard-ghalerts-"));
process.env.BOARD_DB = join(dir, "board.db");
const fixtures = join(dir, "fixtures.json");
const log = join(dir, "gh.log");
writeFileSync(
  join(dir, "gh"),
  `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const a = process.argv.slice(2);
const q = {};
let path = "", jq = ".";
for (let i = 1; i < a.length; i++) {
  if (a[i] === "--method" || a[i] === "-H") i++;
  else if (a[i] === "-f") { const [k, ...v] = a[++i].split("="); q[k] = v.join("="); }
  else if (a[i] === "--jq") jq = a[++i];
  else if (!a[i].startsWith("-")) path = a[i];
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ path, q }) + "\\n");
const all = JSON.parse(fs.readFileSync(${JSON.stringify(fixtures)}, "utf8"));
const hit = all[q.state ? path + "?state=" + q.state : path];
if (!hit) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
if (hit.error) { process.stderr.write("gh: " + hit.error + "\\n"); process.exit(1); }
const r = spawnSync("jq", ["-c", jq], { input: JSON.stringify(hit.body) });
process.stdout.write(r.stdout);
process.exit(r.status);
`,
);
chmodSync(join(dir, "gh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
after(() => rmSync(dir, { recursive: true, force: true }));

const board = await import("./db.ts");
const findings = await import("./findings.ts");
const gha = await import("./github-alerts.ts");

// built here, so that no secret-shaped string sits in the source
const SECRET = ["ghp", "0123456789abcdefghijABCDEFGHIJ0123456789"].join("_");
const REPO = "acme/shop";

const dependabot = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  html_url: `https://github.com/${REPO}/security/dependabot/${number}`,
  dependency: { package: { ecosystem: "npm", name: `lib${number}` }, manifest_path: "package-lock.json", scope: "runtime" },
  security_advisory: {
    ghsa_id: `GHSA-aaaa-bbbb-${String(number).padStart(4, "0")}`,
    cve_id: "CVE-2026-0001",
    summary: "Prototype pollution",
    description: "Crafted input changes Object.prototype.",
    severity: "high",
    cwes: [{ cwe_id: "CWE-1321", name: "Prototype pollution" }],
  },
  security_vulnerability: { severity: "high", vulnerable_version_range: "< 2.1.0", first_patched_version: { identifier: "2.1.0" } },
  // fields the board does not read: the jq filter drops them
  auto_dismissed_at: null,
  ...extra,
});
const codeAlert = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  html_url: `https://github.com/${REPO}/security/code-scanning/${number}`,
  rule: {
    id: "js/sql-injection",
    name: "SQL injection",
    description: "Database query built from user-controlled sources",
    severity: "error",
    security_severity_level: "critical",
    tags: ["security", "external/cwe/cwe-089"],
  },
  tool: { name: "CodeQL", version: "2.20.0" },
  most_recent_instance: { location: { path: "src/db.js", start_line: 42 }, message: { text: "This query depends on a user-provided value." } },
  ...extra,
});
const secretAlert = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  resolution: null,
  secret_type: "github_personal_access_token",
  secret_type_display_name: "GitHub Personal Access Token",
  validity: "active",
  push_protection_bypassed: false,
  html_url: `https://github.com/${REPO}/security/secret-scanning/${number}`,
  // GitHub leaves it out with hide_secret=true; put here to prove the board never takes it even if sent
  secret: SECRET,
  ...extra,
});

type Fixture = { body?: unknown; error?: string };
function serve(
  repo: string,
  f: {
    dependabot?: Fixture;
    code_open?: Fixture;
    code_dismissed?: Fixture;
    secret_open?: Fixture;
    secret_resolved?: Fixture;
    locations?: Record<number, unknown[]>;
  },
) {
  const all = existsFixtures();
  const base = `repos/${repo}`;
  const put = (k: string, v: Fixture | undefined) => {
    if (v) all[k] = v;
    else delete all[k];
  };
  put(`${base}/dependabot/alerts?state=open,dismissed,auto_dismissed`, f.dependabot);
  put(`${base}/code-scanning/alerts?state=open`, f.code_open);
  put(`${base}/code-scanning/alerts?state=dismissed`, f.code_dismissed ?? (f.code_open && !f.code_open.error ? { body: [] } : undefined));
  put(`${base}/secret-scanning/alerts?state=open`, f.secret_open);
  put(`${base}/secret-scanning/alerts?state=resolved`, f.secret_resolved ?? (f.secret_open && !f.secret_open.error ? { body: [] } : undefined));
  for (const [n, locs] of Object.entries(f.locations ?? {})) all[`${base}/secret-scanning/alerts/${n}/locations`] = { body: locs };
  writeFileSync(fixtures, JSON.stringify(all));
}
function existsFixtures(): Record<string, Fixture> {
  try {
    return JSON.parse(readFileSync(fixtures, "utf8"));
  } catch {
    return {};
  }
}
const calls = () =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { path: string; q: Record<string, string> });
const findingOf = (taskId: number) => findings.getFinding(taskId)!;
let wd = 0;
const workdir = () => join(dir, `repo-${++wd}`);

beforeEach(() => {
  writeFileSync(fixtures, JSON.stringify({ user: { body: { login: "octo" } } }));
  writeFileSync(log, "");
  gha.setSettings({ repos: [], sources: { dependabot: true, code_scanning: true, secret_scanning: true }, sync_minutes: 0, min_severity: "low" });
});

describe("GitHub's alerts as a report", () => {
  const report = (doc: Record<string, unknown>) => JSON.stringify({ github_alerts: { repo: REPO, ...doc } });

  test("each kind becomes its own tool, with severity, CWE, place and fix; dismissed ones are muted", () => {
    const parsed = findings.parseReport(
      report({
        dependabot: [dependabot(1), dependabot(2, { state: "dismissed" }), dependabot(3, { state: "fixed" })],
        code_scanning: [codeAlert(7), codeAlert(8, { state: "dismissed" })],
        secret_scanning: [secretAlert(4, { locations: [{ path: "config/prod.env", start_line: 3 }] })],
      }),
    );
    const by = (tool: string) => parsed.filter((p) => p.tool === tool);
    assert.equal(by("Dependabot").length, 2, "a fixed alert is not reported");
    const dep = by("Dependabot").find((p) => !p.muted)!;
    assert.equal(dep.kind, "dependency");
    assert.equal(dep.severity, "high");
    assert.equal(dep.cwe, "CWE-1321");
    assert.equal(dep.rule, "GHSA-aaaa-bbbb-0001");
    assert.deepEqual(dep.locations, ["package-lock.json"]);
    assert.equal(dep.fix, "Upgrade lib1 to 2.1.0 or later.");
    assert.match(dep.detail, /^lib1 \(npm\) < 2\.1\.0 is vulnerable\. Advisory: GHSA-aaaa-bbbb-0001, CVE-2026-0001\./);
    assert.equal(dep.scope, REPO);
    assert.equal(by("Dependabot").find((p) => p.muted)?.key, `${REPO}#2`);

    const code = by("Code scanning").find((p) => !p.muted)!;
    assert.equal(code.severity, "critical");
    assert.equal(code.cwe, "CWE-89");
    assert.equal(code.rule, "CodeQL/js/sql-injection");
    assert.deepEqual(code.locations, ["src/db.js:42"]);
    assert.ok(by("Code scanning").find((p) => p.muted));

    const [secret] = by("Secret scanning");
    assert.equal(secret.kind, "secret");
    assert.equal(secret.severity, "critical", "GitHub says it still works");
    assert.deepEqual(secret.locations, ["config/prod.env:3"]);
    assert.match(secret.fix, /^Revoke or rotate/);
    assert.doesNotMatch(JSON.stringify(parsed), new RegExp(SECRET));
  });

  test("a revoked secret is fixed, one kept on purpose is muted, an inactive one is high", () => {
    const parsed = findings.parseReport(
      report({
        secret_scanning: [
          secretAlert(1, { state: "resolved", resolution: "revoked" }),
          secretAlert(2, { state: "resolved", resolution: "used_in_tests" }),
          secretAlert(3, { validity: "inactive" }),
        ],
      }),
    );
    assert.deepEqual(
      parsed.map((p) => [p.key, !!p.muted, p.severity]),
      [
        [`${REPO}#2`, true, "critical"],
        [`${REPO}#3`, false, "high"],
      ],
    );
  });

  test("detected without naming the format; odd values fall back safely", () => {
    const parsed = findings.parseReport(
      report({
        dependabot: [
          dependabot(1, {
            security_vulnerability: { severity: "constructor" },
            security_advisory: { severity: "__proto__" },
            html_url: "javascript:alert(1)",
          }),
        ],
        code_scanning: [codeAlert(2, { rule: { id: "x", severity: "note" } })],
      }),
    );
    assert.equal(parsed[0].severity, "medium");
    assert.equal(parsed[0].link, null);
    assert.equal(parsed[0].fix, "No patched version yet: see the advisory for workarounds.");
    assert.equal(parsed[1].severity, "low");
  });
});

describe("syncing with gh", () => {
  test("reads each kind with the person's gh, never asks for a secret's value, and imports the alerts", async () => {
    const w = workdir();
    gha.setSettings({ repos: [{ repo: REPO, workdir: w }] });
    serve(REPO, {
      dependabot: { body: [dependabot(1), dependabot(2, { state: "dismissed" })] },
      code_open: { body: [codeAlert(7)] },
      secret_open: { body: [secretAlert(4)] },
      locations: {
        4: [
          { type: "commit", details: { path: "config/prod.env", start_line: 3, blob_sha: "abc" } },
          { type: "issue_body", details: {} },
        ],
      },
    });
    const [r] = await gha.syncAll();
    assert.equal(r.error, undefined);
    assert.deepEqual(r.sources, {
      dependabot: { ok: true, alerts: 2 },
      code_scanning: { ok: true, alerts: 1 },
      secret_scanning: { ok: true, alerts: 1 },
    });
    assert.equal(r.result!.created.length, 3);
    assert.equal(r.result!.muted, 1);
    const secretTask = r.result!.created.map((id) => board.getTask(id)).find((t) => /Personal Access Token/.test(t.title))!;
    assert.equal(secretTask.workdir, w);
    assert.equal(secretTask.status, "backlog");
    assert.match(secretTask.description, /config\/prod\.env:3/);
    assert.equal(findingOf(secretTask.id).severity, "critical");

    const secretCalls = calls().filter((c) => c.path.includes("secret-scanning/alerts") && !c.path.endsWith("/locations"));
    assert.equal(secretCalls.length, 2);
    for (const c of secretCalls) assert.equal(c.q.hide_secret, "true");
    // the value GitHub should never have sent is nowhere on the board: not in tasks, findings or events
    assert.doesNotMatch(readFileSync(process.env.BOARD_DB!, "latin1"), new RegExp(SECRET));
  });

  test("a later sync verifies a fix GitHub no longer reports, and reopens one it still does", async () => {
    const w = workdir();
    gha.setSettings({ repos: [{ repo: REPO, workdir: w }], sources: { dependabot: true, code_scanning: false, secret_scanning: false } });
    serve(REPO, { dependabot: { body: [dependabot(1), dependabot(2)] } });
    const [first] = await gha.syncAll();
    const [a, b] = first.result!.created;
    board.updateTask(a, { status: "done" }, "human");
    board.updateTask(b, { status: "done" }, "human");
    serve(REPO, { dependabot: { body: [dependabot(2)] } });
    const [second] = await gha.syncAll();
    assert.deepEqual(second.result!.verified, [a]);
    assert.deepEqual(second.result!.reopened, [b]);
    assert.match(board.getTask(a).messages.at(-1)!.body, /Dependabot no longer reports this finding: the fix is verified/);
  });

  test("a kind GitHub will not give is skipped, and its earlier findings are not taken for fixed", async () => {
    const w = workdir();
    gha.setSettings({ repos: [{ repo: REPO, workdir: w }] });
    serve(REPO, { dependabot: { body: [] }, code_open: { body: [codeAlert(7)] }, secret_open: { body: [] } });
    const [first] = await gha.syncAll();
    const [codeTask] = first.result!.created;
    board.updateTask(codeTask, { status: "done" }, "human");
    serve(REPO, {
      dependabot: { body: [] },
      code_open: { error: "no analysis found (HTTP 404)" },
      secret_open: { error: "Secret scanning is disabled on this repository. (HTTP 404)" },
    });
    const [second] = await gha.syncAll();
    assert.deepEqual(second.sources.code_scanning, { ok: false, error: "no analysis found (HTTP 404)" });
    assert.equal(second.sources.secret_scanning?.ok, false);
    assert.deepEqual(second.result!.verified, []);
    assert.equal(findingOf(codeTask).verified_at, null);
  });

  test("nothing is imported when GitHub gives nothing, and turned-off kinds are not asked for", async () => {
    gha.setSettings({ repos: [{ repo: REPO, workdir: workdir() }], sources: { dependabot: true, code_scanning: false, secret_scanning: false } });
    serve(REPO, { dependabot: { error: "Resource not accessible by personal access token (HTTP 403)" } });
    const [r] = await gha.syncAll();
    assert.equal(r.result, undefined);
    assert.match(r.error!, /GitHub gave none/);
    assert.match(r.sources.dependabot!.error!, /HTTP 403/);
    assert.ok(calls().every((c) => !/code-scanning|secret-scanning/.test(c.path)));
  });

  test("two repositories in one folder do not verify each other's findings", async () => {
    const w = workdir();
    gha.setSettings({
      repos: [
        { repo: REPO, workdir: w },
        { repo: "acme/api", workdir: w },
      ],
      sources: { dependabot: true, code_scanning: false, secret_scanning: false },
    });
    serve(REPO, { dependabot: { body: [dependabot(1)] } });
    serve("acme/api", { dependabot: { body: [] } });
    const [shop] = await gha.syncAll();
    const [t] = shop.result!.created;
    board.updateTask(t, { status: "done" }, "human");
    const [api] = await gha.syncAll("human", "acme/api");
    assert.equal(api.repo, "acme/api");
    assert.deepEqual(api.result!.verified, []);
  });

  test("an unknown repository is refused; gh's login is reported", async () => {
    await assert.rejects(gha.syncAll("human", "acme/nope"), /not in the GitHub alerts settings/);
    assert.deepEqual(await gha.ghLogin(true), { ok: true, user: "octo", error: null });
    writeFileSync(fixtures, JSON.stringify({ user: { error: "To get started with GitHub CLI, please run:  gh auth login" } }));
    const out = await gha.ghLogin(true);
    assert.equal(out.ok, false);
    assert.match(out.error!, /gh auth login/);
  });
});

describe("settings", () => {
  test("are checked: repositories, kinds, schedule and severity", () => {
    assert.throws(() => gha.setSettings({ repos: [{ repo: "not a repo", workdir: "/x" }] }), /not a repository/);
    assert.throws(() => gha.setSettings({ repos: [{ repo: REPO, workdir: "" }] }), /needs a working directory/);
    assert.throws(
      () =>
        gha.setSettings({
          repos: [
            { repo: REPO, workdir: "/x" },
            { repo: "ACME/shop", workdir: "/y" },
          ],
        }),
      /twice/,
    );
    assert.throws(() => gha.setSettings({ sources: { nope: true } as never }), /unknown source/);
    assert.throws(() => gha.setSettings({ sources: { dependabot: "yes" } as never }), /true or false/);
    assert.throws(() => gha.setSettings({ sync_minutes: 5 }), /0 \(on demand\) or 15 to 1440/);
    assert.throws(() => gha.setSettings({ min_severity: "huge" as never }), /invalid min_severity/);
    const s = gha.setSettings({
      repos: [{ repo: "https://github.com/acme/shop.git", workdir: "~/code/shop" }],
      sources: { secret_scanning: false } as never,
      sync_minutes: 60,
    });
    assert.deepEqual(s.repos, [{ repo: "acme/shop", workdir: "~/code/shop" }]);
    assert.deepEqual(s.sources, { dependabot: true, code_scanning: true, secret_scanning: false });
    assert.equal(s.sync_minutes, 60);
  });
});

test("agents cannot reach it: no MCP tool syncs GitHub's alerts", () => {
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "mcp.ts"), "utf8"), /github-alerts/);
});
