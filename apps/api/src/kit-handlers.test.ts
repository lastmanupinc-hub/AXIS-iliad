import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import {
  resetTestDb,
  getAccountByEmail,
  recordPendingKitPurchase,
  markKitPurchaseSucceeded,
} from "@axis/snapshots";
import { Router } from "./router.js";
import { startTestServer } from "./test-helpers.js";
import { handleCreateAccount } from "./billing.js";
import { handlePaidWebhook } from "./paid-handlers.js";
import {
  handleListKits,
  handleCreateKitCheckout,
  handleListMyKitPurchases,
  handleCreateKitDownloadLink,
  handleDownloadKit,
  buildKitDownloadToken,
  verifyKitDownloadToken,
} from "./kit-handlers.js";
import { resetRateLimits } from "./rate-limiter.js";

const SIGNING_KEY = "whsec_paid_kit_test";
let server: Server;
let testPort = 0;
let zipDir = "";
let zipPath = "";

interface Res { status: number; data: Record<string, unknown>; raw: Buffer; headers: Record<string, string | string[] | undefined> }

async function req(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined;
    const hdrs: Record<string, string> = { "Content-Type": "application/json", ...headers };
    const r = require("node:http").request(
      { hostname: "127.0.0.1", port: testPort, path, method, headers: hdrs },
      (res: import("node:http").IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let data: unknown;
          try { data = JSON.parse(raw.toString("utf-8")); } catch { data = raw.toString("utf-8"); }
          resolve({
            status: res.statusCode ?? 0,
            data: data as Record<string, unknown>,
            raw,
            headers: res.headers,
          });
        });
      },
    );
    r.on("error", reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function signPaid(payload: string, ts: number = Math.floor(Date.now() / 1000)): string {
  const hex = createHmac("sha256", SIGNING_KEY).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${hex}`;
}

beforeAll(async () => {
  await resetTestDb();
  resetRateLimits();
  zipDir = mkdtempSync(join(tmpdir(), "cvk-"));
  zipPath = join(zipDir, "crawler-visibility-kit.zip");
  writeFileSync(zipPath, Buffer.from("PK\u0003\u0004fake-kit-zip"));

  process.env.PAID_API_KEY = "sk_live_test";
  process.env.PAID_MERCHANT_ID = "acct_test";
  process.env.PAID_API_BASE_URL = "https://paid.test/v1";
  process.env.PAID_WEBHOOK_SIGNING_KEY = SIGNING_KEY;
  process.env.CRAWLER_VISIBILITY_KIT_ZIP_PATH = zipPath;
  process.env.PAID_PUBLIC_APP_URL = "https://iliad.trustfabric.ai";
  process.env.PUBLIC_API_BASE = "https://api.iliad.trustfabric.ai";

  const router = new Router();
  router.post("/v1/accounts", handleCreateAccount);
  router.get("/v1/kits", handleListKits);
  router.post("/v1/kits/checkout", handleCreateKitCheckout);
  router.get("/v1/kits/purchases", handleListMyKitPurchases);
  router.get("/v1/kits/download", handleDownloadKit);
  router.post("/v1/kits/:product_id/download-link", handleCreateKitDownloadLink);
  router.post("/portal/api/paid/webhook", handlePaidWebhook);
  const ts = await startTestServer(router);
  server = ts.server;
  testPort = ts.port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  delete process.env.PAID_API_KEY;
  delete process.env.PAID_MERCHANT_ID;
  delete process.env.PAID_API_BASE_URL;
  delete process.env.PAID_WEBHOOK_SIGNING_KEY;
  delete process.env.CRAWLER_VISIBILITY_KIT_ZIP_PATH;
  delete process.env.PAID_PUBLIC_APP_URL;
  delete process.env.PUBLIC_API_BASE;
  if (zipDir) rmSync(zipDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetTestDb();
  resetRateLimits();
  process.env.CRAWLER_VISIBILITY_KIT_ZIP_PATH = zipPath;
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("unexpected network call — fetch must be mocked in tests"),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createAccount(email: string): Promise<{ account_id: string; api_key: string }> {
  const r = await req("POST", "/v1/accounts", { name: "Kit Buyer", email });
  const account = r.data.account as { account_id: string };
  const api_key = r.data.api_key as { raw_key: string };
  return { account_id: account.account_id, api_key: api_key.raw_key };
}

describe("GET /v1/kits", () => {
  it("lists the $29 Crawler Visibility Kit", async () => {
    const r = await req("GET", "/v1/kits");
    expect(r.status).toBe(200);
    const kits = r.data.kits as Array<Record<string, unknown>>;
    expect(kits[0]?.product_id).toBe("crawler-visibility-kit");
    expect(kits[0]?.price_cents).toBe(2900);
    expect(r.data.delivery_configured).toBe(true);
  });
});

describe("POST /v1/kits/checkout", () => {
  it("requires authentication", async () => {
    const r = await req("POST", "/v1/kits/checkout", { product_id: "crawler-visibility-kit" });
    expect(r.status).toBe(401);
  });

  it("rejects an unknown product_id", async () => {
    const acct = await createAccount("kit-unknown@test.com");
    const r = await req("POST", "/v1/kits/checkout", { product_id: "nope" }, { Authorization: `Bearer ${acct.api_key}` });
    expect(r.status).toBe(400);
  });

  it("returns 503 when the kit zip is not configured", async () => {
    delete process.env.CRAWLER_VISIBILITY_KIT_ZIP_PATH;
    const acct = await createAccount("kit-nozip@test.com");
    const r = await req(
      "POST",
      "/v1/kits/checkout",
      { product_id: "crawler-visibility-kit" },
      { Authorization: `Bearer ${acct.api_key}` },
    );
    expect(r.status).toBe(503);
  });

  it("creates a one-time PAI'D checkout session for the kit", async () => {
    const acct = await createAccount("kit-checkout@test.com");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "cs_kit_ok", url: "https://pay.paid.test/cs_kit_ok", status: "open" }), { status: 200 }),
    );
    const r = await req(
      "POST",
      "/v1/kits/checkout",
      { product_id: "crawler-visibility-kit" },
      { Authorization: `Bearer ${acct.api_key}` },
    );
    expect(r.status).toBe(200);
    expect(r.data.checkout_url).toBe("https://pay.paid.test/cs_kit_ok");
    expect(r.data.price_cents).toBe(2900);
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const sent = JSON.parse(String(init.body)) as {
      mode: string;
      amount_total_minor: number;
      line_items: Array<{ ad_hoc: { amount: number } }>;
      metadata: Record<string, string>;
      success_url: string;
    };
    expect(sent.mode).toBe("payment");
    expect(sent.amount_total_minor).toBe(2900);
    expect(sent.line_items[0]?.ad_hoc.amount).toBe(2900);
    expect(sent.metadata.type).toBe("axis_kit_purchase");
    expect(sent.metadata.product_id).toBe("crawler-visibility-kit");
    expect(sent.metadata.plan_id).toBeUndefined();
    expect(sent.success_url).toBe("https://iliad.trustfabric.ai/?kit_checkout=success");
  });
});

describe("POST /portal/api/paid/webhook — kit purchases", () => {
  it("grants the kit once and leaves the account tier unchanged", async () => {
    const acct = await createAccount("kit-webhook@test.com");
    await recordPendingKitPurchase({
      account_id: acct.account_id,
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
      paid_session_id: "cs_kit_wh_1",
    });
    const body = JSON.stringify({
      type: "checkout.session.completed",
      data: { id: "cs_kit_wh_1", payment_intent: "pi_kit_wh_1", metadata: { type: "axis_kit_purchase", product_id: "crawler-visibility-kit" } },
    });
    const r = await req("POST", "/portal/api/paid/webhook", body, { "paid-signature": signPaid(body) });
    expect(r.status).toBe(200);
    expect(r.data.kit_purchase).toBe(true);
    expect((await getAccountByEmail("kit-webhook@test.com"))?.tier).toBe("free");

    const again = await req("POST", "/portal/api/paid/webhook", body, { "paid-signature": signPaid(body) });
    expect(again.status).toBe(200);
    expect(again.data.kit_purchase).toBe(false);
    expect((await getAccountByEmail("kit-webhook@test.com"))?.tier).toBe("free");
  });
});

describe("signed kit download", () => {
  it("refuses a download link before payment", async () => {
    const acct = await createAccount("kit-unpaid@test.com");
    const r = await req(
      "POST",
      "/v1/kits/crawler-visibility-kit/download-link",
      {},
      { Authorization: `Bearer ${acct.api_key}` },
    );
    expect(r.status).toBe(403);
  });

  it("mints an expiring link for a paid buyer and serves the zip", async () => {
    const acct = await createAccount("kit-paid@test.com");
    await recordPendingKitPurchase({
      account_id: acct.account_id,
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
      paid_session_id: "cs_kit_dl_1",
    });
    await markKitPurchaseSucceeded("cs_kit_dl_1", "pi_kit_dl_1");

    const minted = await req(
      "POST",
      "/v1/kits/crawler-visibility-kit/download-link",
      {},
      { Authorization: `Bearer ${acct.api_key}` },
    );
    expect(minted.status).toBe(200);
    const downloadUrl = String(minted.data.download_url);
    expect(downloadUrl).toContain("/v1/kits/download?token=");
    const token = new URL(downloadUrl).searchParams.get("token") ?? "";
    expect(verifyKitDownloadToken(token)?.accountId).toBe(acct.account_id);

    const dl = await req("GET", `/v1/kits/download?token=${encodeURIComponent(token)}`);
    expect(dl.status).toBe(200);
    expect(String(dl.headers["content-type"])).toContain("application/zip");
    expect(dl.raw.toString("utf8")).toContain("fake-kit-zip");
  });

  it("rejects an expired or tampered token", async () => {
    const acct = await createAccount("kit-expired@test.com");
    await recordPendingKitPurchase({
      account_id: acct.account_id,
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
      paid_session_id: "cs_kit_dl_2",
    });
    await markKitPurchaseSucceeded("cs_kit_dl_2");
    const expired = buildKitDownloadToken(acct.account_id, "crawler-visibility-kit", Date.now() - 20 * 60 * 1000);
    expect(expired).toBeTruthy();
    const r = await req("GET", `/v1/kits/download?token=${encodeURIComponent(expired!.token)}`);
    expect(r.status).toBe(401);

    const good = buildKitDownloadToken(acct.account_id, "crawler-visibility-kit");
    const tampered = `${good!.token.slice(0, -2)}aa`;
    const bad = await req("GET", `/v1/kits/download?token=${encodeURIComponent(tampered)}`);
    expect(bad.status).toBe(401);
  });
});
