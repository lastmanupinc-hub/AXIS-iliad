import { createHash, randomBytes } from "node:crypto";
import { sql } from "./pg.js";

/**
 * Admin sessions (bug check F2). The admin-elevation cookie carries a random,
 * expiring token -- never ADMIN_API_KEY itself. Only the token's SHA-256 is
 * stored, so a read of this table grants nothing. Kept in Postgres because the
 * API runs on more than one machine.
 */

export type AdminSessionSource = "admin_key" | "owner_social_login";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Issue a session valid for `ttlSeconds`; returns the raw token (the cookie value). */
export async function createAdminSession(source: AdminSessionSource, ttlSeconds: number): Promise<string> {
  const now = Date.now();
  // Lazy sweep of expired rows, the same pattern consumeOAuthState uses.
  await sql.run("DELETE FROM admin_sessions WHERE expires_at < ?", [new Date(now).toISOString()]);
  const token = randomBytes(32).toString("base64url");
  await sql.run(
    "INSERT INTO admin_sessions (token_hash, source, created_at, expires_at) VALUES (?, ?, ?, ?)",
    [hashToken(token), source, new Date(now).toISOString(), new Date(now + ttlSeconds * 1000).toISOString()],
  );
  return token;
}

/** True when `token` names an unexpired admin session. */
export async function isValidAdminSession(token: string): Promise<boolean> {
  if (!token) return false;
  const row = await sql.one<{ token_hash: string }>(
    "SELECT token_hash FROM admin_sessions WHERE token_hash = ? AND expires_at > ?",
    [hashToken(token), new Date().toISOString()],
  );
  return row !== undefined;
}

/** End a session (sign-out). Unknown tokens are a no-op. */
export async function revokeAdminSession(token: string): Promise<void> {
  if (!token) return;
  await sql.run("DELETE FROM admin_sessions WHERE token_hash = ?", [hashToken(token)]);
}

/** True when the account has a linked social identity (GitHub or Google). */
export async function accountHasSocialIdentity(accountId: string): Promise<boolean> {
  const row = await sql.one<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM accounts WHERE account_id = ? AND (github_id IS NOT NULL OR google_id IS NOT NULL)",
    [accountId],
  );
  return Number(row?.n ?? 0) > 0;
}
