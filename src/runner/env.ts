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
const ENV_PREFIXES = ["LC_", "XDG_", "ANTHROPIC_"];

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
    // Devin's key spends the person's credits in Devin's cloud: never an agent's, even through BOARD_AGENT_ENV
    if (k === "DEVIN_API_KEY") continue;
    if (ENV_NAMES.has(k) || extra.has(k) || prefixes.some((p) => k.startsWith(p))) env[k] = v;
  }
  return env;
}
