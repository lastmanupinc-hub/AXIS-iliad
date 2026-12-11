/**
 * Bug check F7: authorize only PREVIEWED the included credits, so N parallel
 * calls all passed against the same remaining allowance and all captured,
 * running past it with nothing paid. Authorize now reserves under the
 * per-account lock; a call that does not capture gives the credits back.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { resetTestDb, createAccount, createApiKey, getUsageCreditSummary, sql, creditsFromUsdCents } from "@axis/snapshots";
import { dispatch } from "./mcp-server.js";
import { authorizeMcpToolCredits, captureMcpToolCredits } from "./mcp-runtime.js";
import { resetAnalyticsForTests } from "./analytics.js";
import { getPricingTier } from "./mpp.js";

const ARGS = { operation: "query", namespace: "ns-f7", query: { kind: "count" } };

function mockReq(rawKey: string): IncomingMessage {
  return { headers: { authorization: `Bearer ${rawKey}` }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
}

describe("parallel metered calls cannot run past the included credits (F7)", () => {
  let accountId = "";
  let key = "";

  beforeEach(async () => {
    await resetTestDb();
    await resetAnalyticsForTests();
    const acct = await createAccount("F7", "f7@example.com", "paid");
    accountId = acct.account_id;
    key = (await createApiKey(acct.account_id)).rawKey;
  });

  it("with room for exactly one call, five concurrent calls: one runs, four are refused, nothing runs into overage", async () => {
    const perCall = creditsFromUsdCents(getPricingTier("iliad_analytics").standard_cents);
    const s = await getUsageCreditSummary(accountId, "paid");
    await sql.run(
      `INSERT INTO usage_credit_monthly (account_id, month_key, plan_id, monthly_allowance, included_credits_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accountId, s.month_key, s.plan_id, s.monthly_allowance, s.monthly_allowance - perCall, new Date().toISOString()],
    );

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((id) => dispatch("tools/call", { name: "iliad_analytics", arguments: ARGS }, id, mockReq(key))),
    );
    const ok = results.filter((r) => !(r as { result: { isError?: boolean } }).result.isError).length;
    expect(ok).toBe(1);

    const after = await getUsageCreditSummary(accountId, "paid");
    expect(after.included_credits_used).toBe(s.monthly_allowance);
    expect(after.overage_credits_this_month).toBe(0);
  });

  it("five authorizations in flight at once against room for one: one is admitted, four get the 402, no overage is captured", async () => {
    const perCall = creditsFromUsdCents(getPricingTier("iliad_analytics").standard_cents);
    const s = await getUsageCreditSummary(accountId, "paid");
    await sql.run(
      `INSERT INTO usage_credit_monthly (account_id, month_key, plan_id, monthly_allowance, included_credits_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accountId, s.month_key, s.plan_id, s.monthly_allowance, s.monthly_allowance - perCall, new Date().toISOString()],
    );
    const account = { account_id: accountId, tier: "paid" as const };
    // All five authorize before any of them captures -- the window a preview-only
    // authorize left open (each saw the same one call's worth of room).
    const settled = await Promise.allSettled(
      [1, 2, 3, 4, 5].map(() => authorizeMcpToolCredits(mockReq(key), account, "iliad_analytics")),
    );
    const admitted = settled.filter((r) => r.status === "fulfilled");
    expect(admitted).toHaveLength(1);
    for (const r of admitted) await captureMcpToolCredits(account, (r as PromiseFulfilledResult<Awaited<ReturnType<typeof authorizeMcpToolCredits>>>).value);
    const after = await getUsageCreditSummary(accountId, "paid");
    expect(after.included_credits_used).toBe(s.monthly_allowance);
    expect(after.overage_credits_this_month).toBe(0);
  });

  it("a refused call leaves no reservation behind (the counter is where the one success left it)", async () => {
    const perCall = creditsFromUsdCents(getPricingTier("iliad_analytics").standard_cents);
    const s = await getUsageCreditSummary(accountId, "paid");
    await sql.run(
      `INSERT INTO usage_credit_monthly (account_id, month_key, plan_id, monthly_allowance, included_credits_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accountId, s.month_key, s.plan_id, s.monthly_allowance, s.monthly_allowance - perCall + 1, new Date().toISOString()],
    );
    // Not enough room for even one call: refused with the 402 payment error, nothing drawn.
    const r = (await dispatch("tools/call", { name: "iliad_analytics", arguments: ARGS }, 1, mockReq(key))) as { result: { isError?: boolean } };
    expect(r.result.isError).toBe(true);
    expect((await getUsageCreditSummary(accountId, "paid")).included_credits_used).toBe(s.monthly_allowance - perCall + 1);
  });

  it("a tool that fails after authorize gives its reserved credits back", async () => {
    const before = (await getUsageCreditSummary(accountId, "paid")).included_credits_used;
    // `event: {}` passes the tool's pre-check, so authorize runs; the store then rejects it (no event.event).
    const r = (await dispatch("tools/call", { name: "iliad_analytics", arguments: { operation: "capture", namespace: "ns-f7", event: {} } }, 1, mockReq(key))) as { result: { isError?: boolean } };
    expect(r.result.isError).toBe(true);
    expect((await getUsageCreditSummary(accountId, "paid")).included_credits_used).toBe(before);
  });
});
