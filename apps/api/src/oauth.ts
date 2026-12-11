import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { sendJSON, sendError, readBody } from "./router.js";
import { ErrorCode, log } from "./logger.js";
import { SESSION_COOKIE, readSessionCookie, ADMIN_COOKIE, readAdminCookie, constantTimeEqual } from "./billing.js";
import {
  createOAuthState,
  consumeOAuthState,
  createAuthCode,
  consumeAuthCode,
  getGitHubAuthUrl,
  exchangeGitHubCode,
  getGitHubUser,
  upsertAccountByGitHub,
  saveGitHubToken,
  getGoogleAuthUrl,
  exchangeGoogleCode,
  getGoogleUser,
  upsertAccountByGoogle,
  resolveApiKey,
  discardAccountSnapshotContent,
  createAdminSession,
  revokeAdminSession,
  accountHasSocialIdentity,
  type Account,
} from "@axis/snapshots";

function getOAuthConfig() {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  const callbackUrl = process.env.GITHUB_CALLBACK_URL ?? "http://localhost:4000/v1/auth/github/callback";
  const webAppUrl = process.env.AXIS_WEB_URL ?? "http://localhost:3000";
  return { clientId, clientSecret, callbackUrl, webAppUrl };
}

function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL ?? "http://localhost:4000/v1/auth/google/callback";
  const webAppUrl = process.env.AXIS_WEB_URL ?? "http://localhost:3000";
  return { clientId, clientSecret, callbackUrl, webAppUrl };
}

/** ~30-day session lifetime for the first-party cookie. */
const SESSION_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

/**
 * Build a Set-Cookie value for the first-party session. HttpOnly keeps the key
 * out of reach of any XSS; SameSite=Lax blocks cross-site POST/XHR (CSRF) while
 * surviving top-level navigations; Secure is set when the web app is served over
 * HTTPS. The cookie rides only on same-site requests, so it's a harmless no-op
 * until the API is served same-site with the web app — the response body still
 * carries the key during the cutover. Pass maxAgeSeconds=0 to clear it.
 */
function sessionCookie(value: string, maxAgeSeconds: number, webAppUrl: string): string {
  const secure = webAppUrl.startsWith("https://");
  return [
    `${SESSION_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    secure ? "Secure" : "",
  ].filter(Boolean).join("; ");
}

/**
 * F12 (bug check): login CSRF. The OAuth `state` was checked only against the
 * server's table, so a state minted for an attacker's browser completed a
 * callback in a victim's browser; and the hand-off code in the redirect URL
 * could be lifted and replayed in another browser. Both are now bound to the
 * browser: the start sets `state` in an HttpOnly cookie the callback must
 * match, and the callback sets a random nonce cookie the hand-off code is
 * sealed to (createAuthCode's browserNonce). Path-scoped to /v1/auth, Lax (a
 * top-level navigation back from GitHub/Google carries it; the web app's
 * same-site credentialed fetch to /v1/auth/exchange carries the nonce).
 */
const OAUTH_STATE_COOKIE = "axis_oauth_state";
const OAUTH_HANDOFF_COOKIE = "axis_oauth_handoff";
const OAUTH_STATE_MAX_AGE_S = 10 * 60;
const OAUTH_HANDOFF_MAX_AGE_S = 2 * 60;

function oauthCookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${name}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/v1/auth",
    `Max-Age=${maxAgeSeconds}`,
    secure ? "Secure" : "",
  ].filter(Boolean).join("; ");
}

function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim()) || null;
      } catch {
        return null; // a malformed cookie is no cookie (400 below), never a 500
      }
    }
  }
  return null;
}

/** True when the callback's `state` is the one this browser was given at the start. */
function stateMatchesBrowser(req: IncomingMessage, state: string): boolean {
  const cookie = readCookie(req, OAUTH_STATE_COOKIE);
  return cookie !== null && constantTimeEqual(cookie, state);
}

/** GET /v1/auth/github — initiate GitHub OAuth flow */
export async function handleGitHubOAuthStart(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { clientId, callbackUrl } = getOAuthConfig();
  if (!clientId) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "GitHub OAuth is not configured");
    return;
  }

  const state = await createOAuthState();
  const url = getGitHubAuthUrl(clientId, callbackUrl, state);
  res.writeHead(302, { Location: url, "Set-Cookie": oauthCookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_MAX_AGE_S, callbackUrl.startsWith("https://")) });
  res.end();
}

/** GET /v1/auth/github/callback — handle GitHub OAuth callback */
export async function handleGitHubOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { clientId, clientSecret, callbackUrl, webAppUrl } = getOAuthConfig();
  if (!clientId || !clientSecret) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "GitHub OAuth is not configured");
    return;
  }

  /* v8 ignore next */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  if (error) {
    const desc = url.searchParams.get("error_description") ?? error;
    res.writeHead(302, { Location: `${webAppUrl}/account?error=${encodeURIComponent(desc)}` });
    res.end();
    return;
  }

  if (!code || !state) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "Missing code or state parameter");
    return;
  }

  // Validate CSRF state: issued by this server AND to this browser (F12).
  if (!stateMatchesBrowser(req, state)) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "OAuth state does not match this browser; start the sign-in again");
    return;
  }
  if (!(await consumeOAuthState(state))) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Invalid or expired OAuth state");
    return;
  }

  try {
    // Exchange code for access token. redirect_uri must byte-match the one
    // used to authorize — GitHub only enforces this when the OAuth App has
    // more than one registered callback URL, which silently broke this
    // exchange the moment a second callback URL (the custom api.iliad domain,
    // alongside the original raw Render one) was added on GitHub's side
    // without this call ever being updated to match Google's (which always
    // sent it — see oauth-store.ts's exchangeGoogleCode).
    const tokenResponse = await exchangeGitHubCode(clientId, clientSecret, code, callbackUrl);

    // Get GitHub user profile
    const ghUser = await getGitHubUser(tokenResponse.access_token);

    // Find or create account, get API key
    const { account, rawKey, created } = await upsertAccountByGitHub(
      ghUser.id,
      ghUser.name,
      ghUser.email,
    );

    // Store the GitHub access token (encrypted) for later API use — BEST
    // EFFORT. This is a convenience for later private-repo calls, not part of
    // signing in, and it must never be able to fail the login itself: it
    // encrypts with AXIS_TOKEN_KEY, which fails CLOSED (throws) in production
    // when unset, and render.yaml declares that var `sync: false` so a fresh
    // environment has it unset until someone sets it by hand. That threw here,
    // inside the try, AFTER the account and API key already existed — so every
    // GitHub login died at the very last step and bounced back to the sign-in
    // screen, while Google's callback (which never stores a token) kept
    // working. Mirrors recordUsageBestEffort's convention elsewhere.
    try {
      await saveGitHubToken(account.account_id, tokenResponse.access_token, "oauth");
    } catch (err) {
      log("error", "github_token_store_failed", {
        account_id: account.account_id,
        message: err instanceof Error ? err.message : String(err),
      });
    }

    // Hand the key to the web app via a one-time code, NOT the URL — so the raw
    // key never appears in the address bar, browser history, Referer, or logs.
    const browserNonce = randomBytes(32).toString("hex");
    const handoffCode = await createAuthCode(rawKey, { browserNonce });
    const secureCookies = callbackUrl.startsWith("https://");
    const redirectUrl = new URL("/account", webAppUrl);
    redirectUrl.searchParams.set("code", handoffCode);
    redirectUrl.searchParams.set("login", "github");
    // A sign-in that created the account says so, so the web app can count the sign-up (taskgate T201).
    if (created) redirectUrl.searchParams.set("new_account", "1");
    res.writeHead(302, {
      Location: redirectUrl.toString(),
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Set-Cookie": [
        oauthCookie(OAUTH_STATE_COOKIE, "", 0, secureCookies),
        oauthCookie(OAUTH_HANDOFF_COOKIE, browserNonce, OAUTH_HANDOFF_MAX_AGE_S, secureCookies),
      ],
    });
    res.end();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "OAuth exchange failed";
    res.writeHead(302, { Location: `${webAppUrl}/account?error=${encodeURIComponent(msg)}` });
    res.end();
  }
}

/** GET /v1/auth/google — initiate Google OAuth flow */
export async function handleGoogleOAuthStart(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { clientId, callbackUrl } = getGoogleOAuthConfig();
  if (!clientId) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Google OAuth is not configured");
    return;
  }

  const state = await createOAuthState();
  const url = getGoogleAuthUrl(clientId, callbackUrl, state);
  res.writeHead(302, { Location: url, "Set-Cookie": oauthCookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_MAX_AGE_S, callbackUrl.startsWith("https://")) });
  res.end();
}

/** GET /v1/auth/google/callback — handle Google OAuth callback */
export async function handleGoogleOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { clientId, clientSecret, callbackUrl, webAppUrl } = getGoogleOAuthConfig();
  if (!clientId || !clientSecret) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Google OAuth is not configured");
    return;
  }

  /* v8 ignore next */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  if (error) {
    const desc = url.searchParams.get("error_description") ?? error;
    res.writeHead(302, { Location: `${webAppUrl}/account?error=${encodeURIComponent(desc)}` });
    res.end();
    return;
  }

  if (!code || !state) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "Missing code or state parameter");
    return;
  }

  // Validate CSRF state: issued by this server AND to this browser (F12).
  if (!stateMatchesBrowser(req, state)) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "OAuth state does not match this browser; start the sign-in again");
    return;
  }
  if (!(await consumeOAuthState(state))) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Invalid or expired OAuth state");
    return;
  }

  try {
    // Exchange code for access token (Google requires the redirect_uri to match).
    const tokenResponse = await exchangeGoogleCode(clientId, clientSecret, code, callbackUrl);

    // Get Google user profile (OIDC userinfo: sub, email, name).
    const gUser = await getGoogleUser(tokenResponse.access_token);

    // Find or create account, get API key (email-merge mirrors GitHub).
    // Only an address Google says it verified may merge into an existing account or stand as a verified one
    // (T106): an unverified Google address gets the placeholder address, never another account's key.
    const { rawKey, created } = await upsertAccountByGoogle(gUser.sub, gUser.name, gUser.email_verified ? gUser.email : null);

    // Hand the key to the web app via a one-time code, NOT the URL — so the raw
    // key never appears in the address bar, browser history, Referer, or logs.
    const browserNonce = randomBytes(32).toString("hex");
    const handoffCode = await createAuthCode(rawKey, { browserNonce });
    const secureCookies = callbackUrl.startsWith("https://");
    const redirectUrl = new URL("/account", webAppUrl);
    redirectUrl.searchParams.set("code", handoffCode);
    redirectUrl.searchParams.set("login", "google");
    if (created) redirectUrl.searchParams.set("new_account", "1");
    res.writeHead(302, {
      Location: redirectUrl.toString(),
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Set-Cookie": [
        oauthCookie(OAUTH_STATE_COOKIE, "", 0, secureCookies),
        oauthCookie(OAUTH_HANDOFF_COOKIE, browserNonce, OAUTH_HANDOFF_MAX_AGE_S, secureCookies),
      ],
    });
    res.end();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "OAuth exchange failed";
    res.writeHead(302, { Location: `${webAppUrl}/account?error=${encodeURIComponent(msg)}` });
    res.end();
  }
}

/** POST /v1/auth/exchange — trade a one-time OAuth code for the API key (body: { code }). */
export async function handleOAuthExchange(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: { code?: unknown };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }
  const code = body.code;
  if (typeof code !== "string" || !code) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "code is required");
    return;
  }
  const rawKey = await consumeAuthCode(code, { browserNonce: readCookie(req, OAUTH_HANDOFF_COOKIE) });
  if (!rawKey) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Invalid or expired code");
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const webAppUrl = getOAuthConfig().webAppUrl;
  // Establish a first-party HttpOnly session cookie. Effective once the API is
  // served same-site with the web app; until then it's simply not sent and the
  // body key is used (kept for backward compatibility during the cutover).
  const cookies = [sessionCookie(encodeURIComponent(rawKey), SESSION_COOKIE_MAX_AGE_S, webAppUrl)];
  // Owner auto-admin — see ownerAdminCookieFor's doc comment. Applies
  // regardless of which OAuth provider produced this code (GitHub/Google
  // both funnel through this one exchange).
  const resolved = await resolveApiKey(rawKey);
  const ownerCookie = await ownerAdminCookieFor(resolved?.account, webAppUrl);
  if (ownerCookie) cookies.push(ownerCookie);
  // The hand-off nonce is spent with its code.
  cookies.push(oauthCookie(OAUTH_HANDOFF_COOKIE, "", 0, webAppUrl.startsWith("https://")));
  res.setHeader("Set-Cookie", cookies);
  sendJSON(res, 200, { api_key: rawKey });
}

/** POST /v1/auth/session — exchange a raw api_key for the first-party HttpOnly session cookie,
 *  so the web (create-account / paste-key flows) never has to persist the bearer in localStorage.
 *  The key is validated first; the cookie value is the key (read back by resolveAuth). */
export async function handleCreateSession(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: { api_key?: unknown };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }
  const apiKey = body.api_key;
  if (typeof apiKey !== "string" || !apiKey) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "api_key is required");
    return;
  }
  const resolved = await resolveApiKey(apiKey);
  if (!resolved) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Invalid api_key");
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const webAppUrl = getOAuthConfig().webAppUrl;
  // No owner auto-admin here (bug check F2): a pasted API key is a credential
  // that lives in scripts and MCP configs, not a sign-in by the person. The
  // owner gets admin from a social sign-in (handleOAuthExchange) or by typing
  // the admin key (POST /v1/admin/session).
  const cookies = [sessionCookie(encodeURIComponent(apiKey), SESSION_COOKIE_MAX_AGE_S, webAppUrl)];
  res.setHeader("Set-Cookie", cookies);
  sendJSON(res, 200, { ok: true });
}

/** ~24h lifetime for the admin-elevation cookie — shorter than the 30-day
 *  session cookie since this proves a single shared high-privilege secret
 *  rather than an individual account; re-entering it occasionally is a fair
 *  trade for a smaller exposure window. */
const ADMIN_COOKIE_MAX_AGE_S = 24 * 60 * 60;

/** Build a Set-Cookie value for the admin-elevation cookie. Same flags as
 *  sessionCookie() above (HttpOnly/SameSite=Lax/Secure-when-https) — see
 *  that function's doc comment for the reasoning. Pass maxAgeSeconds=0 to clear. */
function adminCookie(value: string, maxAgeSeconds: number, webAppUrl: string): string {
  const secure = webAppUrl.startsWith("https://");
  return [
    `${ADMIN_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
    secure ? "Secure" : "",
  ].filter(Boolean).join("; ");
}

/**
 * Owner-identity auto-admin: when AXIS_OWNER_EMAIL is configured and the
 * account that just signed in through GitHub or Google (the one-time hand-off
 * code only those callbacks mint) has that exact email, return a Set-Cookie
 * string granting an admin session ALONGSIDE the normal session cookie. Lets
 * the owner log in with GitHub and get "the normal experience plus the
 * analytics page" from that one login (AdminPage.tsx's key form still works).
 *
 * Bug check F2: an address match alone is not proof. The account must also
 * have a verified address AND a linked GitHub/Google identity, so an email
 * sign-up that merely typed the owner's address never qualifies. The cookie
 * carries a random, expiring session token (admin_sessions), never
 * ADMIN_API_KEY. Returns null when unconfigured, the account isn't the
 * owner, or ADMIN_API_KEY itself isn't set (admin is off). Case-insensitive
 * email compare — providers don't guarantee a consistent case.
 */
async function ownerAdminCookieFor(account: Account | null | undefined, webAppUrl: string): Promise<string | null> {
  const ownerEmail = process.env.AXIS_OWNER_EMAIL;
  const adminKey = process.env.ADMIN_API_KEY;
  if (!ownerEmail || !adminKey || !account) return null;
  if (account.email.toLowerCase() !== ownerEmail.toLowerCase()) return null;
  if (!account.email_verified_at) return null;
  if (!(await accountHasSocialIdentity(account.account_id))) return null;
  const token = await createAdminSession("owner_social_login", ADMIN_COOKIE_MAX_AGE_S);
  log("info", "admin_session_issued", { source: "owner_social_login", account_id: account.account_id });
  return adminCookie(encodeURIComponent(token), ADMIN_COOKIE_MAX_AGE_S, webAppUrl);
}

/**
 * POST /v1/admin/session — exchange the raw ADMIN_API_KEY for an HttpOnly
 * admin-elevation cookie. The key is typed once by the owner and never
 * persisted client-side in any form: the cookie carries a random, expiring
 * admin-session token checked server-side (bug check F2), not the key.
 * billing.ts's isAdminCaller() accepts this cookie as an alternative to the
 * Authorization/X-Axis-Key header. Deny-by-default: a wrong key never sets
 * anything, just a 403.
 */
export async function handleAdminSessionLogin(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ownerKey = process.env.ADMIN_API_KEY;
  if (!ownerKey) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Admin access is not configured");
    return;
  }
  let body: { admin_key?: unknown };
  try {
    body = JSON.parse(await readBody(req)) as { admin_key?: unknown };
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }
  const adminKey = body.admin_key;
  if (typeof adminKey !== "string" || !adminKey) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "admin_key is required");
    return;
  }
  if (!constantTimeEqual(adminKey, ownerKey)) {
    sendError(res, 403, ErrorCode.FORBIDDEN, "Invalid admin key");
    return;
  }
  const token = await createAdminSession("admin_key", ADMIN_COOKIE_MAX_AGE_S);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", adminCookie(encodeURIComponent(token), ADMIN_COOKIE_MAX_AGE_S, getOAuthConfig().webAppUrl));
  sendJSON(res, 200, { ok: true });
}

/** DELETE /v1/admin/session — end the admin session the browser presents
 *  (revoked server-side, so a copied cookie stops working too) and clear the
 *  admin-elevation cookie. A revocation failure never blocks the clear. */
export async function handleAdminSessionLogout(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const token = readAdminCookie(req);
  if (token) {
    try {
      await revokeAdminSession(token);
    } catch (err) {
      log("error", "admin_session_revoke_failed", { message: err instanceof Error ? err.message : String(err) });
    }
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", adminCookie("", 0, getOAuthConfig().webAppUrl));
  sendJSON(res, 200, { ok: true });
}

/**
 * POST /v1/auth/logout — clear the first-party session cookie (HttpOnly, so it
 * must be cleared server-side) and discard the account's uploaded source
 * content (R5.7: "we don't keep your source" is a real guarantee only for the
 * web dashboard, whose login/logout gives us a discard trigger — API/CLI/MCP
 * callers have no session concept and are unaffected; see TermsPage.tsx).
 *
 * Cycle 28 audit finding: resolving via the general resolveAuth (which also
 * accepts Bearer/X-Axis-Key) would discard for ANY caller presenting a valid
 * API key to this route, not just a real web session — silently breaking the
 * "API/CLI/MCP callers are unaffected" claim for the edge case of an API
 * caller that happens to hit this web-specific endpoint. Resolving SPECIFICALLY
 * from the session cookie (ignoring any Bearer/X-Axis-Key header entirely for
 * this decision) makes that claim structurally true, not just conventionally
 * true. Account is resolved BEFORE the cookie is cleared. The discard is
 * best-effort: a failure here must never block logout itself.
 */
export async function handleOAuthLogout(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const sessionKey = readSessionCookie(req);
  if (sessionKey) {
    const resolved = await resolveApiKey(sessionKey);
    if (resolved) {
      try {
        const discarded = await discardAccountSnapshotContent(resolved.account.account_id);
        if (discarded > 0) {
          log("info", "logout_content_discarded", { account_id: resolved.account.account_id, snapshots: discarded });
        }
      } catch (err) {
        log("error", "logout_discard_failed", {
          account_id: resolved.account.account_id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", sessionCookie("", 0, getOAuthConfig().webAppUrl));
  sendJSON(res, 200, { ok: true });
}
