import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJSON, sendError, readBody } from "./router.js";
import { requireAuth, isAdminCaller } from "./billing.js";
import type { AuthContext } from "./billing.js";
import { ErrorCode } from "./logger.js";
import {
  getSystemStats,
  listAllAccounts,
  getRecentActivity,
  getMcpUsageWindows,
  getMcpUsageSummary,
  getMcpUsageNewVsReturning,
  getRestUsageSummary,
  getGrowthSnapshot,
  getFunnelMetrics,
  grantEntitlement,
  listEntitlements,
  enableProgram,
  getLatestAgenticCommerceIndex,
  getLatestPublishedAgenticCommerceEdition,
  getPaymentFunnelStats,
  getSettledRevenue,
} from "@axis/snapshots";
import { PRODUCT_IDS, getProduct } from "@axis/generator-core";

/**
 * Require admin access. Validates auth first, then checks the caller against
 * the ADMIN_API_KEY env var via billing.ts's shared isAdminCaller() — the
 * same check every other admin gate in the codebase uses (Authorization
 * Bearer, X-Axis-Key, or the owner's HttpOnly admin-elevation cookie).
 * Returns null (and sends 403) on failure. This used to re-parse the
 * Authorization header itself, accepting only Bearer — a real gap the
 * admin-page-reachability fix closed by consolidating onto isAdminCaller,
 * which also picks up X-Axis-Key and the admin cookie for free.
 */
export async function requireAdmin(req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> {
  const ctx = await requireAuth(req, res);
  if (!ctx) return null; // 401 already sent

  if (!process.env.ADMIN_API_KEY) {
    sendError(res, 403, "FORBIDDEN", "Admin endpoints are not configured");
    return null;
  }

  if (!(await isAdminCaller(req))) {
    sendError(res, 403, "FORBIDDEN", "Admin access required");
    return null;
  }

  return ctx;
}

/**
 * The live usage counters the public GET /v1/stats used to carry, before the
 * owner's no-public-usage-numbers rule reached Iliad (2026-10-13, AXIS Launch
 * taskgate T24). They are the operator's alone now; GET /v1/admin/stats serves
 * them as `live_counters`. Same fields and the same arithmetic as the old
 * public body, so nothing the operator read was lost, only made private:
 *   mcp_calls_today / mcp_calls_total / top_tools — this process's in-memory
 *     MCP call counters (reset on restart; the restart-durable ledger is
 *     GET /v1/admin/mcp-usage)
 *   x402_challenges_issued — the payment funnel's challenge count
 *   paid_settlements — real settled payments (a ping_payment probe counts
 *     only when it collected cash in-band, bug check F8; its $0 simulation
 *     is a challenge); paid_settlements_cents — real settled cash only
 * The DB reads are best-effort, as they were on the public route: a DB hiccup
 * leaves those four at 0 rather than failing the operator's read.
 * mcp-server.js is imported dynamically (as handlers.ts's /performance does)
 * because a static import would close a cycle back through handlers.ts.
 */
export async function getLiveUsageCounters(): Promise<{
  mcp_calls_today: number;
  mcp_calls_total: number;
  protocol_calls: number;
  x402_challenges_issued: number;
  paid_settlements: number;
  paid_settlements_cents: number;
  top_tools: Array<{ tool: string; count: number }>;
  process_started_at: string;
  date: string;
}> {
  const { getMcpCallCounters } = await import("./mcp-server.js");
  const c = getMcpCallCounters();
  let x402ChallengesIssued = 0;
  let probeSettlements = 0;
  let paidSettlementsCount = 0;
  let paidSettlementsCents = 0;
  try {
    const [funnel, revenue] = await Promise.all([getPaymentFunnelStats(), getSettledRevenue()]);
    x402ChallengesIssued = funnel.x402_challenges_issued;
    probeSettlements = funnel.probe_settlements;
    paidSettlementsCount = revenue.all_time_count;
    paidSettlementsCents = revenue.all_time_cents;
  } catch {
    /* best-effort — the four DB-backed counters stay at 0 */
  }
  return {
    mcp_calls_today: c.today,
    mcp_calls_total: c.total,
    protocol_calls: c.today,
    x402_challenges_issued: x402ChallengesIssued,
    paid_settlements: paidSettlementsCount + probeSettlements,
    paid_settlements_cents: paidSettlementsCents,
    top_tools: Object.entries(c.byTool)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([tool, count]) => ({ tool, count })),
    process_started_at: c.startedAt,
    date: c.todayDate,
  };
}

/** GET /v1/admin/stats — system-wide statistics plus the live usage counters (admin only) */
export async function handleAdminStats(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  const stats = await getSystemStats();
  sendJSON(res, 200, { ...stats, live_counters: await getLiveUsageCounters() });
}

/** GET /v1/admin/accounts — paginated account list (requires auth) */
export async function handleAdminAccounts(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  /* v8 ignore next — req.url always present in tests */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  /* v8 ignore next — compound parseInt||fallback tested in admin.test.ts (limit=abc,0,200+) */
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 200);
  const offset = Math.max(parseInt(url.searchParams.get("offset") ?? "0", 10) || 0, 0);

  const result = await listAllAccounts(limit, offset);
  sendJSON(res, 200, { ...result, limit, offset });
}

/** GET /v1/admin/activity — recent activity across all accounts (requires auth) */
export async function handleAdminActivity(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  /* v8 ignore next — req.url always present in tests */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  /* v8 ignore next — compound parseInt||fallback tested in admin.test.ts */
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 200);

  const events = await getRecentActivity(limit);
  sendJSON(res, 200, { events, count: events.length });
}

/**
 * GET /v1/admin/mcp-usage — persistent MCP call telemetry (admin only).
 * Optional ?window_days=N (default 30, clamped 1..365) sets the analytics window.
 */
export async function handleAdminMcpUsage(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  /* v8 ignore next — req.url always present in tests */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const windowDays = Math.min(
    Math.max(parseInt(url.searchParams.get("window_days") ?? "30", 10) || 30, 1),
    365,
  );

  sendJSON(res, 200, {
    windows: await getMcpUsageWindows(),
    summary: await getMcpUsageSummary({ windowDays }),
    new_vs_returning: await getMcpUsageNewVsReturning({ windowDays }),
    agentic_commerce_index: await getAgenticCommerceIndexAdminView(),
  });
}

/**
 * The agentic-commerce index's stored state, for the owner's checks
 * (AXIS Launch taskgate T16). The public GET /v1/agentic-commerce-index is
 * dark — the router's own 404 — until a week clears the privacy floor, so
 * this admin-only view is the one place to see what the schedule computed:
 *   public_edition — what the public route serves now (null ⇒ it answers 404)
 *   latest_week    — the most recent week the schedule stored, with its
 *                    document's status ("published" or "insufficient_data")
 *   latest_week_document — that week's stored JSON (shares only, no counts)
 * Exported for tests. Reads the store directly rather than importing
 * agentic-commerce-index.ts, which would close an import cycle through
 * mcp-tool-impls.ts → handlers.ts → this file.
 */
export async function getAgenticCommerceIndexAdminView(): Promise<{
  public_edition: { period_start: string; period_end: string; published_at: string } | null;
  latest_week: { period_start: string; period_end: string; published_at: string; edition_status: string | null } | null;
  latest_week_document: unknown;
}> {
  const [edition, latest] = await Promise.all([
    getLatestPublishedAgenticCommerceEdition(),
    getLatestAgenticCommerceIndex(),
  ]);
  let document: unknown = null;
  let editionStatus: string | null = null;
  if (latest) {
    document = JSON.parse(latest.payload) as unknown;
    const status = (document as { status?: unknown }).status;
    editionStatus = typeof status === "string" ? status : null;
  }
  return {
    public_edition: edition
      ? { period_start: edition.period_start, period_end: edition.period_end, published_at: edition.published_at }
      : null,
    latest_week: latest
      ? { period_start: latest.period_start, period_end: latest.period_end, published_at: latest.published_at, edition_status: editionStatus }
      : null,
    latest_week_document: document,
  };
}

/**
 * GET /v1/admin/rest-usage — cross-account REST program telemetry (admin
 * only), the program-side twin of GET /v1/admin/mcp-usage above. Optional
 * ?window_days=N (default 30, clamped 1..365), same shape as the MCP
 * endpoint. See getRestUsageSummary's own doc comment (billing-store.ts) for
 * why this reports both a program breakdown (usage_records) and an endpoint
 * breakdown (account_api_calls) — some REST features (fleet, seats,
 * Firecrawl) have no snapshot to attach a usage_records row to.
 */
export async function handleAdminRestUsage(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  /* v8 ignore next — req.url always present in tests */
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const windowDays = Math.min(
    Math.max(parseInt(url.searchParams.get("window_days") ?? "30", 10) || 30, 1),
    365,
  );

  sendJSON(res, 200, await getRestUsageSummary({ windowDays }));
}

/**
 * GET /v1/admin/revenue — growth & revenue readout (admin only). The data source
 * for the ME-01 monetization-execution score: concrete account growth + metered
 * overage + active subscriptions, a transparent MRR estimate, and the funnel's
 * conversion/activation rates — all from local data, no external dashboards.
 *
 * `revenue.estimated_mrr_cents` and `revenue.settled_mrr_cents` are DISTINCT keys
 * (WO-19, revenue-mrr-tracker) — the former is a tier-count estimate, the latter
 * is derived from settled payments (usage_credit_ledger overage + payment_receipts)
 * and reads a true $0 until real money moves. Never conflate the two.
 */
export async function handleAdminRevenue(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  const growth = await getGrowthSnapshot();
  const funnel = await getFunnelMetrics();
  const mcp = await getMcpUsageSummary({ windowDays: 30 });

  sendJSON(res, 200, {
    ...growth,
    funnel: {
      conversion_rate: funnel.conversion_rate,
      activation_rate: funnel.activation_rate,
      by_stage: funnel.by_stage,
    },
    mcp_engagement: {
      window_days: mcp.window_days,
      total_calls: mcp.total_calls,
      unique_accounts: mcp.unique_accounts,
    },
  });
}

// ─── Hub-and-spoke product entitlements ────────────────────────
// docs/saas-strategy/CONSOLIDATION.md. Deliberately a NEW, additive-only
// surface: neither handler touches accounts.tier or any of the 43 existing
// tier-gated call sites. Every current paid/suite account's program access
// is completely unchanged by this file. This is the end-to-end proof that
// @axis/snapshots' entitlement plumbing (grantEntitlement/listEntitlements)
// works over a real HTTP request — not a retrofit of an existing gate.
//
// No self-serve purchase path exists yet (no spoke product has a subdomain
// or live billing — see CONSOLIDATION.md's build order). Granting is
// admin-only until one does.

/** GET /v1/account/entitlements — list the caller's own granted products */
export async function handleListEntitlements(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAuth(req, res);
  /* v8 ignore next */
  if (!ctx) return;

  const entitlements = await listEntitlements(ctx.account!.account_id);
  sendJSON(res, 200, {
    entitlements: entitlements.map((e) => ({
      product_id: e.product_id,
      product_name: getProduct(e.product_id)?.name ?? e.product_id,
      granted_at: e.granted_at,
      source: e.source,
    })),
  });
}

/** POST /v1/admin/entitlements/grant — grant one account access to one spoke product */
export async function handleAdminGrantEntitlement(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readBody(req)) as Record<string, unknown>;
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const accountId = body.account_id;
  const productId = body.product_id;
  if (typeof accountId !== "string" || !accountId) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "account_id is required");
    return;
  }
  if (typeof productId !== "string" || !PRODUCT_IDS.includes(productId)) {
    sendError(
      res,
      400,
      ErrorCode.INVALID_FORMAT,
      `product_id must be one of: ${PRODUCT_IDS.join(", ")}`,
    );
    return;
  }

  // Write BOTH tables. account_entitlements records WHAT was bought;
  // program_entitlements is what isProgramEnabled() actually gates on. Until
  // 2026-08-18 this endpoint wrote only the first and returned {granted:true} —
  // so an operator remediating a locked-out customer got a success response and
  // changed nothing they could observe. `hasEntitlement` (the reader for
  // account_entitlements) has no production caller at all; the access-bearing
  // table is program_entitlements, and it was never touched here.
  const product = getProduct(productId);
  await grantEntitlement(accountId, productId, "manual");
  const programs = product?.programs ?? [];
  for (const program of programs) {
    await enableProgram(accountId, program);
  }
  sendJSON(res, 200, {
    granted: true,
    account_id: accountId,
    product_id: productId,
    product_name: product?.name ?? productId,
    // Reported so the response describes what actually changed, rather than
    // asserting a grant whose effect the caller cannot see.
    programs_enabled: programs,
  });
}
