// ─── Digital-kit handlers (Crawler Visibility Kit) ──────────────
//
// One-time $29 kit sold through PAI'D's existing hosted checkout
// (mode: "payment", ad_hoc line item) — the same rail credit-pack
// top-ups already use. Fulfilment is the PAI'D webhook; delivery is a
// signed, expiring download of the zip named by
// CRAWLER_VISIBILITY_KIT_ZIP_PATH.
//
//   GET  /v1/kits                         → public catalog
//   POST /v1/kits/checkout                → create a PAI'D checkout session
//   GET  /v1/kits/purchases               → caller's kit purchases
//   POST /v1/kits/:product_id/download-link → mint a signed download URL
//   GET  /v1/kits/download                → serve the zip for a valid token

import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJSON, sendError, readBody } from "./router.js";
import { ErrorCode, log } from "./logger.js";
import { resolveAuth } from "./billing.js";
import {
  createTopupCheckoutSession,
  loadPaidConfig,
  PaidError,
  checkoutIdempotencyKey,
  resolvePaidWebhookSecret,
} from "./paid-client.js";
import { publicUrl } from "./public-base.js";
import {
  listKitCatalog,
  getKitProduct,
  recordPendingKitPurchase,
  listKitPurchasesByAccount,
  accountOwnsKit,
  trackEvent,
} from "@axis/snapshots";

export const KIT_DOWNLOAD_TTL_MS = 15 * 60 * 1000;
const KIT_DOWNLOAD_DEV_SECRET = "axis-dev-kit-download";

/** HMAC key for download tokens. Reuses the already-configured PAI'D webhook secret. */
export function kitDownloadSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const paid = resolvePaidWebhookSecret(env);
  if (paid) return paid;
  if (env.NODE_ENV === "production") return null;
  return KIT_DOWNLOAD_DEV_SECRET;
}

export function kitZipPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.CRAWLER_VISIBILITY_KIT_ZIP_PATH?.trim();
  return raw || undefined;
}

export async function kitZipAvailable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const path = kitZipPath(env);
  if (!path) return false;
  try {
    const st = await stat(path);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function signKitDownload(secret: string, accountId: string, productId: string, exp: number): string {
  return createHmac("sha256", secret).update(`${accountId}\n${productId}\n${exp}`).digest("hex");
}

export function buildKitDownloadToken(
  accountId: string,
  productId: string,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): { token: string; expires_at: string } | null {
  const secret = kitDownloadSecret(env);
  if (!secret) return null;
  const exp = now + KIT_DOWNLOAD_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ a: accountId, p: productId, e: exp }), "utf8").toString("base64url");
  const sig = signKitDownload(secret, accountId, productId, exp);
  return { token: `${payload}.${sig}`, expires_at: new Date(exp).toISOString() };
}

export function verifyKitDownloadToken(
  token: string,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): { accountId: string; productId: string } | null {
  const secret = kitDownloadSecret(env);
  if (!secret) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let parsed: { a?: unknown; p?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      a?: unknown;
      p?: unknown;
      e?: unknown;
    };
  } catch {
    return null;
  }
  if (typeof parsed.a !== "string" || typeof parsed.p !== "string" || typeof parsed.e !== "number") {
    return null;
  }
  if (!Number.isFinite(parsed.e) || parsed.e < now) return null;
  const expected = signKitDownload(secret, parsed.a, parsed.p, parsed.e);
  try {
    if (!timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"))) return null;
  } catch {
    return null;
  }
  return { accountId: parsed.a, productId: parsed.p };
}

/** Same validated return-URL helper as paid-handlers: never trust Origin. */
function kitAppBaseUrl(): string {
  const candidates = [process.env.PAID_PUBLIC_APP_URL, process.env.AXIS_WEB_URL];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "*") continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
    } catch {
      // ignore an invalid candidate and try the next
    }
  }
  return "https://iliad.trustfabric.ai";
}

/** GET /v1/kits — public catalog of purchasable digital kits. */
export async function handleListKits(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    kits: listKitCatalog(),
    delivery_configured: await kitZipAvailable(),
  });
}

/** POST /v1/kits/checkout — start a PAI'D hosted checkout for a kit. Body: { product_id }. */
export async function handleCreateKitCheckout(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const auth = await resolveAuth(req);
  if (auth.anonymous || !auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required");
    return;
  }
  const account = auth.account;

  let body: { product_id?: unknown };
  try {
    const raw = await readBody(req);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    body = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const product_id = typeof body.product_id === "string" ? body.product_id : "";
  const kit = getKitProduct(product_id);
  if (!kit) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Unknown product_id");
    return;
  }

  if (!(await kitZipAvailable())) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Kit file is not configured on this server");
    return;
  }

  let config;
  try {
    config = loadPaidConfig();
  } catch (err) {
    log("error", "PAI'D config missing for kit checkout", { error: (err as Error).message });
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Payment processor not configured");
    return;
  }

  const base = kitAppBaseUrl();
  try {
    const session = await createTopupCheckoutSession(
      {
        amountCents: kit.price_cents,
        description: `AXIS Iliad — ${kit.name}`,
        successUrl: `${base}/?kit_checkout=success`,
        cancelUrl: `${base}/?kit_checkout=cancel`,
        customerEmail: account.email,
        metadata: {
          type: "axis_kit_purchase",
          account_id: account.account_id,
          product_id: kit.product_id,
          user_email: account.email,
        },
        idempotencyKey: checkoutIdempotencyKey(account.account_id, `kit:${kit.product_id}`),
      },
      config,
    );

    // MUST await before responding: the webhook keys fulfilment on this row.
    await recordPendingKitPurchase({
      account_id: account.account_id,
      product_id: kit.product_id,
      price_cents: kit.price_cents,
      paid_session_id: session.id,
    });

    void trackEvent(account.account_id, "checkout_started", "conversion", {
      processor: "paid",
      kind: "kit_purchase",
      product_id: kit.product_id,
      session_id: session.id,
    }).catch(() => {});

    sendJSON(res, 200, {
      checkout_url: session.url,
      session_id: session.id,
      product_id: kit.product_id,
      price_cents: kit.price_cents,
    });
  } catch (err) {
    if (err instanceof PaidError) {
      log("error", "PAI'D kit checkout session failed", { status: err.status, body: err.body.slice(0, 500) });
      sendError(res, 502, ErrorCode.UPSTREAM_ERROR, "Payment processor rejected request");
      return;
    }
    log("error", "PAI'D kit checkout error", { error: (err as Error).message });
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Checkout session create failed");
  }
}

/** GET /v1/kits/purchases — the caller's kit purchase history. */
export async function handleListMyKitPurchases(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const auth = await resolveAuth(req);
  if (auth.anonymous || !auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required");
    return;
  }
  sendJSON(res, 200, { purchases: await listKitPurchasesByAccount(auth.account.account_id) });
}

/** POST /v1/kits/:product_id/download-link — mint a signed, expiring download URL for a paid buyer. */
export async function handleCreateKitDownloadLink(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const auth = await resolveAuth(req);
  if (auth.anonymous || !auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required");
    return;
  }
  const product_id = params.product_id ?? "";
  const kit = getKitProduct(product_id);
  if (!kit) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Unknown kit");
    return;
  }
  if (!(await accountOwnsKit(auth.account.account_id, kit.product_id))) {
    sendError(res, 403, ErrorCode.FORBIDDEN, "Kit purchase required");
    return;
  }
  if (!(await kitZipAvailable())) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Kit file is not configured on this server");
    return;
  }
  const minted = buildKitDownloadToken(auth.account.account_id, kit.product_id);
  if (!minted) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Download signing is not configured");
    return;
  }
  sendJSON(res, 200, {
    download_url: publicUrl(`/v1/kits/download?token=${encodeURIComponent(minted.token)}`),
    expires_at: minted.expires_at,
    filename: kit.filename,
    product_id: kit.product_id,
  });
}

/** GET /v1/kits/download?token= — serve the zip when the signed token is valid and unexpired. */
export async function handleDownloadKit(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const token = url.searchParams.get("token") ?? "";
  const claims = token ? verifyKitDownloadToken(token) : null;
  if (!claims) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Invalid or expired download token");
    return;
  }
  const kit = getKitProduct(claims.productId);
  if (!kit) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Unknown kit");
    return;
  }
  if (!(await accountOwnsKit(claims.accountId, claims.productId))) {
    sendError(res, 403, ErrorCode.FORBIDDEN, "Kit purchase required");
    return;
  }
  const path = kitZipPath();
  if (!path || !(await kitZipAvailable())) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Kit file is not configured on this server");
    return;
  }
  const zip = await readFile(path);
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${kit.filename}"`,
    "Content-Length": zip.length,
    "Cache-Control": "no-store",
  });
  res.end(zip);
}
