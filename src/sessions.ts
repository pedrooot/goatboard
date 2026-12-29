import { createHash, createHmac, randomBytes } from "node:crypto";
import * as board from "./db.ts";

/**
 * The UI's sessions. Signing in with the board token gives the browser a session secret of its own, in an HttpOnly
 * cookie, never the token itself: a cookie that leaks (a backup of the browser profile, another site's bug) does not
 * give away the token, expires, and can be ended from Settings. The board keeps only each secret's SHA-256.
 */

board.db.exec("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)");

export const SESSION_DAYS = 30;
const DAY = 86_400_000;
/** More sessions than this means signing in in a loop: the oldest go. */
const MAX_SESSIONS = 200;

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** A new session; the secret goes in the cookie and nowhere else. */
export function startSession(now = Date.now()): string {
  const secret = randomBytes(32).toString("base64url");
  board.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  board.db.prepare("INSERT INTO sessions (hash, created_at, expires_at) VALUES (?, ?, ?)").run(hash(secret), now, now + SESSION_DAYS * DAY);
  board.db.prepare("DELETE FROM sessions WHERE hash IN (SELECT hash FROM sessions ORDER BY created_at DESC LIMIT -1 OFFSET ?)").run(MAX_SESSIONS);
  return secret;
}

export function validSession(secret: string | undefined, now = Date.now()): boolean {
  if (!secret || secret.length > 200) return false;
  const r = board.db.prepare("SELECT expires_at FROM sessions WHERE hash = ?").get(hash(secret)) as { expires_at: number } | undefined;
  return !!r && r.expires_at > now;
}

export function endSession(secret: string | undefined) {
  if (secret) board.db.prepare("DELETE FROM sessions WHERE hash = ?").run(hash(secret));
}

/** Signs every browser out. */
export function endAllSessions(): number {
  const n = Number(board.db.prepare("DELETE FROM sessions").run().changes);
  board.emit("sessions.ended", "human", null, { count: n });
  return n;
}

/** Sessions belong to a board token: a new token (the old one leaked?) signs every browser out. */
export function bindSessions(boardToken: string) {
  const mark = createHmac("sha256", boardToken).update("goatboard sessions v1").digest("hex");
  const r = board.db.prepare("SELECT value FROM settings WHERE key = 'sessions_token'").get() as { value: string } | undefined;
  if (r?.value === JSON.stringify(mark)) return;
  board.db.prepare("DELETE FROM sessions").run();
  // written directly: setSetting would announce it as an event
  board.db
    .prepare("INSERT INTO settings (key, value) VALUES ('sessions_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(mark));
}

/** The session cookie's name: one per port (two boards on one machine keep their own), `__Host-` over https. */
export const cookieName = (port: number, secure: boolean) => `${secure ? "__Host-" : ""}board_session_${port}`;
