/**
 * Bug check F5: chargeWithDiscounts drew the account's included credits down
 * BEFORE the overage was paid, so a 402 challenge (or a rail that is not
 * configured) still recorded usage, and an agent's challenge-then-retry drew
 * the credits twice. The draw-down is now a reservation, put back unless the
 * call goes ahead.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { resetTestDb, createAccount, getUsageCreditSummary, sql } from "@axis/snapshots";
import { chargeWithDiscounts } from "./handlers.js";
import { resetMppxCache } from "./mpp.js";

/** Run chargeWithDiscounts inside a real HTTP request (mppx writes the 402 to a real response). */
async function charge(account_id: string, cents: number): Promise<{ status: 402 | 200 } | null> {
  let done: Promise<{ status: 402 | 200 } | null> | undefined;
  const server = http.createServer((req, res) => {
    done = chargeWithDiscounts(req, res, account_id, cents, OPTS).then((r) => {
      if (!res.headersSent) { res.writeHead(r?.status === 200 ? 200 : 402); }
      if (!res.writableEnded) res.end();
      return r;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await fetch(`http://127.0.0.1:${port}/v1/analyze`, { method: "POST", body: "{}" });
  await res.text();
  const out = await done!; // the handler's own result, after its last write (release included)
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return out;
}

const OPTS = { currency: "usd", decimals: 2, description: "test", meta: { tool: "analyze_repo", tier: "paid" } };

async function paidAccountNearlyOutOfCredits(email: string): Promise<{ account_id: string; used: number }> {
  const account = await createAccount("F5", email, "paid");
  const summary = await getUsageCreditSummary(account.account_id, "paid");
  const used = Math.max(0, summary.monthly_allowance - 1); // one included credit left
  await sql.run(
    `INSERT INTO usage_credit_monthly (account_id, month_key, plan_id, monthly_allowance, included_credits_used, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [account.account_id, summary.month_key, summary.plan_id, summary.monthly_allowance, used, new Date().toISOString()],
  );
  return { account_id: account.account_id, used };
}

async function ledgerRows(account_id: string): Promise<number> {
  const r = await sql.one<{ n: string }>("SELECT COUNT(*) AS n FROM usage_credit_ledger WHERE account_id = ?", [account_id]);
  return Number(r?.n ?? 0);
}

describe("chargeWithDiscounts -- credits are drawn only when the call goes ahead (F5)", () => {
  beforeEach(async () => { await resetTestDb(); resetMppxCache(); });
  afterEach(() => { delete process.env.STRIPE_SECRET_KEY; delete process.env.TEMPO_RECIPIENT_ADDRESS; resetMppxCache(); });

  it("a 402 challenge puts the included credits back and records no usage", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_f5";
    const { account_id, used } = await paidAccountNearlyOutOfCredits("f5-challenge@example.com");
    const result = await charge(account_id, 5000);
    expect(result?.status).toBe(402);
    expect((await getUsageCreditSummary(account_id, "paid")).included_credits_used).toBe(used);
    expect(await ledgerRows(account_id)).toBe(0);
  });

  it("challenge then challenge again: nothing is drawn twice (the retry that pays draws once)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_f5";
    const { account_id, used } = await paidAccountNearlyOutOfCredits("f5-retry@example.com");
    await charge(account_id, 5000);
    await charge(account_id, 5000);
    expect((await getUsageCreditSummary(account_id, "paid")).included_credits_used).toBe(used);
    expect(await ledgerRows(account_id)).toBe(0);
  });

  it("no payment rail configured (null) also puts the credits back", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const { account_id, used } = await paidAccountNearlyOutOfCredits("f5-null@example.com");
    const result = await charge(account_id, 5000);
    expect(result).toBeNull();
    expect((await getUsageCreditSummary(account_id, "paid")).included_credits_used).toBe(used);
    expect(await ledgerRows(account_id)).toBe(0);
  });

  it("a call fully covered by included credits is drawn at once (unchanged)", async () => {
    const account = await createAccount("F5 covered", "f5-covered@example.com", "paid");
    const before = (await getUsageCreditSummary(account.account_id, "paid")).included_credits_used;
    const result = await charge(account.account_id, 50);
    expect(result?.status).toBe(200);
    expect((await getUsageCreditSummary(account.account_id, "paid")).included_credits_used).toBeGreaterThan(before);
    expect(await ledgerRows(account.account_id)).toBe(1);
  });
});
