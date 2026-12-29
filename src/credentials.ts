import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import * as board from "./db.ts";

/**
 * Credentials for outside services (Devin) entered in the UI instead of the board's environment.
 *
 * They are kept in board.db encrypted with AES-256-GCM, under a key derived from the board token (HKDF). The token is
 * already the one secret the board keeps from its agents (every engine is denied its file, see runner/engines/), so a run
 * that reads board.db finds only ciphertext, and a copy of the database alone is no use. Whoever has the token can
 * already act as the person, so it adds no new way in. If the token changes, saved credentials can no longer be read,
 * and the UI asks for them again.
 *
 * They are never sent back: the API shows only where they come from and the last four characters of the key. Saving
 * or removing one is an event without the value.
 */

let key: Buffer | null = null;
let boardSecret: string | null = null;
const cache = new Map<string, Record<string, string> | null>();
let secrets: string[] | null = null;

/**
 * Every secret the board knows by value: its token, each saved credential's values and the notification webhook. What
 * the board shows or exports (findings, the audit log) has them taken out, whatever shape they have.
 */
export function knownSecrets(): string[] {
  if (secrets) return secrets;
  const out = new Set<string>();
  if (boardSecret) out.add(boardSecret);
  const rows = board.db.prepare("SELECT key FROM settings WHERE key LIKE 'credential:%'").all() as { key: string }[];
  for (const r of rows) for (const v of Object.values(read(r.key.slice("credential:".length)) ?? {})) out.add(v);
  const n = board.db.prepare("SELECT value FROM settings WHERE key = 'notifications'").get() as { value: string } | undefined;
  try {
    const url = n && (JSON.parse(n.value) as { webhook_url?: unknown }).webhook_url;
    if (typeof url === "string") out.add(url);
  } catch {}
  // long ones first, so a key that contains a shorter one is taken out whole; short values would redact ordinary words
  secrets = [...out].filter((v) => typeof v === "string" && v.length >= 12).sort((a, b) => b.length - a.length);
  return secrets;
}
/** After a secret changes: knownSecrets reads them again. */
export const forgetSecrets = () => {
  secrets = null;
};

/** Unlocks the store with the board token. The server does this when it starts. */
export function unlock(boardToken: string) {
  if (boardToken.length < 16) throw new Error("the board token is too short to derive a key from");
  key = Buffer.from(hkdfSync("sha256", boardToken, "goatboard", "credentials v1", 32));
  boardSecret = boardToken;
  cache.clear();
  secrets = null;
}

const row = (name: string) => `credential:${name}`;
const NAME = /^[a-z][a-z0-9_-]{0,40}$/;

interface Sealed {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

function stored(name: string): Sealed | null {
  const r = board.db.prepare("SELECT value FROM settings WHERE key = ?").get(row(name)) as { value: string } | undefined;
  if (!r) return null;
  try {
    return JSON.parse(r.value) as Sealed;
  } catch {
    return null;
  }
}

/** Encrypts and keeps a credential: a few named strings, such as an API key and an organization id. */
export function save(name: string, value: Record<string, string>) {
  if (!NAME.test(name)) throw new Error(`bad credential name: ${name}`);
  if (!key) throw new board.BoardError("the board cannot keep credentials yet: restart it", 503);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  // the name is authenticated too: a sealed value cannot be moved to another credential
  c.setAAD(Buffer.from(name));
  const data = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  const sealed: Sealed = { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  // written directly: setSetting would put the value in an event, the live stream and the audit log
  board.db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(row(name), JSON.stringify(sealed));
  cache.set(name, { ...value });
  secrets = null;
  board.emit("credentials.updated", "human", null, { name, saved: true });
}

/** A saved credential, or null when there is none or it cannot be read (another board token, or tampered with). */
export function read<T extends Record<string, string>>(name: string): T | null {
  if (cache.has(name)) return (cache.get(name) as T) ?? null;
  const s = stored(name);
  let out: T | null = null;
  if (s && key) {
    try {
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
      d.setAAD(Buffer.from(name));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      out = JSON.parse(Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8")) as T;
    } catch {
      out = null;
    }
  }
  if (key) cache.set(name, out);
  return out;
}

/** Whether a credential is saved, and whether this board can read it. */
export function status(name: string): "saved" | "unreadable" | null {
  if (!stored(name)) return null;
  return read(name) ? "saved" : "unreadable";
}

export function remove(name: string) {
  board.db.prepare("DELETE FROM settings WHERE key = ?").run(row(name));
  cache.delete(name);
  secrets = null;
  board.emit("credentials.updated", "human", null, { name, saved: false });
}

/** The last four characters of a secret, for the person to tell keys apart. */
export const hint = (secret: string) => (secret.length >= 12 ? `…${secret.slice(-4)}` : "…");
