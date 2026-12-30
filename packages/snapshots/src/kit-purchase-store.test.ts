import { beforeEach, describe, expect, it } from "vitest";
import { resetTestDb } from "./pg-test.js";
import { createAccount } from "./billing-store.js";
import {
  CRAWLER_VISIBILITY_KIT,
  listKitCatalog,
  getKitProduct,
  recordPendingKitPurchase,
  markKitPurchaseSucceeded,
  getKitPurchaseBySession,
  listKitPurchasesByAccount,
  accountOwnsKit,
} from "./kit-purchase-store.js";

describe("kit purchases", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  it("exposes the Crawler Visibility Kit at $29", () => {
    const kits = listKitCatalog();
    expect(kits).toHaveLength(1);
    expect(getKitProduct("crawler-visibility-kit")).toMatchObject({
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
    });
    expect(CRAWLER_VISIBILITY_KIT.price_cents).toBe(2900);
    expect(getKitProduct("nope")).toBeNull();
  });

  it("records a pending purchase keyed by session id", async () => {
    const acct = await createAccount("Buyer", "kit-buyer@example.com", "free");
    const p = await recordPendingKitPurchase({
      account_id: acct.account_id,
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
      paid_session_id: "cs_kit_1",
    });
    expect(p.status).toBe("pending");
    expect((await getKitPurchaseBySession("cs_kit_1"))?.purchase_id).toBe(p.purchase_id);
    expect(await accountOwnsKit(acct.account_id, "crawler-visibility-kit")).toBe(false);
  });

  it("marks a purchase succeeded once and is idempotent on retry", async () => {
    const acct = await createAccount("Buyer", "kit-once@example.com", "free");
    await recordPendingKitPurchase({
      account_id: acct.account_id,
      product_id: "crawler-visibility-kit",
      price_cents: 2900,
      paid_session_id: "cs_kit_2",
    });
    const first = await markKitPurchaseSucceeded("cs_kit_2", "pi_kit_2");
    expect(first?.status).toBe("succeeded");
    expect(await accountOwnsKit(acct.account_id, "crawler-visibility-kit")).toBe(true);
    const retry = await markKitPurchaseSucceeded("cs_kit_2", "pi_kit_2");
    expect(retry).toBeNull();
    const history = await listKitPurchasesByAccount(acct.account_id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe("succeeded");
  });

  it("returns null for an unknown session", async () => {
    expect(await markKitPurchaseSucceeded("cs_missing")).toBeNull();
  });
});
