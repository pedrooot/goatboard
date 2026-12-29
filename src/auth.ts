import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./paths.ts";

/**
 * Who may use the board. Listening on 127.0.0.1 keeps other machines out, but not other accounts on
 * this one, so every request must carry a secret:
 * - the board token, kept in a file only its owner can read: the person (UI, CLI, their own Claude
 *   Code session);
 * - a run token, made for one agent run and forgotten when it ends: that agent, on /mcp only.
 */

export const TOKEN_FILE = process.env.BOARD_TOKEN_FILE ?? join(HOME, "board.token");

const digest = (s: string) => createHash("sha256").update(s).digest();
/** Compares secrets in constant time. */
export const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

const newSecret = () => randomBytes(32).toString("base64url");

/** The shortest board token the board accepts: a short one could be guessed. */
export const MIN_TOKEN = 32;
/** Whether loadBoardToken made a new token file just now: only then is its sign-in link printed to a log. */
export let tokenCreated = false;

/**
 * Reads the board token, creating the file (mode 0600) the first time. The file is opened without following a
 * symlink, and refused when it is not a plain file of this account's: anyone who could put their own there would be
 * the person on the board. A file others may read is tightened to 0600.
 */
export function loadBoardToken(file = TOKEN_FILE, env: NodeJS.ProcessEnv = process.env): string {
  tokenCreated = false;
  if (env.BOARD_TOKEN != null) {
    if (env.BOARD_TOKEN.trim().length < MIN_TOKEN)
      throw new Error(`BOARD_TOKEN is shorter than ${MIN_TOKEN} characters: use a random one, such as \`openssl rand -base64 32\``);
    return env.BOARD_TOKEN.trim();
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read the board token in ${file}: ${(e as Error).message}`);
    return createToken(file);
  }
  let token: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a plain file`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file} belongs to another account`);
    // a token others can read is no secret: tighten the file if someone loosened it
    if (st.mode & 0o077) fchmodSync(fd, 0o600);
    token = readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
  if (token.length >= MIN_TOKEN) return token;
  // too short to be a secret: a new one in its place
  unlinkSync(file);
  return createToken(file);
}

function createToken(file: string): string {
  const token = newSecret();
  // O_EXCL: never over a file (or a link) someone put there in the meantime
  const out = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(out, `${token}\n`);
  } finally {
    closeSync(out);
  }
  tokenCreated = true;
  return token;
}

export interface RunIdentity {
  agent: string;
  role: string;
  run_id: number;
}

const runTokens = new Map<string, RunIdentity>();

/** A token that lets one run act as its agent on /mcp, until revoked. */
export function issueRunToken(id: RunIdentity): string {
  const token = newSecret();
  runTokens.set(token, id);
  return token;
}

export function revokeRunToken(token: string) {
  runTokens.delete(token);
}

export type Caller = { kind: "owner" } | ({ kind: "run" } & RunIdentity);

/** Who a secret belongs to, or null. Run tokens are looked up by value: they are random and short-lived. */
export function identify(secret: string | undefined, boardToken: string): Caller | null {
  if (!secret) return null;
  if (sameSecret(secret, boardToken)) return { kind: "owner" };
  const run = runTokens.get(secret);
  return run ? { kind: "run", ...run } : null;
}

/** The secret a request carries in `Authorization: Bearer …` (the CLI, MCP clients, agents). */
export function secretOf(headers: Headers): string | undefined {
  const auth = headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  return undefined;
}

/** A cookie's value (the UI's session, see sessions.ts). */
export function cookieOf(headers: Headers, name: string): string | undefined {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join("="));
    } catch {
      return undefined; // a malformed cookie is no credential: 401, not a server error
    }
  }
  return undefined;
}
