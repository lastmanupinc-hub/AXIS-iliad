// One-shot digital-kit purchases routed through PAI'D hosted checkout.
//
// Mirrors credit_pack_purchases: a pending row is written when the checkout
// session is created, and the webhook flips it to succeeded exactly once.
// The grant is the purchase row itself — download handlers key off a
// succeeded row for (account_id, product_id). No tier change.

import { randomUUID } from "node:crypto";
import { sql, pgPlaceholders } from "./pg.js";

export type KitPurchaseStatus = "pending" | "succeeded";

export interface KitCatalogEntry {
  product_id: string;
  name: string;
  description: string;
  price_cents: number;
  filename: string;
}

export interface KitPurchase {
  purchase_id: string;
  account_id: string;
  product_id: string;
  price_cents: number;
  paid_session_id: string | null;
  paid_payment_intent_id: string | null;
  status: KitPurchaseStatus;
  created_at: string;
  succeeded_at: string | null;
}

/** The Crawler Visibility Kit — $29 one-time, slug crawler-visibility-kit. */
export const CRAWLER_VISIBILITY_KIT: KitCatalogEntry = {
  product_id: "crawler-visibility-kit",
  name: "Crawler Visibility Kit",
  description:
    "Playbook, 5 configs and a CI check to get your content into the HTML that GPTBot, ClaudeBot and PerplexityBot actually read.",
  price_cents: 2900,
  filename: "crawler-visibility-kit.zip",
};

const KIT_CATALOG: KitCatalogEntry[] = [CRAWLER_VISIBILITY_KIT];

export function listKitCatalog(): KitCatalogEntry[] {
  return KIT_CATALOG.map((p) => ({ ...p }));
}

export function getKitProduct(product_id: string): KitCatalogEntry | null {
  return KIT_CATALOG.find((p) => p.product_id === product_id) ?? null;
}

/** Record a PENDING purchase keyed by the PAI'D checkout session id. */
export async function recordPendingKitPurchase(input: {
  account_id: string;
  product_id: string;
  price_cents: number;
  paid_session_id: string;
}): Promise<KitPurchase> {
  const purchase: KitPurchase = {
    purchase_id: randomUUID(),
    account_id: input.account_id,
    product_id: input.product_id,
    price_cents: input.price_cents,
    paid_session_id: input.paid_session_id,
    paid_payment_intent_id: null,
    status: "pending",
    created_at: new Date().toISOString(),
    succeeded_at: null,
  };
  await sql.run(
    `INSERT INTO kit_purchases
      (purchase_id, account_id, product_id, price_cents, paid_session_id, paid_payment_intent_id, status, created_at, succeeded_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, NULL)`,
    [
      purchase.purchase_id,
      purchase.account_id,
      purchase.product_id,
      purchase.price_cents,
      purchase.paid_session_id,
      purchase.created_at,
    ],
  );
  return purchase;
}

/**
 * Idempotently settle a kit purchase. Returns the granted purchase on the FIRST
 * success only; null when the session is unknown or was already settled — so a
 * webhook retry never double-grants.
 */
export async function markKitPurchaseSucceeded(
  paid_session_id: string,
  payment_intent_id?: string,
): Promise<KitPurchase | null> {
  const pi = payment_intent_id ?? null;
  return await sql.tx<KitPurchase | null>(async (client) => {
    const sel = await client.query<KitPurchase>(
      pgPlaceholders(`SELECT * FROM kit_purchases WHERE paid_session_id = ? FOR UPDATE`),
      [paid_session_id],
    );
    const row = sel.rows[0];
    if (!row || row.status === "succeeded") return null;
    const now = new Date().toISOString();
    const upd = await client.query(
      pgPlaceholders(
        `UPDATE kit_purchases
            SET status = 'succeeded', succeeded_at = ?, paid_payment_intent_id = ?
          WHERE purchase_id = ? AND status = 'pending'`,
      ),
      [now, pi, row.purchase_id],
    );
    if ((upd.rowCount ?? 0) === 0) return null;
    return { ...row, status: "succeeded", succeeded_at: now, paid_payment_intent_id: pi };
  });
}

export async function getKitPurchaseBySession(
  paid_session_id: string,
): Promise<KitPurchase | null> {
  return (
    (await sql.one<KitPurchase>(
      `SELECT * FROM kit_purchases WHERE paid_session_id = ?`,
      [paid_session_id],
    )) ?? null
  );
}

export async function listKitPurchasesByAccount(
  account_id: string,
  limit = 50,
): Promise<KitPurchase[]> {
  return await sql.many<KitPurchase>(
    `SELECT * FROM kit_purchases
      WHERE account_id = ? ORDER BY created_at DESC LIMIT ?`,
    [account_id, limit],
  );
}

/** True when this account has a succeeded purchase of the given kit. */
export async function accountOwnsKit(account_id: string, product_id: string): Promise<boolean> {
  const row = await sql.one<{ purchase_id: string }>(
    `SELECT purchase_id FROM kit_purchases
      WHERE account_id = ? AND product_id = ? AND status = 'succeeded'
      LIMIT 1`,
    [account_id, product_id],
  );
  return Boolean(row);
}
