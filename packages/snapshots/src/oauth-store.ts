import { randomBytes, createHash, createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";
import { sql } from "./pg.js";
import { createAccount, getAccountByEmail, createApiKey, markAccountEmailVerified, revokeAccountAccessSurfaces } from "./billing-store.js";
import type { Account } from "./billing-types.js";

// ─── OAuth state management (CSRF protection) ──────────────────

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export async function createOAuthState(): Promise<string> {
  const state = randomBytes(32).toString("hex");
  await sql.run(
    "INSERT INTO oauth_states (state, created_at) VALUES (?, ?)",
    [state, new Date().toISOString()],
  );
  return state;
}

export async function consumeOAuthState(state: string): Promise<boolean> {
  // Delete expired states first
  const cutoff = new Date(Date.now() - STATE_TTL_MS).toISOString();
  await sql.run("DELETE FROM oauth_states WHERE created_at < ?", [cutoff]);

  // Try to consume
  const result = await sql.run("DELETE FROM oauth_states WHERE state = ?", [state]);
  return result.rowCount > 0;
}

// ─── One-time auth code (OAuth → web app handoff) ──────────────
// Single-use, short-TTL. The callback redirects with this opaque code instead
// of the raw API key, so the key never lands in the URL / browser history /
// Referer header / access logs.
//
// U5 (bug check): the codes lived in process memory, so a callback served by
// one Fly machine and an exchange served by another failed. They are now rows
// in Postgres. The row never holds anything usable on its own: it is found by
// a hash of the code and the key is sealed (AES-256-GCM) under a second hash
// of the code, which only the browser holding the code has. Consuming DELETEs
// the row (RETURNING), so a code is single-use across every machine.
const AUTH_CODE_TTL_MS = 60 * 1000;

function handoffId(code: string): string {
  return createHash("sha256").update(`axis-handoff-id\n${code}`).digest("hex");
}

function handoffKey(code: string): Buffer {
  return createHash("sha256").update(`axis-handoff-key\n${code}`).digest();
}

/**
 * F12 (bug check): a code minted with `browserNonce` is redeemable only by a
 * request that presents the same nonce (the HttpOnly cookie the callback set
 * on the browser that completed the sign-in), so a code lifted from one
 * browser's address bar and planted in another's cannot sign that browser in.
 */
export async function createAuthCode(rawKey: string, opts: { browserNonce?: string } = {}): Promise<string> {
  const now = Date.now();
  await sql.run("DELETE FROM oauth_handoff_codes WHERE expires_at < ?", [new Date(now).toISOString()]); // lazy sweep
  const code = randomBytes(32).toString("hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", handoffKey(code), iv);
  const ct = Buffer.concat([cipher.update(rawKey, "utf8"), cipher.final()]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
  const nonceHash = opts.browserNonce ? createHash("sha256").update(opts.browserNonce).digest("hex") : null;
  await sql.run(
    "INSERT INTO oauth_handoff_codes (code_id, sealed, created_at, expires_at, nonce_hash) VALUES (?, ?, ?, ?, ?)",
    [handoffId(code), sealed, new Date(now).toISOString(), new Date(now + AUTH_CODE_TTL_MS).toISOString(), nonceHash],
  );
  return code;
}

/** Consume a one-time code, returning the raw API key once (or null if unknown/expired/used). */
export async function consumeAuthCode(code: string, opts: { browserNonce?: string | null } = {}): Promise<string | null> {
  if (typeof code !== "string" || !code) return null;
  // Deleted before any check: a code is spent by its first presentation, right or wrong.
  const { rows } = await sql.run(
    "DELETE FROM oauth_handoff_codes WHERE code_id = ? RETURNING sealed, expires_at, nonce_hash",
    [handoffId(code)],
  );
  const row = rows[0] as { sealed: string; expires_at: string; nonce_hash: string | null } | undefined;
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) return null;
  if (row.nonce_hash) {
    const presented = opts.browserNonce ? createHash("sha256").update(opts.browserNonce).digest() : null;
    if (!presented || !timingSafeEqual(presented, Buffer.from(row.nonce_hash, "hex"))) return null;
  }
  try {
    const buf = Buffer.from(row.sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", handoffKey(code), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// ─── GitHub OAuth helpers ───────────────────────────────────────

export function getGitHubAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope: "read:user user:email",
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

export interface GitHubTokenResponse {
  access_token: string;
  token_type: string;
  scope: string;
}

export async function exchangeGitHubCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<GitHubTokenResponse> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!res.ok) {
    throw new Error(`GitHub token exchange failed: ${res.status}`);
  }

  const data = (await res.json()) as Record<string, string>;
  if (data.error) {
    throw new Error(`GitHub OAuth error: ${data.error_description ?? data.error}`);
  }
  // A 200 with no access_token (malformed/unexpected body) previously slipped
  // through `as unknown as` and propagated `access_token: undefined` downstream.
  if (typeof data.access_token !== "string" || data.access_token === "") {
    throw new Error("GitHub token exchange returned no access_token");
  }

  return {
    access_token: data.access_token,
    token_type: data.token_type ?? "bearer",
    scope: data.scope ?? "",
  };
}

export interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
}

export async function getGitHubUser(accessToken: string): Promise<GitHubUser> {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
    },
  });

  if (!res.ok) {
    throw new Error(`GitHub user fetch failed: ${res.status}`);
  }

  return (await res.json()) as GitHubUser;
}

// ─── Account upsert by GitHub identity ──────────────────────────

export async function getAccountByGitHubId(githubId: string): Promise<Account | undefined> {
  return await sql.one<Account>("SELECT * FROM accounts WHERE github_id = ?", [githubId]);
}

export async function linkGitHubId(accountId: string, githubId: string): Promise<boolean> {
  const result = await sql.run(
    "UPDATE accounts SET github_id = ? WHERE account_id = ?",
    [githubId, accountId],
  );
  return result.rowCount > 0;
}

/**
 * Find or create an account from GitHub OAuth data.
 * Priority: match by github_id → match by email → create new.
 * Returns the account, a fresh API key, and whether the account was created by this call (AXIS Launch taskgate
 * T201, 2026-11-06: the web counts a sign-up only when the server says one happened).
 */
export async function upsertAccountByGitHub(
  githubId: number,
  name: string | null,
  email: string | null,
): Promise<{ account: Account; rawKey: string; created: boolean }> {
  const gid = String(githubId);

  // 1. Match by github_id
  const byGid = await getAccountByGitHubId(gid);
  if (byGid) {
    const { rawKey } = await createApiKey(byGid.account_id, "oauth-login");
    return { account: byGid, rawKey, created: false };
  }

  // 2. Match by email — link github_id. GitHub attested the address, which verifies an email sign-up that never
  //    clicked its link (T106). An unverified account was made by whoever typed the address, so everything its
  //    holder set up (keys, tokens, webhooks, seats) is cut before the address's proven owner takes it (F4).
  if (email) {
    const byEmail = await getAccountByEmail(email);
    if (byEmail) {
      if (!byEmail.email_verified_at) await revokeAccountAccessSurfaces(byEmail.account_id);
      await linkGitHubId(byEmail.account_id, gid);
      await markAccountEmailVerified(byEmail.account_id);
      const { rawKey } = await createApiKey(byEmail.account_id, "oauth-login");
      return { account: { ...byEmail, email_verified_at: byEmail.email_verified_at ?? new Date().toISOString() }, rawKey, created: false };
    }
  }

  // 3. Create new account. The GitHub identity is the verification: there is no link to click, and the placeholder
  //    address an account gets when GitHub shares no email could never receive one.
  const displayName = name ?? `github-${githubId}`;
  const acctEmail = email ?? `${githubId}@github.oauth`;
  const account = await createAccount(displayName, acctEmail, "free", { email_verified_at: new Date().toISOString() });
  await linkGitHubId(account.account_id, gid);
  const { rawKey } = await createApiKey(account.account_id, "oauth-login");
  return { account, rawKey, created: true };
}

// ─── Google OAuth helpers ───────────────────────────────────────
// Google differs from GitHub in two remaining ways: the token endpoint is
// form-encoded (not JSON), and userinfo returns OIDC claims
// (`sub`, `email_verified`) rather than GitHub's numeric id/login.

export function getGoogleAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    prompt: "select_account",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export interface GoogleTokenResponse {
  access_token: string;
  token_type: string;
  scope: string;
  id_token?: string;
}

export async function exchangeGoogleCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string,
): Promise<GoogleTokenResponse> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });

  if (!res.ok) {
    throw new Error(`Google token exchange failed: ${res.status}`);
  }

  const data = (await res.json()) as Record<string, string>;
  if (data.error) {
    throw new Error(`Google OAuth error: ${data.error_description ?? data.error}`);
  }
  if (typeof data.access_token !== "string" || data.access_token === "") {
    throw new Error("Google token exchange returned no access_token");
  }

  return {
    access_token: data.access_token,
    token_type: data.token_type ?? "Bearer",
    scope: data.scope ?? "",
    id_token: data.id_token,
  };
}

export interface GoogleUser {
  sub: string;
  email: string | null;
  email_verified?: boolean;
  name: string | null;
}

export async function getGoogleUser(accessToken: string): Promise<GoogleUser> {
  const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    throw new Error(`Google user fetch failed: ${res.status}`);
  }

  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.sub !== "string" || data.sub === "") {
    throw new Error("Google userinfo returned no sub");
  }
  return {
    sub: data.sub,
    email: typeof data.email === "string" ? data.email : null,
    email_verified: data.email_verified === true,
    name: typeof data.name === "string" ? data.name : null,
  };
}

// ─── Account upsert by Google identity ──────────────────────────

export async function getAccountByGoogleId(googleId: string): Promise<Account | undefined> {
  return await sql.one<Account>("SELECT * FROM accounts WHERE google_id = ?", [googleId]);
}

export async function linkGoogleId(accountId: string, googleId: string): Promise<boolean> {
  const result = await sql.run(
    "UPDATE accounts SET google_id = ? WHERE account_id = ?",
    [googleId, accountId],
  );
  return result.rowCount > 0;
}

/**
 * Find or create an account from Google OAuth data.
 * Priority: match by google_id → match by email → create new. Mirrors the
 * GitHub email-merge so one human isn't split across two provider accounts.
 * Returns the account and a fresh API key.
 */
export async function upsertAccountByGoogle(
  googleSub: string,
  name: string | null,
  email: string | null,
): Promise<{ account: Account; rawKey: string; created: boolean }> {
  // 1. Match by google_id
  const byGid = await getAccountByGoogleId(googleSub);
  if (byGid) {
    const { rawKey } = await createApiKey(byGid.account_id, "oauth-login");
    return { account: byGid, rawKey, created: false };
  }

  // 2. Match by email — link google_id. Google attested the address (oauth.ts passes the email only when Google says
  //    it is verified), which verifies an email sign-up that never clicked its link (T106). An unverified account's
  //    access surfaces are cut first, as in the GitHub branch (F4).
  if (email) {
    const byEmail = await getAccountByEmail(email);
    if (byEmail) {
      if (!byEmail.email_verified_at) await revokeAccountAccessSurfaces(byEmail.account_id);
      await linkGoogleId(byEmail.account_id, googleSub);
      await markAccountEmailVerified(byEmail.account_id);
      const { rawKey } = await createApiKey(byEmail.account_id, "oauth-login");
      return { account: { ...byEmail, email_verified_at: byEmail.email_verified_at ?? new Date().toISOString() }, rawKey, created: false };
    }
  }

  // 3. Create new account. The Google identity is the verification (see the GitHub branch).
  const displayName = name ?? `google-${googleSub}`;
  const acctEmail = email ?? `${googleSub}@google.oauth`;
  const account = await createAccount(displayName, acctEmail, "free", { email_verified_at: new Date().toISOString() });
  await linkGoogleId(account.account_id, googleSub);
  const { rawKey } = await createApiKey(account.account_id, "oauth-login");
  return { account, rawKey, created: true };
}
