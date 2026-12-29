import type { Engine } from "../agents.ts";
import { engineDef } from "./engines/index.ts";

/**
 * The environment agents run with: what `claude`, git and test tools need, not every secret the
 * server was started with. Add more variable names, comma-separated, in BOARD_AGENT_ENV.
 */
const ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  // Windows
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
]);
const ENV_PREFIXES = ["LC_", "XDG_"];

/**
 * Never an agent's, even when named in BOARD_AGENT_ENV: the board's own key, keys that push or merge around the board's
 * checks (pull requests are the board's job, done with the person's credentials), Devin's (it spends the person's
 * credits), package registries' and the person's ssh agent.
 */
export const NEVER_FOR_AGENTS = new Set([
  "BOARD_TOKEN",
  "DEVIN_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "CI_JOB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
]);

/** Each engine's own variables, on top of these, are in its module (envPrefixes). */
export function agentEnv(source: NodeJS.ProcessEnv = process.env, engine: Engine = "claude"): NodeJS.ProcessEnv {
  const extra = new Set(
    (source.BOARD_AGENT_ENV ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const prefixes = [...ENV_PREFIXES, ...(engineDef(engine)?.envPrefixes ?? [])];
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (NEVER_FOR_AGENTS.has(k)) continue;
    if (ENV_NAMES.has(k) || extra.has(k) || prefixes.some((p) => k.startsWith(p))) env[k] = v;
  }
  return env;
}
