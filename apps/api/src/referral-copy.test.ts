/**
 * U3: the referral tools promised "micro-discounts" unlocked at 5 referrals and
 * "your effective dollar cost goes down", while the only live mechanism is a
 * usage reduction of at most 0.02% of a call's credits (rounded up to whole
 * credits) and the cash-discount helper (applyReferralDiscount) is used
 * nowhere. The copy now states what the code does.
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { IncomingMessage } from "node:http";
import { resetTestDb, createAccount, createApiKey, MAX_EARNED_MILLICENTS } from "@axis/snapshots";
import { dispatch } from "./mcp-server.js";

function req(key: string): IncomingMessage {
  return { headers: { authorization: `Bearer ${key}` }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
}

describe("referral tools say what a referral earns (U3)", () => {
  let key = "";
  beforeAll(async () => {
    await resetTestDb();
    const acct = await createAccount("Ref U3", "ref-u3@example.com", "free");
    key = (await createApiKey(acct.account_id)).rawKey;
  });

  for (const tool of ["get_referral_code", "get_referral_credits"]) {
    it(`${tool}: no unlock milestone, no promise that cash cost falls; the 0.02% credit reduction is stated`, async () => {
      const rpc = (await dispatch("tools/call", { name: tool, arguments: {} }, 1, req(key))) as { result: { content: Array<{ text: string }> } };
      const text = rpc.result.content[0].text;
      expect(text).not.toContain("unlock your first micro-discount");
      expect(text).not.toContain("effective dollar cost goes down");
      expect(text).toContain("Cash prices are unchanged");
      expect(text).toContain(`${((MAX_EARNED_MILLICENTS / 100_000) * 100).toFixed(2)}%`);
    });
  }
});
