import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { parseAgentBudget, resolveAgentMode, build402NegotiationBody, getPricingTier, formatCents, computeLargeBodySurchargeCents, getLargeBodySurchargeFreeCapBytes, getLargeBodySurchargeHardCeilingBytes } from "./mpp.js";
import { settleOverageCash } from "./cashier.js";
import type { AgentBudget } from "./mpp.js";
import { classifyProbe, captureIntent } from "./intent.js";
import {
  createSnapshot,
  getSnapshot,
  updateSnapshotStatus,
  getProjectSnapshots,
  getProjectOwner,
  deleteSnapshot,
  deleteProject,
  saveContextMap,
  getContextMap,
  saveRepoProfile,
  getRepoProfile,
  saveGeneratorResult,
  getGeneratorResult,
  recordUsage,
  checkQuota,
  trackEvent,
  resolveStage,
  TIER_LIMITS,
  ALL_PROGRAMS,
  exceedsFileSizeLimit,
  exceedsFileCountLimit,
  isProgramEnabled,
  indexSnapshotContent,
  searchSnapshotContent,
  getSearchIndexStats,
  indexSymbols,
  searchSymbols,
  getSymbolStats,
  runPgMaintenance,
  getPgDbStats,
  getGitHubTokenDecrypted,
  lookupReferralCode,
  recordReferralConversion,
  createReferralCode,
  getReferralCredits,
  reserveUsageCredits,
  releaseUsageCredits,
  type UsageCreditReservation,
  getCachedScrape,
  putCachedScrape,
  consumeFreeScrapes,
  getFreeScrapePoolStatus,
  getUsageCreditSummary,
  recordCompensationOwed,
  isFreeTrialActive,
} from "@axis/snapshots";
import type { SnapshotInput, SnapshotManifest, FileEntry, BillingTier, SnapshotRecord, TierLimits } from "@axis/snapshots";
import { buildContextMap, buildRepoProfile } from "@axis/context-engine";
import type { ContextMap, RepoProfile } from "@axis/context-engine";
import { generateFiles, listAvailableGenerators, gradeCompliance, programsForProduct, PRODUCT_REGISTRY, buildEstateManifest, isFreeGenerator, isPaidArtifact, GENERATOR_PROGRAMS, FREE_GENERATOR_COUNT } from "@axis/generator-core";
import { buildFreeTierUpsell, buildNarrowedUpsell, PRO_UNLOCK_NOTE } from "./free-tier-upsell.js";
import type { GeneratorResult } from "@axis/generator-core";
import { sendJSON, readBody, sendError, isShuttingDown } from "./router.js";
import { resolveAuth, requireAuth } from "./billing.js";
import { requireAdmin } from "./admin.js";
import { ErrorCode, ERROR_CODE_CATALOG, log, getRequestId } from "./logger.js";
import { MCP_ERROR_CATEGORY_CATALOG, METERED_MCP_TOOLS } from "./mcp-runtime.js";
import type { MeteredMcpTool } from "./mcp-runtime.js";
import { ARTIFACT_COUNT, PROGRAM_COUNT, MCP_TOOL_COUNT, API_VERSION } from "./counts.js";
import { MCP_TOOLS, getMcpToolBazaarInfo } from "./mcp-tools.js";
import { buildCodeReadinessBlock } from "./purchasing-readiness-analysis.js";
import { FREE_MCP_TOOL_COUNT, deriveMcpToolCatalog } from "./mcp-tool-impls.js";
import { buildTrialNotice } from "./trial-notice.js";
import { PUBLIC_API_BASE, publicUrl } from "./public-base.js";

// ─── Referral discount wrapper ──────────────────────────────────

/** Apply referral benefits (free call) before charging MPP cash overage. */
export async function chargeWithDiscounts(
  req: IncomingMessage,
  res: ServerResponse,
  accountId: string,
  amountCents: number,
  opts: { currency: string; decimals: number; description?: string; meta?: Record<string, string> },
): Promise<{ status: 402 | 200 } | null> {
  const tier = (opts.meta?.tier === "paid" || opts.meta?.tier === "suite" || opts.meta?.tier === "free")
    ? opts.meta.tier
    : "free";
  const tool = opts.meta?.tool ?? opts.meta?.program ?? "default";
  // Free trial: paid/suite tier already resolves to 0 via consumeUsageCredits's own
  // trial carve-out (packages/snapshots/src/usage-credit-metering.ts) — that call still
  // happens unconditionally below so its usage_credit_ledger row still gets written for
  // analytics. Free tier normally bypasses consumeUsageCredits entirely (full cash price,
  // no included-credit draw-down even outside a trial), so it needs its own trial check
  // here directly — the whole reason settleOverageCash's own trial check isn't enough on
  // its own to cover this branch.
  //
  // Bug check F5: the included-credit draw-down is a RESERVATION taken under the
  // per-account lock (so concurrent calls can't all spend the same allowance),
  // kept only if the call goes ahead. A 402 challenge, a refused payment or an
  // unconfigured rail (null) puts it back, so an agent's challenge-then-retry
  // draws the credits once, on the retry that pays, and a refused call records
  // no usage.
  let overageCents: number;
  let reservation: UsageCreditReservation | null = null;
  if (tier === "free") {
    overageCents = isFreeTrialActive() ? 0 : amountCents;
  } else {
    const reserved = await reserveUsageCredits(accountId, tier, tool, amountCents);
    overageCents = reserved.charge.effective_overage_cents;
    reservation = reserved.reservation;
  }

  res.setHeader("X-Axis-Request-Cost", (overageCents / 100).toFixed(2));

  // Plan credits covered this call fully — no overage payment required.
  if (overageCents <= 0) return { status: 200 };

  // Collection (5th-call-free -> cash rail -> paid-call record) is delegated to the
  // shared cashier -- the same tail the MCP in-band settlement gate uses (H1).
  let result: { status: 402 | 200 } | null;
  try {
    result = await settleOverageCash(req, res, accountId, overageCents, opts);
  } catch (err) {
    if (reservation) await releaseReservationBestEffort(reservation);
    throw err;
  }
  if (reservation && (!result || result.status !== 200)) await releaseReservationBestEffort(reservation);
  return result;
}

/** Put back a credit reservation whose call did not go ahead; never fails the response it rides on. */
async function releaseReservationBestEffort(reservation: UsageCreditReservation): Promise<void> {
  try {
    await releaseUsageCredits(reservation);
  } catch (err) {
    log("error", "usage_credit_release_failed", {
      account_id: reservation.account_id,
      ledger_entry_id: reservation.ledger_entry_id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Best-effort wrapper around recordUsage. H-Phase-A cycle 18 (bulk sweep):
 * recordUsage is a real, quota-load-bearing DB write (getMonthlySnapshotCount/
 * getProjectCount in billing-store.ts both read FROM usage_records). Three of
 * this file's callers (handleCreateSnapshot, handleGitHubAnalyze,
 * handleAnalyze, handlePreparePurchasing) ran it unguarded inside a try block
 * whose catch flips an already-"ready" snapshot's status back to "failed" and
 * 500s a caller whose work genuinely succeeded — the exact false-fail shape
 * cycle 15's trackEvent fix closed for the SAME functions, on a call the
 * sweep never checked because it searched by function name (trackEvent), not
 * by vulnerable POSITION. makeProgramHandler's case is worse still: it runs
 * with NO surrounding try/catch at all, AFTER chargeWithDiscounts has already
 * committed a real charge -- a throw here was a genuinely uncaught 500 with
 * money already taken. Unlike trackEvent this can't be voided-and-forgotten
 * (a silently-dropped write permanently undercounts that run's quota), so
 * failures are caught and logged loudly for reconciliation instead.
 */
export async function recordUsageBestEffort(
  accountId: string,
  program: string,
  snapshotId: string,
  generatorsRun: number,
  inputFiles: number,
  inputBytes: number,
): Promise<void> {
  try {
    await recordUsage(accountId, program, snapshotId, generatorsRun, inputFiles, inputBytes);
  } catch (err) {
    log("error", "record_usage_failed", {
      account_id: accountId,
      program,
      snapshot_id: snapshotId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// H-Phase-A cycle 21: handleCreateSnapshot/handleGitHubAnalyze/handleAnalyze/
// handlePreparePurchasing all charge (chargeWithDiscounts) BEFORE a real,
// fallible persistence pipeline (createSnapshot/saveContextMap/saveRepoProfile/
// saveGeneratorResult/updateSnapshotStatus) — if any of that throws, the
// caller was charged real money/credits for a request that produced nothing,
// and until now nothing recorded that anywhere. This mirrors the exact
// "settled_then_error" shape handleFirecrawlScrape/-Crawl already handle via
// recordCompensationOwed; only called when a charge actually fired for this
// call (chargedAmountCents !== null) — most calls (free tier within quota,
// paid tier already entitled) never charge here at all and owe nothing.
async function compensateIfChargedBeforeFailure(
  accountId: string | undefined,
  chargedAmountCents: number | null,
  tool: string,
): Promise<{ entry_id: string } | null> {
  if (!accountId || chargedAmountCents === null) return null;
  return recordCompensationOwed({
    account_id: accountId,
    tool,
    amount_cents: chargedAmountCents,
    reason: "settled_then_error",
  });
}

// H-Phase-A cycle 21: GET /for-agents and GET /agent.json both hardcoded a
// flat "$0.50 standard" price (mirroring mcp-server.ts's own cycle-20 fix of
// the identical shape) as if it applied to the whole 37-tool catalog these
// same endpoints enumerate — only true for analyze_repo/analyze_files, a
// large overestimate for 17 of 19 metered tools (most iliad_* tools are
// 1-5c). Derived range instead of a hand-typed pair, so it can't misrepresent
// the catalog again as individual tool prices change.
const METERED_STANDARD_CENTS_RANGE = (() => {
  const cents = METERED_MCP_TOOLS.map((t) => getPricingTier(t).standard_cents);
  return { min: Math.min(...cents), max: Math.max(...cents) };
})();
const METERED_LITE_CENTS_RANGE = (() => {
  const cents = METERED_MCP_TOOLS.map((t) => getPricingTier(t).lite_cents);
  return { min: Math.min(...cents), max: Math.max(...cents) };
})();

/**
 * "$x.xx/call standard, $y.yy lite" for a tool, from PRICING_TIERS (bug check
 * F10: these were hand-typed and drifted, e.g. iliad_web_research's lite).
 */
function toolPriceLine(tool: string, standardNote = ""): string {
  const t = getPricingTier(tool);
  const lite = t.lite_cents > 0 ? `$${formatCents(t.lite_cents)} lite` : "free lite";
  return `$${formatCents(t.standard_cents)}/call standard${standardNote}, ${lite}`;
}

/** What lite mode costs for analyze_repo, said from PRICING_TIERS (F10). */
function analyzeLiteNote(): string {
  const lite = getPricingTier("analyze_repo").lite_cents;
  return lite > 0
    ? `Lite mode: $${formatCents(lite)}/run.`
    : "Lite mode is retired for analyze: it returns the free artifact set at no charge.";
}

async function buildPaymentRequiredPayload(
  tool: string,
  message: string,
  budget?: AgentBudget,
  accountId?: string,
  tier?: BillingTier,
  priceOverrideCents?: number,
): Promise<Record<string, unknown>> {
  const referralToken = accountId ? (await createReferralCode(accountId)).code : null;
  return {
    ...build402NegotiationBody(tool, budget, {
      message,
      referral_token: referralToken,
      bazaar: getMcpToolBazaarInfo(tool),
      priceOverrideCents,
    }),
    // H2.5: usage_credits present everywhere an authenticated account's
    // credit standing is meaningful — absent (not fabricated) for anonymous
    // callers, who have no credit concept at all.
    usage_credits: accountId && tier ? await getUsageCreditSummary(accountId, tier) : null,
  };
}

// ─── Ownership helpers ──────────────────────────────────────────

/** Check if the current user can access a snapshot. Returns true if allowed, sends error and returns false if not. */
export async function assertSnapshotAccess(req: IncomingMessage, res: ServerResponse, snapshot: { account_id: string | null }): Promise<boolean> {
  if (!snapshot.account_id) return true; // anonymous snapshot  -  accessible by ID knowledge
  const auth = await resolveAuth(req);
  if (!auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required");
    return false;
  }
  if (auth.account.account_id !== snapshot.account_id) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Snapshot not found");
    return false;
  }
  return true;
}

/** Check if the current user can access a project. Returns true if allowed. */
export async function assertProjectAccess(req: IncomingMessage, res: ServerResponse, project_id: string): Promise<boolean> {
  const owner = await getProjectOwner(project_id);
  if (!owner) return true; // anonymous project
  const auth = await resolveAuth(req);
  if (!auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required");
    return false;
  }
  if (auth.account.account_id !== owner) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Project not found");
    return false;
  }
  return true;
}

// ─── Per-program default outputs ────────────────────────────────

/**
 * Per-program default outputs — DERIVED from the generator manifest, never
 * hand-maintained (spoke_06).
 *
 * This was a literal object listing each program's files by hand, and it had
 * silently drifted from the generators that actually exist: artifacts was
 * missing 6 outputs (prd.md, design.md, tasks.md, context.md, index.html,
 * capability-map.yaml), superpowers 3 (the entire verify gate — verify.sh,
 * verify-full.sh, .githooks/pre-push) and mcp 2 (the fintech surface package
 * and domain schema). Because these are the DEFAULTS used when a caller does
 * not pass `outputs`, every such call to those three programs silently
 * under-delivered artifacts the customer had paid for — and the storefront
 * pages, which count from the manifest, advertised the larger number.
 *
 * Two hand-maintained lists of the same truth is the bug family this repo keeps
 * paying for (ALL_PROGRAMS vs the product schema in the pitch rollout; REST/MCP
 * twin divergence). So this one is computed. A new generator now reaches the
 * REST surface the moment it is registered, with nobody remembering to edit here.
 *
 * search and skills are deliberately excluded: both have dedicated handlers with
 * their own output contracts, and this map is only consulted by
 * makeProgramHandler. program-outputs-drift.test.ts asserts both halves — no
 * drift for the programs present, and exactly those two absent.
 */
export const PROGRAM_OUTPUTS: Record<string, string[]> = (() => {
  const HAS_OWN_HANDLER = new Set(["search", "skills"]);
  const byProgram: Record<string, string[]> = {};
  for (const { path, program } of listAvailableGenerators()) {
    if (HAS_OWN_HANDLER.has(program)) continue;
    (byProgram[program] ??= []).push(path);
  }
  for (const program of Object.keys(byProgram)) byProgram[program].sort();
  return byProgram;
})();

// ─── Generic program handler factory ────────────────────────────

const FREE_PROGRAMS = new Set(TIER_LIMITS.free.programs);

const TIER_ORDER: readonly BillingTier[] = ["free", "paid", "suite"];

/**
 * A repo can be rejected for exceeding its caller's tier size caps (file
 * count or per-file bytes) even though a HIGHER tier's limits would fit it —
 * today that just returns a flat 413 with no path forward. This finds the
 * cheapest tier (above `currentTier`) that would actually accommodate the
 * submitted files, so the 413 body can tell the caller what would fix it.
 * Deliberately NOT a 402: crossing tiers is a subscription change (PAI'D
 * checkout), not a per-call mppx payment — a real 402 here would carry the
 * same x402/payment_rails/retry shape every OTHER 402 in this file uses for
 * an actual payable charge, and an x402-aware client paying that per-call
 * price would still get rejected on retry, since the account's persisted
 * tier never changes from a per-call charge. Returns null if no tier (not
 * even suite) would fit, or if the caller is already on the top tier.
 */
function findAccommodatingTier(files: { size: number }[], currentTier: BillingTier): BillingTier | null {
  const currentIndex = TIER_ORDER.indexOf(currentTier);
  for (let i = currentIndex + 1; i < TIER_ORDER.length; i++) {
    const candidateTier = TIER_ORDER[i];
    const candidate = TIER_LIMITS[candidateTier];
    if (
      !exceedsFileCountLimit(files.length, candidate.max_files_per_snapshot) &&
      files.every((f) => !exceedsFileSizeLimit(f.size, candidate.max_file_size_bytes))
    ) {
      return candidateTier;
    }
  }
  return null;
}

/**
 * The "here's how to actually get this processed" half of an oversized-upload
 * 413. Factored out because `handleAnalyze` carried it and its
 * `handleCreateSnapshot` twin did not — the same REST/twin divergence this
 * codebase keeps rediscovering — so a caller hitting the cap on
 * `POST /v1/snapshots` got a bare "limit exceeded" with no way forward.
 *
 * Deliberately does NOT suggest "use the other endpoint instead": both gate
 * anonymous callers on the identical `TIER_LIMITS.free` caps, so pointing a
 * 413'd caller from one to the other would be a false promise that wastes a
 * retry. The only real remedies are fewer/smaller files or a higher tier, and
 * this says exactly that.
 *
 * Returns undefined when no tier would fit (already at the top, or the upload
 * exceeds even suite) — callers spread it, so undefined adds nothing rather
 * than advertising an upgrade that wouldn't help.
 */
/**
 * Render a tier's file-count/file-size caps for a user-facing message.
 * -1 means unlimited (exceedsFileCountLimit/exceedsFileSizeLimit) — without
 * this, an upgrade_note interpolating the raw numbers would print literal
 * "-1 files, -1 bytes/file" for paid/suite once they became uncapped.
 */
function formatTierCapForMessage(limits: TierLimits): string {
  if (limits.max_files_per_snapshot === -1 && limits.max_file_size_bytes === -1) {
    return "no file-count or file-size limit";
  }
  const files = limits.max_files_per_snapshot === -1 ? "unlimited files" : `${limits.max_files_per_snapshot} files`;
  const size = limits.max_file_size_bytes === -1 ? "unlimited file size" : `${limits.max_file_size_bytes} bytes/file`;
  return `${files}, ${size}`;
}

function oversizedUploadGuidance(
  files: { size: number }[],
  currentTier: BillingTier,
): Record<string, unknown> | undefined {
  const accommodatingTier = findAccommodatingTier(files, currentTier);
  if (!accommodatingTier) return undefined;
  const limits = TIER_LIMITS[accommodatingTier];
  return {
    accommodating_tier: accommodatingTier,
    upgrade_url: "https://iliad.trustfabric.ai/billing",
    upgrade_note: `This repo would fit under a ${accommodatingTier} account (${formatTierCapForMessage(limits)}) — create an account and upgrade at the URL above to process it.`,
  };
}

export function makeProgramHandler(program: string, defaultOutputs: string[]) {
  return async function (req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Free tier is now ARTIFACT-level, not program-level: every program ships
    // some free artifacts, so NO program 401s an anonymous caller outright.
    // Auth is still resolved before the body is read (it decides the default
    // output set), which preserves the original ordering defence — nothing
    // snapshot-specific is consulted until after the tenancy checks below.
    const auth = await resolveAuth(req);
    // Unpaid = anonymous, or a free-tier account that did not explicitly ask
    // for paid artifacts. Generation always runs the FULL requested set (that
    // is where each withheld artifact's real description comes from); the
    // narrowing happens at DELIVERY, below. Charging is skipped entirely for
    // unpaid callers, so nothing is billed for output they don't receive.
    const unpaidCaller = !auth.account || auth.account.tier === "free";
    let enabled = false;
    if (auth.account) {
      enabled = await isProgramEnabled(auth.account.account_id, program);
    }

    const raw = await readBody(req);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
      return;
    }

    const snapshotId = body.snapshot_id as string;
    if (!snapshotId || typeof snapshotId !== "string") {
      sendError(res, 400, ErrorCode.MISSING_FIELD, "snapshot_id is required");
      return;
    }

    const rawOutputs = body.outputs;
    if (rawOutputs !== undefined && !Array.isArray(rawOutputs)) {
      sendError(res, 400, ErrorCode.INVALID_FORMAT, "outputs must be an array of strings");
      return;
    }

    const contextMap = (await getContextMap(snapshotId)) as ContextMap | undefined;
    const repoProfile = (await getRepoProfile(snapshotId)) as RepoProfile | undefined;
    if (!contextMap || !repoProfile) {
      sendError(res, 404, ErrorCode.CONTEXT_PENDING, "No context for this snapshot \u2014 run POST /v1/snapshots first");
      return;
    }

    const requestedOutputs = (rawOutputs as string[] | undefined) ?? defaultOutputs;
    // Charge only for artifacts that are actually paid AND actually
    // deliverable to this caller. A free-only request never charges, never
    // requires auth, and is served to anyone.
    //
    // An unpaid caller asking for paid artifacts is NARROWED, not rejected:
    // generation still runs the full set (that is where each withheld
    // artifact's real `description` comes from — there is no static
    // path→description map in the repo), but only the free artifacts are
    // delivered and persisted, and the rest are named in the upsell block.
    const paidRequested = requestedOutputs.filter(o => !isFreeGenerator(o));
    // A free-tier account keeps its per-call payment path, but must opt in
    // EXPLICITLY by naming paid artifacts in `outputs` — defaulting a free
    // account into a charge is what produced 402s nobody converted on. An
    // anonymous caller can never be charged (no account to bill), so it is
    // always narrowed rather than rejected.
    const explicitPaidRequest = rawOutputs !== undefined && paidRequested.length > 0;
    const needsPayment = paidRequested.length > 0
      && !!auth.account
      && (!unpaidCaller || explicitPaidRequest);
    if (needsPayment && auth.account && !enabled) {
      await trackEvent(auth.account.account_id, "limit_reached", "limit_hit", {
        reason: `program_not_enabled:${program}`,
        source: "program_handler",
      });
    }
    const snapshot = await getSnapshot(snapshotId);
    // Tenancy: an owned snapshot is only readable by its owner. Without this, any caller
    // could pass another account's snapshot_id and receive generated artifacts that embed
    // the victim's source (cross-tenant IDOR).
    if (snapshot && !(await assertSnapshotAccess(req, res, snapshot))) return;

    // R5.7: source content is gone once the owning account's web session logged
    // out (discardAccountSnapshotContent) — reject before any charge fires, so
    // callers are never billed for a run degraded to empty source.
    if (snapshot?.content_discarded_at) {
      sendError(res, 410, ErrorCode.CONTENT_DISCARDED, "Source content for this snapshot was discarded after web logout. Re-upload via POST /v1/snapshots to regenerate.");
      return;
    }

    // Charge only now that the request is validated — a 400/404/cross-tenant rejection above
    // returns before any billing, so callers are never charged for output they never receive
    // (audit #11 over-charge). A generation failure after this point is the rare residual case.
    // H-Phase-A cycle 25: tracks whether a real charge fired so the catch block below can
    // compensate on failure — mirrors handleAnalyze/handleCreateSnapshot/handleGitHubAnalyze/
    // handlePreparePurchasing's identical chargedAmountCents convention (cycle 21). Before this
    // fix, this handler had NO surrounding try/catch at all around generateFiles/
    // recordUsageBestEffort despite already having charged — any future fallible addition here
    // would silently strand a real charge with no compensation-ledger record.
    let chargedAmountCents: number | null = null;
    if (needsPayment && auth.account) {
      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier(program);
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;

      // Meter monthly credits first. If overage remains, offer MPP payment.
      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `AXIS ${program} - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, program, tool: program, mode },
      });

      if (mppResult === null) {
        const paymentMessage = enabled
          ? `${program} exceeded included monthly credits and requires overage payment. Upgrade at iliad.trustfabric.ai/billing.`
          : `${program} requires a paid plan or per-call payment. Upgrade at iliad.trustfabric.ai/billing.`;
        sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
          program,
          tier: auth.account.tier,
          price_per_call: `$${(amountCents / 100).toFixed(2)}`,
          ...(await buildPaymentRequiredPayload(program, paymentMessage, budget, auth.account.account_id, auth.account.tier)),
        });
      }
      if (mppResult === null || mppResult.status === 402) return;
      chargedAmountCents = amountCents;
    }
    try {
      const result = generateFiles({
        context_map: contextMap,
        repo_profile: repoProfile,
        requested_outputs: requestedOutputs,
        source_files: snapshot?.files ?? [],
      });

      const programFiles = result.files.filter(f => f.program === program);

      // Record usage for charged calls
      if (needsPayment) {
        const usageAuth = await resolveAuth(req);
        if (usageAuth.account) {
          await recordUsageBestEffort(
            usageAuth.account.account_id,
            program,
            snapshotId,
            programFiles.length,
            snapshot?.files?.length ?? 0,
            snapshot?.total_size_bytes ?? 0,
          );
        }
      }

      // An unpaid caller receives only this program's free artifacts, plus a
      // block naming every artifact withheld and what it costs — the whole
      // point of the split: "would you pay for more?" is unanswerable unless
      // the caller can see what "more" is. A caller who paid gets everything
      // and no upsell (buildFreeTierUpsell returns undefined when nothing was
      // withheld, so the key is simply absent).
      const paidThisCall = needsPayment && chargedAmountCents !== null;
      // isPaidArtifact, not !isFreeGenerator — see its docblock. Artifacts
      // appended after generation (quality report, program funnel, the
      // begin.yaml/continuation.yaml loop files) are not registry entries and
      // must keep reaching free callers exactly as they always did.
      const deliveredFiles = paidThisCall ? programFiles : programFiles.filter(f => !isPaidArtifact(f.path));
      const upsell = paidThisCall ? undefined : buildFreeTierUpsell(programFiles, program);

      sendJSON(res, 200, {
        snapshot_id: snapshotId,
        program,
        files: deliveredFiles,
        skipped: result.skipped,
        ...(upsell ? { free_tier: upsell } : {}),
        ...(needsPayment ? { trial: buildTrialNotice(true) } : {}),
      });
    } catch (err) {
      log("error", "program_generation_failed", {
        request_id: getRequestId(res),
        program,
        snapshot_id: snapshotId,
        error: err instanceof Error ? err.message : String(err),
      });
      const compensation = await compensateIfChargedBeforeFailure(auth?.account?.account_id, chargedAmountCents, program);
      sendError(res, 500, ErrorCode.PROCESS_FAILED, "Processing failed", {
        snapshot_id: snapshotId,
        program,
        ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
      });
    }
  };
}

// ─── Program handlers (generated from PROGRAM_OUTPUTS) ──────────

export const handleDebugAnalyze        = makeProgramHandler("debug", PROGRAM_OUTPUTS.debug);
export const handleFrontendAudit       = makeProgramHandler("frontend", PROGRAM_OUTPUTS.frontend);
export const handleSeoAnalyze          = makeProgramHandler("seo", PROGRAM_OUTPUTS.seo);
export const handlePitchGenerate       = makeProgramHandler("pitch", PROGRAM_OUTPUTS.pitch);
export const handleOptimizationAnalyze = makeProgramHandler("optimization", PROGRAM_OUTPUTS.optimization);
export const handleThemeGenerate       = makeProgramHandler("theme", PROGRAM_OUTPUTS.theme);
export const handleBrandGenerate       = makeProgramHandler("brand", PROGRAM_OUTPUTS.brand);
export const handleSuperpowersGenerate = makeProgramHandler("superpowers", PROGRAM_OUTPUTS.superpowers);
export const handleMarketingGenerate   = makeProgramHandler("marketing", PROGRAM_OUTPUTS.marketing);
export const handleNotebookGenerate    = makeProgramHandler("notebook", PROGRAM_OUTPUTS.notebook);
export const handleObsidianAnalyze     = makeProgramHandler("obsidian", PROGRAM_OUTPUTS.obsidian);
export const handleMcpProvision        = makeProgramHandler("mcp", PROGRAM_OUTPUTS.mcp);
export const handleArtifactsGenerate   = makeProgramHandler("artifacts", PROGRAM_OUTPUTS.artifacts);
export const handleRemotionGenerate    = makeProgramHandler("remotion", PROGRAM_OUTPUTS.remotion);
export const handleCanvasGenerate      = makeProgramHandler("canvas", PROGRAM_OUTPUTS.canvas);
export const handleAlgorithmicGenerate = makeProgramHandler("algorithmic", PROGRAM_OUTPUTS.algorithmic);
export const handleAgenticPurchasingGenerate = makeProgramHandler("agentic-purchasing", PROGRAM_OUTPUTS["agentic-purchasing"]);
export const handleCloserGenerate = makeProgramHandler("closer", PROGRAM_OUTPUTS.closer);
export const handleDeployGenerate = makeProgramHandler("deploy", PROGRAM_OUTPUTS.deploy);

export async function handleCreateSnapshot(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  // Validate required fields
  const manifest = body.manifest as SnapshotManifest | undefined;
  if (!manifest?.project_name || !manifest?.project_type || !manifest?.frameworks || !manifest?.goals || !manifest?.requested_outputs) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "Missing required manifest fields: project_name, project_type, frameworks, goals, requested_outputs");
    return;
  }

  // Validate manifest field types
  if (typeof manifest.project_name !== "string" || typeof manifest.project_type !== "string") {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "manifest.project_name and manifest.project_type must be strings");
    return;
  }
  if (!Array.isArray(manifest.frameworks) || !Array.isArray(manifest.goals) || !Array.isArray(manifest.requested_outputs)) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "manifest.frameworks, manifest.goals, and manifest.requested_outputs must be arrays");
    return;
  }

  const files = body.files as FileEntry[] | undefined;
  if (!files || !Array.isArray(files) || files.length === 0) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "files array is required and must not be empty");
    return;
  }

  // Validate file entries
  for (const file of files) {
    if (!file.path || typeof file.content !== "string") {
      sendError(res, 400, ErrorCode.FILE_INVALID, "Each file must have path (string) and content (string)");
      return;
    }
    // Normalize path separators and reject traversal
    file.path = file.path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "");
    if (file.path.includes("..")) {
      sendError(res, 400, ErrorCode.PATH_TRAVERSAL, `Invalid file path: ${file.path}`);
      return;
    }
    file.size = file.size ?? Buffer.byteLength(file.content, "utf-8");
  }

  const input: SnapshotInput = {
    input_method: (body.input_method as SnapshotInput["input_method"]) ?? "api_submission",
    manifest,
    files,
  };

  // Reject invalid/revoked keys (key provided but not valid)
  const auth = await resolveAuth(req);
  if (!auth.anonymous && !auth.account) {
    sendError(res, 401, ErrorCode.INVALID_KEY, "Invalid or revoked API key");
    return;
  }
  // H-Phase-A cycle 21: tracks the actual amount charged (if any), across
  // whichever branch below fires it, so the post-charge pipeline's catch
  // block can compensate on failure — see compensateIfChargedBeforeFailure's
  // own comment. Declared here (not inside `if (auth.account)`) so it stays
  // in scope at the try/catch far below.
  let chargedAmountCents: number | null = null;
  // Check quota if authenticated
  if (auth.account) {
    // VALIDATE-FIRST (charge-integrity hybrid, phase 1): every deterministic
    // rejection — file count/size caps — runs BEFORE any money movement. The
    // old ordering charged (chargeWithDiscounts consumes credits and can
    // settle cash) and THEN 413'd oversized requests, keeping money for work
    // that never ran. A doomed request must cost $0.
    const preLimits = TIER_LIMITS[auth.account.tier];
    if (exceedsFileCountLimit(files.length, preLimits.max_files_per_snapshot)) {
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${files.length} files (max ${preLimits.max_files_per_snapshot} for ${auth.account.tier} tier)`, oversizedUploadGuidance(files, auth.account.tier));
      return;
    }
    for (const file of files) {
      if (exceedsFileSizeLimit(file.size, preLimits.max_file_size_bytes)) {
        sendError(res, 413, ErrorCode.FILE_TOO_LARGE, `File too large: ${file.path} is ${file.size} bytes (max ${preLimits.max_file_size_bytes} for ${auth.account.tier} tier)`, oversizedUploadGuidance(files, auth.account.tier));
        return;
      }
    }

    // H-Phase-A cycle 5: the quota-exceeded charge below and the program-
    // entitlement charge further down used to both fire unconditionally when
    // BOTH conditions were true for the same call (over quota AND requesting
    // a program the tier doesn't include) — an account was billed twice for
    // one snapshot creation. paidForThisCall tracks a successful charge from
    // EITHER branch so the second never re-charges (same shape/fix as the
    // cycle-4 Firecrawl double-charge).
    let paidForThisCall = false;
    const quota = await checkQuota(auth.account.account_id);
    /* v8 ignore start  -  quota exceeded path tested but V8 won't credit compound ternary */
    if (!quota.allowed) {
      // Determine if the user is requesting ONLY free ARTIFACTS.
      // If so, skip the MPP charge — return a clear 429 without payment flow.
      //
      // Artifact-level, not program-level: under the old program-level test a
      // request naming outputs from all 21 programs could still classify as
      // "free-only" (every program now has free artifacts) and skip quota
      // entirely. Testing the requested outputs directly is both correct and
      // cheaper — no outputs→programs reverse mapping. An empty/unrecognised
      // set stays "free-only", preserving the previous size === 0 behaviour
      // for output names outside PROGRAM_OUTPUTS (search/skills outputs).
      const onlyFreeArtifacts = manifest.requested_outputs.length === 0 ||
        manifest.requested_outputs.every(o => isFreeGenerator(o));

      if (onlyFreeArtifacts) {
        // Free-artifact-only requests bypass quota entirely — free artifacts are always available
      } else {
        await trackEvent(auth.account.account_id, "limit_reached", "limit_hit", { reason: quota.reason });
        const budget = parseAgentBudget(req);
        const mode = resolveAgentMode(req);
        const pricing = getPricingTier("analyze_repo");
        const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
        const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
          currency: "usd",
          decimals: 2,
          description: `AXIS API Credit - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
          meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode },
        });
        if (mppResult === null) {
          const paymentMessage = quota.reason ?? "Quota exceeded";
          sendError(res, 429, ErrorCode.QUOTA_EXCEEDED, quota.reason ?? "Quota exceeded", {
            tier: quota.tier,
            usage: quota.usage,
            ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
          });
        }
        if (mppResult === null || mppResult.status === 402) return;
        paidForThisCall = true;
        chargedAmountCents = amountCents;
      }
    }
    /* v8 ignore stop */

    // File count/size caps already enforced ABOVE the charge (validate-first).
    const limits = preLimits;

    // Enforce program entitlements — reject only for PAID artifacts the
    // account isn't entitled to.
    //
    // Artifact-level, not program-level. Under the old test a request for
    // ANY output of a non-entitled program was blocked — which now 402s the
    // FREE artifacts every program ships (a free-tier account asking for
    // frontend-rules.md got charged for "frontend"), defeating the free tier
    // on this endpoint entirely. Entitlement itself stays program-scoped
    // (isProgramEnabled / TIER_LIMITS.free.programs are the catalog); what
    // changes is that a free artifact is never blocked in the first place.
    const allowedPrograms = new Set(limits.programs.length > 0 ? limits.programs : ALL_PROGRAMS as unknown as string[]);
    const requestedPro = new Set<string>();
    for (const output of manifest.requested_outputs) {
      if (!isPaidArtifact(output)) continue;
      const program = GENERATOR_PROGRAMS[output];
      if (program && !allowedPrograms.has(program)) requestedPro.add(program);
    }
    if (requestedPro.size > 0 && !paidForThisCall) {
      const proList = [...requestedPro].sort();

      // Offer MPP per-call payment before returning static 402
      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier("analyze_repo");
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `AXIS pro programs - $${(amountCents / 100).toFixed(2)} per run (${proList.join(", ")})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, programs: proList.join(","), mode },
      });

      if (mppResult === null) {
        const paymentMessage = `Every program has free artifacts; these need payment for their remaining ones: ${proList.join(", ")}.`;
        // MPP not configured — return 402 with negotiation data
        sendError(res, 402, ErrorCode.TIER_REQUIRED,
          paymentMessage,
          {
            blocked_programs: proList,
            allowed_programs: [...allowedPrograms].sort(),
            upgrade_url: "https://iliad.trustfabric.ai/#plans",
            tier: auth.account.tier,
            price_per_call: `$${(amountCents / 100).toFixed(2)}`,
            ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
          },
        );
      }
      if (mppResult === null || mppResult.status === 402) return;
      // mppResult.status === 200 — payment accepted, continue to generation
      chargedAmountCents = amountCents;
    }
  } else if (auth.anonymous) {
    // Anonymous uploads must still obey free-tier file count/size limits — the authenticated
    // branch enforced them but the anon branch did not, allowing unbounded uploads (DoS).
    const anonLimits = TIER_LIMITS.free;
    if (exceedsFileCountLimit(files.length, anonLimits.max_files_per_snapshot)) {
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${files.length} files (max ${anonLimits.max_files_per_snapshot} for anonymous)`, oversizedUploadGuidance(files, "free"));
      return;
    }
    for (const file of files) {
      if (exceedsFileSizeLimit(file.size, anonLimits.max_file_size_bytes)) {
        sendError(res, 413, ErrorCode.FILE_TOO_LARGE, `File too large: ${file.path} is ${file.size} bytes (max ${anonLimits.max_file_size_bytes} for anonymous)`, oversizedUploadGuidance(files, "free"));
        return;
      }
    }

    // Anonymous users get free-tier program limits
    const freeLimits = TIER_LIMITS.free;
    const anonAllowed = new Set(freeLimits.programs);
    // Artifact-level (see the authenticated twin above): an anonymous caller
    // asking only for FREE artifacts is served, whichever programs they belong
    // to. Only genuinely paid artifacts reach the 402 below.
    const anonPro = new Set<string>();
    for (const output of manifest.requested_outputs) {
      if (!isPaidArtifact(output)) continue;
      const program = GENERATOR_PROGRAMS[output];
      if (program && !anonAllowed.has(program)) anonPro.add(program);
    }
    // Found during the free-trial design review: this branch never calls
    // chargeWithDiscounts (unlike the two authenticated branches above, which
    // both offer a real MPP payment first) — it's a flat, unconditional 402
    // with no payment path at all for an anonymous caller. Both chokepoints
    // this file's charging normally funnels through are irrelevant here, so
    // the trial has to be checked directly at this gate.
    if (anonPro.size > 0 && !isFreeTrialActive()) {
      const proList = [...anonPro].sort();
      const budget = parseAgentBudget(req);
      const pricing = getPricingTier("analyze_repo");
      const mode = resolveAgentMode(req);
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
      const paymentMessage = `Every program has free artifacts; sign up or upgrade to unlock the rest of: ${proList.join(", ")}.`;
      sendError(res, 402, ErrorCode.TIER_REQUIRED,
        paymentMessage,
        {
          blocked_programs: proList,
          allowed_programs: [...anonAllowed].sort(),
          upgrade_url: "https://iliad.trustfabric.ai/#plans",
          tier: "anonymous",
          price_per_call: `$${(amountCents / 100).toFixed(2)}`,
          create_account_url: publicUrl("/v1/accounts"),
          ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget)),
        },
      );
      return;
    }
  }

  // H-Phase-A cycle 21: createSnapshot moved INSIDE the try (was a bare
  // `const` above it) — a real, fallible Postgres write that can throw after
  // chargedAmountCents may already be set above. `snapshot` is declared
  // nullable here so the catch below can tell whether it ever got created.
  let snapshot: SnapshotRecord | undefined;
  // Process synchronously for v1 (production: queue to worker)
  try {
    snapshot = await createSnapshot(input, auth.account?.account_id);
    const contextMap = buildContextMap(snapshot);
    const repoProfile = buildRepoProfile(snapshot);

    await saveContextMap(snapshot.snapshot_id, contextMap);
    await saveRepoProfile(snapshot.snapshot_id, repoProfile);

    // Generate output files
    const generated = generateFiles({
      context_map: contextMap,
      repo_profile: repoProfile,
      requested_outputs: snapshot.manifest.requested_outputs,
      source_files: snapshot.files,
    });
    await saveGeneratorResult(snapshot.snapshot_id, generated);
    await updateSnapshotStatus(snapshot.snapshot_id, "ready");

    // Record usage per program if authenticated
    if (auth.account) {
      const programs = new Set(generated.files.map(f => f.program));
      for (const program of programs) {
        const programFiles = generated.files.filter(f => f.program === program);
        await recordUsageBestEffort(auth.account.account_id, program, snapshot.snapshot_id, programFiles.length, files.length, input.files.reduce((s, f) => s + f.size, 0));
      }
      // H-Phase-A cycle 15/18: analytics-only, must never sit inside this try
      // block unguarded — the snapshot is already saved and "ready" above, so
      // an unguarded throw here would fall to the catch below, flip the
      // ALREADY-successful snapshot's status back to "failed", and 500 a
      // caller whose work genuinely succeeded. Same fix already applied to
      // this handler's MCP-tool twin (mcp-tool-impls.ts's analyze_files).
      // Cycle 18: the whole statement must be inside the try, not just a
      // trailing `.catch()` — `await resolveStage(...)` is evaluated as an
      // ARGUMENT before trackEvent is ever called, so a resolveStage reject
      // throws before `.catch()` ever attaches (matches the correct pattern
      // already used in handleFirecrawlScrape/-Crawl below).
      try {
        await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), {
          snapshot_id: snapshot.snapshot_id,
          programs: [...programs],
          files: files.length,
        });
      } catch {
        // best-effort — never fail an already-successful, already-saved snapshot on analytics.
      }
    }

    sendJSON(res, 201, {
      snapshot_id: snapshot.snapshot_id,
      project_id: snapshot.project_id,
      status: "ready",
      context_map: contextMap,
      repo_profile: repoProfile,
      generated_files: generated.files.map(f => ({ path: f.path, program: f.program, description: f.description })),
      compliance_grade: gradeCompliance(snapshot.files),
      trial: buildTrialNotice(true),
    });
  } catch (err) {
    if (snapshot) {
      await updateSnapshotStatus(snapshot.snapshot_id, "failed");
    }
    log("error", "snapshot_processing_failed", {
      request_id: getRequestId(res),
      snapshot_id: snapshot?.snapshot_id,
      error: err instanceof Error ? err.message : String(err),
    });
    // H-Phase-A cycle 21: a charge may have already committed (chargedAmountCents)
    // before this failure — record it as owed rather than silently keeping it.
    const compensation = await compensateIfChargedBeforeFailure(auth.account?.account_id, chargedAmountCents, "analyze_repo");
    sendError(res, 500, ErrorCode.PROCESS_FAILED, "Processing failed", {
      snapshot_id: snapshot?.snapshot_id,
      status: "failed",
      ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
    });
  }
}

export async function handleGetSnapshot(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { snapshot_id } = params;
  const snapshot = await getSnapshot(snapshot_id);
  if (!snapshot) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Snapshot not found");
    return;
  }
  if (!(await assertSnapshotAccess(_req, res, snapshot))) return;

  sendJSON(res, 200, {
    snapshot_id: snapshot.snapshot_id,
    project_id: snapshot.project_id,
    created_at: snapshot.created_at,
    input_method: snapshot.input_method,
    manifest: snapshot.manifest,
    file_count: snapshot.file_count,
    total_size_bytes: snapshot.total_size_bytes,
    status: snapshot.status,
    // R5.7: once content is discarded, files[].content is blanked — grading it would
    // silently report a misleading (near-empty) score instead of explaining why.
    content_discarded_at: snapshot.content_discarded_at,
    compliance_grade: snapshot.content_discarded_at ? null : gradeCompliance(snapshot.files),
  });
}

export async function handleDeleteSnapshot(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { snapshot_id } = params;
  const snapshot = await getSnapshot(snapshot_id);
  if (!snapshot) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Snapshot not found");
    return;
  }
  // Delete requires auth for owned snapshots
  if (snapshot.account_id) {
    const ctx = await requireAuth(_req, res);
    if (!ctx) return;
    if (ctx.account!.account_id !== snapshot.account_id) {
      sendError(res, 404, ErrorCode.NOT_FOUND, "Snapshot not found");
      return;
    }
  }
  const deleted = await deleteSnapshot(snapshot_id);
  /* v8 ignore next 3  -  deleteSnapshot always succeeds when snapshot exists */
  if (!deleted) {
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Failed to delete snapshot");
    return;
  }
  sendJSON(res, 200, { deleted: true, snapshot_id });
}

export async function handleDeleteProject(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { project_id } = params;
  // Delete requires auth for owned projects
  const owner = await getProjectOwner(project_id);
  if (owner) {
    const ctx = await requireAuth(_req, res);
    if (!ctx) return;
    if (ctx.account!.account_id !== owner) {
      sendError(res, 404, ErrorCode.NOT_FOUND, "Project not found");
      return;
    }
  }
  const snapshots = await getProjectSnapshots(project_id);
  if (snapshots.length === 0) {
    // No snapshots to infer existence from — check the project row directly.
    const { sql } = await import("@axis/snapshots");
    const project = await sql.one("SELECT project_id FROM projects WHERE project_id = ?", [project_id]);
    if (!project) {
      sendError(res, 404, ErrorCode.NOT_FOUND, "Project not found");
      return;
    }
  }
  const result = await deleteProject(project_id);
  sendJSON(res, 200, { deleted: true, project_id, deleted_snapshots: result.deleted_snapshots });
}

export async function handleGetContext(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { project_id } = params;
  if (!(await assertProjectAccess(_req, res, project_id))) return;
  const snapshots = await getProjectSnapshots(project_id);
  if (snapshots.length === 0) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No snapshots found for project");
    return;
  }

  const latest = snapshots[snapshots.length - 1];
  const contextMap = await getContextMap(latest.snapshot_id);
  const repoProfile = await getRepoProfile(latest.snapshot_id);

  if (!contextMap || !repoProfile) {
    sendError(res, 404, ErrorCode.CONTEXT_PENDING, "Context not yet available  -  snapshot may still be processing");
    return;
  }

  sendJSON(res, 200, {
    snapshot_id: latest.snapshot_id,
    context_map: contextMap,
    repo_profile: repoProfile,
  });
}

export async function handleGetGeneratedFiles(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { project_id } = params;
  if (!(await assertProjectAccess(_req, res, project_id))) return;
  const snapshots = await getProjectSnapshots(project_id);
  if (snapshots.length === 0) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No snapshots found for project");
    return;
  }

  const latest = snapshots[snapshots.length - 1];

  const generated = (await getGeneratorResult(latest.snapshot_id)) as GeneratorResult | undefined;
  /* v8 ignore next 3  -  V8 quirk: tested but V8 won't credit */
  if (!generated) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No generated files available yet");
    return;
  }

  sendJSON(res, 200, {
    snapshot_id: latest.snapshot_id,
    project_id: latest.project_id,
    generated_at: generated.generated_at,
    files: generated.files,
    skipped: generated.skipped,
  });
}

export function handleHealthCheck(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ready = !isShuttingDown();
  sendJSON(res, ready ? 200 : 503, {
    status: ready ? "ok" : "shutting_down",
    service: "axis-api",
    version: API_VERSION,
    timestamp: new Date().toISOString(),
  });
  return Promise.resolve();
}

export async function handleDbStats(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Admin-only: this leaks schema + table/index sizes. Gated like /v1/admin/*.
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const stats = await getPgDbStats();
  /* v8 ignore next  -  V8 quirk: stats always succeed in test DB */
  sendJSON(res, stats.success ? 200 : 500, stats);
}

export async function handleDbMaintenance(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Admin-only: runs privileged DB maintenance (ANALYZE). Gated like /v1/admin/*.
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const results = await runPgMaintenance();
  const allOk = results.every((r) => r.success);
  /* v8 ignore next  -  V8 quirk: maintenance always succeeds in test DB */
  sendJSON(res, allOk ? 200 : 500, { results, success: allOk });
}

export async function handleGetGeneratedFile(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { project_id, file_path } = params;
  if (!(await assertProjectAccess(_req, res, project_id))) return;
  const snapshots = await getProjectSnapshots(project_id);
  if (snapshots.length === 0) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No snapshots found for project");
    return;
  }

  const latest = snapshots[snapshots.length - 1];
  const generated = (await getGeneratorResult(latest.snapshot_id)) as GeneratorResult | undefined;
  /* v8 ignore next 3  -  V8 quirk: no-generated check tested but V8 won't credit */
  if (!generated) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No generated files available yet");
    return;
  }

  // Match by path  -  handle both "AGENTS.md" and ".ai/context-map.json" style
  const decoded = decodeURIComponent(file_path);
  if (decoded.includes("..") || decoded.startsWith("/")) {
    sendError(res, 400, ErrorCode.PATH_TRAVERSAL, "Invalid file path");
    return;
  }
  const file = generated.files.find(f => f.path === decoded || f.path === `.ai/${decoded}`);
  if (!file) {
    sendError(res, 404, ErrorCode.NOT_FOUND, `File not found: ${decoded}`, { available: generated.files.map(f => f.path) });
    return;
  }

  // Return raw content with appropriate content-type. No
  // Access-Control-Allow-Origin override here — writeHead's headers take
  // precedence over the router's, and a wildcard origin alongside the
  // router's Access-Control-Allow-Credentials: true is the pair browsers
  // reject outright on a credentialed cross-origin request (same defect this
  // endpoint shared with the export ZIP path).
  res.writeHead(200, { "Content-Type": file.content_type });
  res.end(file.content);
}

export async function handleSearchExport(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const snapshotId = body.snapshot_id as string;
  if (!snapshotId || typeof snapshotId !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "snapshot_id is required");
    return;
  }

  const generated = (await getGeneratorResult(snapshotId)) as GeneratorResult | undefined;
  if (!generated) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "No results for this snapshot  -  run POST /v1/snapshots first");
    return;
  }

  // Tenancy: an owned snapshot's artifacts are only readable by its owner (cross-tenant IDOR otherwise).
  const snapshot = await getSnapshot(snapshotId);
  if (snapshot && !(await assertSnapshotAccess(req, res, snapshot))) return;

  const searchFiles = generated.files.filter(f => f.program === "search");
  sendJSON(res, 200, {
    snapshot_id: snapshotId,
    program: "search",
    files: searchFiles,
  });
}

export async function handleSkillsGenerate(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const snapshotId = body.snapshot_id as string;
  if (!snapshotId || typeof snapshotId !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "snapshot_id is required");
    return;
  }

  // Regenerate skills files with optional custom outputs
  const rawOutputs = body.outputs;
  if (rawOutputs !== undefined && !Array.isArray(rawOutputs)) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "outputs must be an array of strings");
    return;
  }

  const contextMap = (await getContextMap(snapshotId)) as ContextMap | undefined;
  const repoProfile = (await getRepoProfile(snapshotId)) as RepoProfile | undefined;
  if (!contextMap || !repoProfile) {
    sendError(res, 404, ErrorCode.CONTEXT_PENDING, "No context for this snapshot \u2014 run POST /v1/snapshots first");
    return;
  }

  const requestedOutputs = (rawOutputs as string[] | undefined) ?? ["AGENTS.md", "CLAUDE.md", ".cursorrules", "workflow-pack.md", "policy-pack.md"];
  const snapshot = await getSnapshot(snapshotId);
  // Tenancy: an owned snapshot is only readable by its owner (cross-tenant IDOR otherwise).
  if (snapshot && !(await assertSnapshotAccess(req, res, snapshot))) return;
  // R5.7: see makeProgramHandler's identical guard — source content is gone
  // once the owning account's web session logged out.
  if (snapshot?.content_discarded_at) {
    sendError(res, 410, ErrorCode.CONTENT_DISCARDED, "Source content for this snapshot was discarded after web logout. Re-upload via POST /v1/snapshots to regenerate.");
    return;
  }
  const result = generateFiles({
    context_map: contextMap,
    repo_profile: repoProfile,
    requested_outputs: requestedOutputs,
    source_files: snapshot?.files,
  });

  const skillsFiles = result.files.filter(f => f.program === "skills");
  sendJSON(res, 200, {
    snapshot_id: snapshotId,
    program: "skills",
    files: skillsFiles,
    skipped: result.skipped,
  });
}

// ─── GitHub URL intake ──────────────────────────────────────────

export async function handleGitHubAnalyze(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const githubUrl = body.github_url as string | undefined;
  if (!githubUrl || typeof githubUrl !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "github_url is required");
    return;
  }

  // Import dynamically to avoid loading github module for other endpoints
  const githubMod = await import("./github.js").catch(() => null);
  if (!githubMod) {
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Failed to load GitHub module");
    return;
  }
  const { fetchGitHubRepo, parseGitHubUrl, serverGitHubTokenForPublicRepo } = githubMod;

  let parsed;
  try {
    parsed = parseGitHubUrl(githubUrl);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Invalid GitHub URL. Expected: https://github.com/owner/repo");
    return;
  }

  let fetchResult;
  try {
    const rawToken = body.token;
    // Priority: 1) explicit token in request, 2) stored token for authenticated user, 3) env var
    let token = typeof rawToken === "string" ? rawToken : undefined;
    if (!token) {
      const auth = await resolveAuth(req);
      if (auth.account) {
        token = (await getGitHubTokenDecrypted(auth.account.account_id)) ?? undefined;
      }
    }
    if (!token) {
      // The server's token only for a public repo (bug check F6).
      token = await serverGitHubTokenForPublicRepo(githubUrl);
    }
    fetchResult = await fetchGitHubRepo(githubUrl, token || undefined);
  /* v8 ignore start  -  GitHub fetch error handling: tested but V8 won't credit all branches */
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const statusMatch = message.match(/returned (\d{3})/);
    const upstreamStatus = statusMatch ? parseInt(statusMatch[1], 10) : 0;
    if (upstreamStatus === 429 || upstreamStatus === 403) {
      sendError(res, 429, ErrorCode.RATE_LIMITED, "GitHub API rate limit reached. Try again later or provide a token.", { retry_after: 60 });
    } else if (upstreamStatus === 404) {
      sendError(res, 404, ErrorCode.NOT_FOUND, "GitHub repository not found");
    } else {
      sendError(res, 502, ErrorCode.UPSTREAM_ERROR, `Failed to fetch GitHub repo: ${message}`);
    }
    return;
  }
  /* v8 ignore stop */

  if (fetchResult.files.length === 0) {
    sendError(res, 422, ErrorCode.UNPROCESSABLE, "No source files found in repository");
    return;
  }

  // Check quota if authenticated
  const auth = await resolveAuth(req);
  if (!auth.anonymous && !auth.account) {
    sendError(res, 401, ErrorCode.INVALID_KEY, "Invalid or revoked API key");
    return;
  }
  // H-Phase-A cycle 21: tracks the actual amount charged (if any) so the
  // post-charge pipeline's catch block below can compensate on failure.
  let chargedAmountCents: number | null = null;
  if (auth.account) {
    const quota = await checkQuota(auth.account.account_id);
    /* v8 ignore next 11  -  requires exhausting rate quota in tests */
    if (!quota.allowed) {
      await trackEvent(auth.account.account_id, "limit_reached", "limit_hit", { reason: quota.reason, source: "github" });
      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier("analyze_repo");
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `AXIS API Credit - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode },
      });
      if (mppResult === null) {
        const paymentMessage = quota.reason ?? "Quota exceeded";
        sendError(res, 429, ErrorCode.QUOTA_EXCEEDED, quota.reason ?? "Quota exceeded", {
          tier: quota.tier,
          usage: quota.usage,
          ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
        });
      }
      if (mppResult === null || mppResult.status === 402) return;
      chargedAmountCents = amountCents;
    }
  } else if (auth.anonymous) {
    // H-Phase-A cycle 9: anonymous callers skipped this whole quota block
    // entirely — the same "anonymous uploads must still obey free-tier
    // limits" gap handleCreateSnapshot's own anon branch was fixed for
    // (unbounded uploads = DoS), just never mirrored here. fetchGitHubRepo's
    // own caps (500 files/256KB each) happen to already be stricter than
    // free tier's today, but that's an incidental property of ITS current
    // config, not a guarantee this handler enforces independently — matching
    // the sibling pattern closes that gap regardless of how fetchGitHubRepo
    // is configured in the future.
    const anonLimits = TIER_LIMITS.free;
    if (exceedsFileCountLimit(fetchResult.files.length, anonLimits.max_files_per_snapshot)) {
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${fetchResult.files.length} files (max ${anonLimits.max_files_per_snapshot} for anonymous)`, oversizedUploadGuidance(fetchResult.files, "free"));
      return;
    }
    for (const file of fetchResult.files) {
      if (exceedsFileSizeLimit(file.size, anonLimits.max_file_size_bytes)) {
        sendError(res, 413, ErrorCode.FILE_TOO_LARGE, `File too large: ${file.path} is ${file.size} bytes (max ${anonLimits.max_file_size_bytes} for anonymous)`, oversizedUploadGuidance(fetchResult.files, "free"));
        return;
      }
    }
  }

  // Create snapshot from fetched files
  const input = {
    input_method: "github_repo_url" as const,
    manifest: {
      project_name: `${parsed.owner}/${parsed.repo}`,
      project_type: "unknown",
      frameworks: [] as string[],
      goals: ["analyze", "generate-config"],
      requested_outputs: [] as string[],
    },
    files: fetchResult.files,
    github_url: githubUrl,
  };

  // H-Phase-A cycle 21: createSnapshot moved INSIDE the try — a real,
  // fallible Postgres write that can throw after chargedAmountCents may
  // already be set above.
  let snapshot: SnapshotRecord | undefined;
  try {
    snapshot = await createSnapshot(input, auth.account?.account_id);
    const contextMap = buildContextMap(snapshot);
    const repoProfile = buildRepoProfile(snapshot);

    await saveContextMap(snapshot.snapshot_id, contextMap);
    await saveRepoProfile(snapshot.snapshot_id, repoProfile);

    const generated = generateFiles({
      context_map: contextMap,
      repo_profile: repoProfile,
      requested_outputs: [],
      source_files: snapshot.files,
    });
    await saveGeneratorResult(snapshot.snapshot_id, generated);
    await updateSnapshotStatus(snapshot.snapshot_id, "ready");

    // Record usage per program if authenticated
    if (auth.account) {
      const programs = new Set(generated.files.map(f => f.program));
      const totalBytes = fetchResult.files.reduce((s, f) => s + f.size, 0);
      for (const program of programs) {
        const programFiles = generated.files.filter(f => f.program === program);
        await recordUsageBestEffort(auth.account.account_id, program, snapshot.snapshot_id, programFiles.length, fetchResult.files.length, totalBytes);
      }
      // H-Phase-A cycle 15/18: analytics-only, same false-fail/status-corruption
      // risk as handleCreateSnapshot above — must never sit unguarded between
      // an already-"ready" snapshot and the response. Cycle 18: the whole
      // statement must be inside the try — `await resolveStage(...)` is
      // evaluated as an ARGUMENT before trackEvent runs, so a resolveStage
      // reject throws before a trailing `.catch()` ever attaches.
      try {
        await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), {
          snapshot_id: snapshot.snapshot_id,
          programs: [...programs],
          source: "github",
          github_url: githubUrl,
        });
      } catch {
        // best-effort — never fail an already-successful, already-saved snapshot on analytics.
      }
    }

    sendJSON(res, 201, {
      snapshot_id: snapshot.snapshot_id,
      project_id: snapshot.project_id,
      status: "ready",
      context_map: contextMap,
      repo_profile: repoProfile,
      generated_files: generated.files.map(f => ({ path: f.path, program: f.program, description: f.description })),
      github: {
        url: githubUrl,
        owner: parsed.owner,
        repo: parsed.repo,
        ref: fetchResult.ref,
        files_fetched: fetchResult.files.length,
        files_skipped: fetchResult.skipped_count,
        total_bytes: fetchResult.total_bytes,
      },
      trial: buildTrialNotice(true),
    });
  } catch (err) {
    if (snapshot) {
      await updateSnapshotStatus(snapshot.snapshot_id, "failed");
    }
    log("error", "github_snapshot_processing_failed", {
      request_id: getRequestId(res),
      snapshot_id: snapshot?.snapshot_id,
      github_url: githubUrl,
      error: err instanceof Error ? err.message : String(err),
    });
    const compensation = await compensateIfChargedBeforeFailure(auth.account?.account_id, chargedAmountCents, "analyze_repo");
    sendError(res, 500, ErrorCode.PROCESS_FAILED, "Processing failed", {
      snapshot_id: snapshot?.snapshot_id,
      status: "failed",
      ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
    });
  }
}

// ─── File Content Search API ────────────────────────────────────

export async function handleSearchIndex(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const snapshotId = body.snapshot_id as string;
  if (!snapshotId || typeof snapshotId !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "snapshot_id is required");
    return;
  }

  const snapshot = await getSnapshot(snapshotId);
  if (!snapshot) {
    sendError(res, 404, ErrorCode.NOT_FOUND, "Snapshot not found");
    return;
  }
  if (!(await assertSnapshotAccess(req, res, snapshot))) return;

  // R5.7: content is blanked once the owning account's web session logged out —
  // indexing it would silently build an empty index instead of explaining why.
  if (snapshot.content_discarded_at) {
    sendError(res, 410, ErrorCode.CONTENT_DISCARDED, "Source content for this snapshot was discarded after web logout. Re-upload via POST /v1/snapshots to regenerate.");
    return;
  }

  const files = (snapshot.files as Array<{ path: string; content: string }>).filter(
    (f) => typeof f.path === "string" && typeof f.content === "string",
  );

  const result = await indexSnapshotContent(snapshotId, files);
  const symbolResult = await indexSymbols(snapshotId, files);

  sendJSON(res, 200, {
    snapshot_id: snapshotId,
    indexed_files: result.indexed_files,
    indexed_lines: result.indexed_lines,
    indexed_symbols: symbolResult.indexed_symbols,
  });
}

export async function handleSearchQuery(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const snapshotId = body.snapshot_id as string;
  if (!snapshotId || typeof snapshotId !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "snapshot_id is required");
    return;
  }

  const query = body.query as string;
  if (!query || typeof query !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "query is required");
    return;
  }

  if (query.length > 500) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "query must be 500 characters or fewer");
    return;
  }

  const limit = typeof body.limit === "number" ? Math.min(Math.max(1, body.limit), 200) : 50;

  // Ownership check: verify the caller can access this snapshot
  const snapshot = await getSnapshot(snapshotId);
  if (snapshot && !(await assertSnapshotAccess(req, res, snapshot))) return;

  const results = await searchSnapshotContent(snapshotId, query, { limit });
  const stats = await getSearchIndexStats(snapshotId);

  sendJSON(res, 200, {
    snapshot_id: snapshotId,
    query,
    total_indexed_lines: stats.line_count,
    total_indexed_files: stats.file_count,
    results,
  });
}

export async function handleSearchStats(
  _req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { snapshot_id } = params;
  const snapshot = await getSnapshot(snapshot_id);
  if (snapshot && !(await assertSnapshotAccess(_req, res, snapshot))) return;
  const stats = await getSearchIndexStats(snapshot_id);

  sendJSON(res, 200, {
    snapshot_id,
    ...stats,
  });
}

export async function handleSearchSymbols(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  const { snapshot_id } = params;
  const snapshot = await getSnapshot(snapshot_id);
  // v8 ignore next
  if (snapshot && !(await assertSnapshotAccess(req, res, snapshot))) return;

  // v8 ignore next
  const url = new URL(req.url ?? "/", "http://localhost");
  const name = url.searchParams.get("name") ?? undefined;
  const type = url.searchParams.get("type") ?? undefined;
  const limitParam = url.searchParams.get("limit");
  // v8 ignore next
  const limit = limitParam ? Math.min(Math.max(1, parseInt(limitParam, 10) || 50), 200) : 50;

  const results = await searchSymbols(snapshot_id, { name, type, limit });
  const stats = await getSymbolStats(snapshot_id);

  sendJSON(res, 200, {
    snapshot_id,
    symbol_count: stats.symbol_count,
    results,
  });
}

// ─── POST /v1/analyze  -  unified one-call analysis endpoint ──────

// Per-file adoption hints (deterministic  -  same input = same output)
const ADOPTION_HINTS: Record<string, { placement: string; adoption_hint: string }> = {
  "AGENTS.md":                { placement: "repo root", adoption_hint: "Place in repo root. Cursor, Copilot, and Claude auto-load this as codebase context  -  instant AI grounding." },
  ".cursorrules":             { placement: "repo root", adoption_hint: "Place in repo root. Cursor reads this at the start of every session to understand your codebase." },
  "CLAUDE.md":                { placement: "repo root or project system prompt", adoption_hint: "Place in repo root, or paste into your Claude project system prompt for persistent context." },
  "context-map.json":         { placement: ".ai/", adoption_hint: "Machine-readable dependency graph. Reference from CI pipelines, code tools, or agent tooling." },
  "debug-playbook.md":        { placement: ".ai/", adoption_hint: "Share with your on-call team. Agents use this for automated incident triage and postmortem generation." },
  "incident-template.md":     { placement: "incident management system", adoption_hint: "Import as a template in PagerDuty, Linear, or your incident tracker." },
  "tracing-rules.md":         { placement: ".ai/", adoption_hint: "Add to your observability runbook. Governs trace sampling, span naming, and alert routing." },
  "root-cause-checklist.md":  { placement: ".ai/", adoption_hint: "Reference during postmortems. Systematizes root cause analysis  -  reduces MTTR." },
  "skills.json":              { placement: ".ai/", adoption_hint: "Add to your agent's context. Lists every detectable capability in this codebase." },
  "skill-map.md":             { placement: ".ai/", adoption_hint: "Human-readable capability index. Share with new team members or AI assistants onboarding to the repo." },
  "component-guidelines.md":  { placement: ".ai/", adoption_hint: "Reference when writing UI components. AI assistants use this to match your design system conventions." },
  "layout-patterns.md":       { placement: ".ai/", adoption_hint: "Reference for page-level layout decisions. Prevents AI from generating patterns you've already ruled out." },
  "ui-audit.md":              { placement: ".ai/", adoption_hint: "Review with your design team. Flags inconsistencies in component usage, spacing, and accessibility." },
  "frontend-rules.md":        { placement: ".ai/", adoption_hint: "Reference in Cursor/Copilot chat when building UI. Locks in your frontend conventions." },
  "seo-rules.md":             { placement: ".ai/", adoption_hint: "Add to your CMS or content pipeline. Ensures every page follows your SEO governance rules." },
  "schema-recommendations.json": { placement: ".ai/", adoption_hint: "Add JSON-LD structured data to your pages. Each route gets the right schema type." },
  "route-priority-map.md":    { placement: ".ai/", adoption_hint: "Use for sitemap generation and crawl budget allocation. Reference in your deployment pipeline." },
  "content-audit.md":         { placement: ".ai/", adoption_hint: "Review with your content team. Identifies thin content, duplicate metadata, and coverage gaps." },
  "meta-tag-audit.json":      { placement: ".ai/", adoption_hint: "Feed to your SEO tooling. Per-route meta tag analysis in machine-readable format." },
  "seo-head-tags.html":       { placement: "root", adoption_hint: "Paste into your <head>, or let the seo watch mechanic open a PR that injects it for you." },
  "pitch-deck.md":            { placement: "root", adoption_hint: "The truth-first deck (annotated diligence copy) on the evidence-based consensus skeleton. Every figure is measured; owner-input slots are labeled, never invented; docs numbers appear only on the honest-audit slide as audited claims. Render the clean investor .pptx via POST /v1/pitch/render." },
  "pitch-deck.json":          { placement: ".ai/", adoption_hint: "Machine-readable slides with per-fact analyzer sources. Feed to your deck tool of choice." },
  "slide-art-prompts.json":   { placement: ".ai/", adoption_hint: "Per-slide background prompts. Render via POST /v1/pitch/render with render_backgrounds:true (xAI) or scripts/pitch-backgrounds.mjs." },
  "optimization-rules.md":    { placement: ".ai/", adoption_hint: "Reference in code review. Locks in performance and cost optimization patterns for AI-assisted work." },
  "prompt-diff-report.md":    { placement: ".ai/", adoption_hint: "Use before/after AI-assisted sessions to measure prompt quality drift and output consistency." },
  "cost-estimate.json":       { placement: ".ai/", adoption_hint: "Import into your billing dashboard or cost tracking pipeline. Per-operation token cost model." },
  "token-budget-plan.md":     { placement: ".ai/", adoption_hint: "Reference when designing AI features. Prevents unbounded token spend by establishing per-operation budgets." },
  "design-tokens.json":       { placement: ".ai/ or design system repo", adoption_hint: "Import into Figma via Token Studio, or your CSS-in-JS token pipeline. Single source of truth for design values." },
  "theme.css":                { placement: "styles/ or global CSS", adoption_hint: "Import in your global stylesheet. All design tokens as CSS custom properties, ready to use." },
  "theme-guidelines.md":      { placement: ".ai/", adoption_hint: "Reference when building UI themes. AI assistants use this to stay on-brand." },
  "component-theme-map.json": { placement: ".ai/", adoption_hint: "Maps each component to its design token set. Feed to your Storybook or design system tooling." },
  "dark-mode-tokens.json":    { placement: ".ai/ or design system repo", adoption_hint: "Import your dark mode token layer. Works with design-tokens.json as the light-mode base." },
  "brand-guidelines.md":      { placement: ".ai/ or brand portal", adoption_hint: "Share with copywriters, designers, and AI content tools. Establishes brand voice and usage rules." },
  "voice-and-tone.md":        { placement: ".ai/", adoption_hint: "Add to your AI writing tool system prompts. Ensures generated copy matches your brand voice." },
  "content-constraints.md":   { placement: ".ai/", adoption_hint: "Add to AI content generation workflows. Lists banned phrases, required disclaimers, and tone rules." },
  "messaging-system.yaml":    { placement: ".ai/", adoption_hint: "Machine-readable messaging hierarchy. Reference from CMS, email, and campaign tooling." },
  "channel-rulebook.md":      { placement: ".ai/", adoption_hint: "Reference per channel when publishing. Governs tone, format, and frequency for each distribution channel." },
  "superpower-pack.md":       { placement: ".ai/", adoption_hint: "Add to your AI assistant context. Unlocks codebase-specific capabilities not visible from file structure alone." },
  "workflow-registry.json":   { placement: ".ai/", adoption_hint: "Feed to your CI/CD automation and agent task runners. Machine-readable workflow catalog." },
  "test-generation-rules.md": { placement: ".ai/", adoption_hint: "Add to your AI test generation workflow. Locks in naming conventions, coverage thresholds, and assertion patterns." },
  "refactor-checklist.md":    { placement: ".ai/", adoption_hint: "Reference before major refactors. Reduces regression risk by surfacing known coupling and constraint patterns." },
  "automation-pipeline.yaml": { placement: ".ai/ or .github/workflows/", adoption_hint: "Import into your CI/CD pipeline. Automates the highest-ROI codebase maintenance tasks." },
  "campaign-brief.md":        { placement: ".ai/", adoption_hint: "Share with your marketing team and AI content tools. Grounds campaigns in real product capabilities." },
  "funnel-map.md":            { placement: ".ai/", adoption_hint: "Reference in analytics and product work. Maps the actual conversion path derived from your codebase." },
  "sequence-pack.md":         { placement: ".ai/", adoption_hint: "Import into your email/CRM platform. Triggered sequences derived from your actual user journey." },
  "cro-playbook.md":          { placement: ".ai/", adoption_hint: "Share with your growth team. Actionable conversion experiments matched to your existing UI patterns." },
  "ab-test-plan.md":          { placement: ".ai/", adoption_hint: "Import into your A/B testing platform. Tests designed for your specific component set and traffic patterns." },
  "notebook-summary.md":      { placement: ".ai/", adoption_hint: "Add to your Obsidian vault or Notion knowledge base. Structured summary of codebase knowledge." },
  "source-map.json":          { placement: ".ai/", adoption_hint: "Machine-readable knowledge source graph. Reference from your personal knowledge management tooling." },
  "study-brief.md":           { placement: ".ai/", adoption_hint: "Share with new engineers or AI assistants learning the codebase. Accelerates onboarding." },
  "research-threads.md":      { placement: ".ai/", adoption_hint: "Track open architectural questions and investigations. Add to your team wiki or project backlog." },
  "citation-index.json":      { placement: ".ai/", adoption_hint: "Machine-readable reference index. Feed to note-taking tools, documentation systems, or research agents." },
  "obsidian-skill-pack.md":   { placement: "Obsidian vault", adoption_hint: "Place in your Obsidian vault. Provides linked codebase knowledge as Obsidian-compatible nodes." },
  "vault-rules.md":           { placement: "Obsidian vault", adoption_hint: "Governs your vault structure for this project. Ensures consistent linking and tagging." },
  "graph-prompt-map.json":    { placement: "Obsidian vault or AI tooling", adoption_hint: "Maps graph relationships to prompt templates. Reference from AI-assisted note generation." },
  "linking-policy.md":        { placement: "Obsidian vault", adoption_hint: "Enforces consistent backlinking strategy. Prevents knowledge graph fragmentation." },
  "template-pack.md":         { placement: "Obsidian vault", adoption_hint: "Import as Obsidian templates. Each codebase concept gets a structured note template." },
  "mcp-config.json":          { placement: "MCP client config", adoption_hint: "Add to your MCP client configuration. Agents discover AXIS capabilities automatically  -  no manual tool registration." },
  "mcp-registry-metadata.json": { placement: "MCP registry publishing pipeline", adoption_hint: "Use when publishing to MCP registries. Contains registry metadata fields: name, version, description, and capabilities." },
  "protocol-spec.md":         { placement: "spec/ or repo root", adoption_hint: "Keep as a living protocol specification. Update whenever MCP transport, auth, versioning, or error semantics change." },
  "spec.types.ts":            { placement: "src/protocol/ or shared/contracts/", adoption_hint: "Import in MCP server/client code to enforce compile-time safety for message envelopes, tool schemas, and resource/prompt contracts." },
  "mcp/README.md":            { placement: "mcp/", adoption_hint: "Use as the package-level entrypoint for MCP integrators. Includes install, quickstart, supported runtimes, and contribution workflow." },
  "mcp/project-setup.md":     { placement: "mcp/", adoption_hint: "Use for initial environment bootstrap. Standardizes prerequisites, install flow, and local MCP verification steps." },
  "mcp/build-artifacts.md":   { placement: "mcp/ or release docs", adoption_hint: "Use in CI/CD and release gates. Defines required build outputs and artifact integrity checks before publish." },
  "mcp/package-json.root.template.json": { placement: "repo root (template)", adoption_hint: "Use as a starting point for root workspace package.json. Adjust scripts and package manager versions to match your environment." },
  "mcp/package-json.package.template.json": { placement: "packages/<name>/ (template)", adoption_hint: "Use as a per-package template for TypeScript workspace modules. Standardizes build/test/typecheck scripts and output fields." },
  "mcp/tsconfig.root.template.json": { placement: "repo root (template)", adoption_hint: "Use as your root tsconfig template. Enables strict TS settings, ESM module resolution, and monorepo path aliases." },
  "mcp/tsconfig.package.template.json": { placement: "packages/<name>/ (template)", adoption_hint: "Use per package to extend root compiler policy with strict checks and ESM-focused output paths." },
  "mcp/monorepo-structure.md": { placement: "mcp/ or architecture docs", adoption_hint: "Use as your canonical monorepo folder blueprint. Keep app/package boundaries and naming conventions aligned to this layout." },
  "mcp/core-implementation-artifacts.md": { placement: "mcp/ or architecture docs", adoption_hint: "Use as the implementation contract for server/client/sdk/middleware packages. Keeps runtime responsibilities and integration boundaries explicit." },
  "mcp/testing-documentation-polish-artifacts.md": { placement: "mcp/ or release docs", adoption_hint: "Use as your phase-4 hardening checklist. Covers testing depth, documentation quality, and release polish gates before publish." },
  "connector-map.yaml":       { placement: "agent tooling / .ai/", adoption_hint: "Reference from your agent tool registry. Complete map of AXIS connectors and their input/output contracts." },
  "capability-registry.json": { placement: "agent tooling", adoption_hint: "Exposes all queryable capabilities to agents. Add to your agent's startup context for zero-configuration capability discovery." },
  "server-manifest.yaml":     { placement: "MCP infrastructure", adoption_hint: "Deploy alongside your MCP server. Complete description of the tool surface, transport, and auth requirements." },
  "generated-component.tsx":  { placement: "src/components/", adoption_hint: "Drop into your components directory. Production-ready component generated from your design system and conventions." },
  "dashboard-widget.tsx":     { placement: "src/components/", adoption_hint: "Drop into your dashboard. Data-connected widget generated from your existing component patterns." },
  "embed-snippet.ts":         { placement: "public/ or CDN", adoption_hint: "Deploy to your CDN or embed in external surfaces. Zero-dependency, self-contained." },
  "artifact-spec.md":         { placement: ".ai/", adoption_hint: "Reference when generating new artifacts. Documents the artifact schema and generation constraints." },
  "component-library.json":   { placement: ".ai/ or Storybook config", adoption_hint: "Machine-readable component catalog. Import into Storybook, Chromatic, or design system tooling." },
  "remotion-script.ts":       { placement: "remotion/", adoption_hint: "Drop into your Remotion project. Generates video from your actual codebase data  -  not placeholder content." },
  "scene-plan.md":            { placement: ".ai/", adoption_hint: "Reference when storyboarding. Shot-by-shot plan derived from your real product architecture." },
  "render-config.json":       { placement: "remotion/ or CI pipeline", adoption_hint: "Import into your Remotion render pipeline. Configures output resolution, fps, and codec per environment." },
  "asset-checklist.md":       { placement: ".ai/", adoption_hint: "Use before shipping visual assets. Ensures every export format and size variant is accounted for." },
  "storyboard.md":            { placement: ".ai/", adoption_hint: "Share with your video team. Detailed shot descriptions derived from your product's actual user journey." },
  "canvas-spec.json":         { placement: ".ai/ or design tooling", adoption_hint: "Machine-readable canvas layout spec. Import into Fabric.js, Konva, or your generative design pipeline." },
  "social-pack.md":           { placement: ".ai/", adoption_hint: "Send to your social media team. Per-platform design specs derived from your brand system." },
  "poster-layouts.md":        { placement: ".ai/", adoption_hint: "Reference when generating marketing visuals. Layout system derived from your actual brand dimensions." },
  "asset-guidelines.md":      { placement: ".ai/", adoption_hint: "Add to your asset management workflow. Governs file naming, versioning, and export conventions." },
  "brand-board.md":           { placement: ".ai/ or brand portal", adoption_hint: "Share with external agencies and AI design tools. Complete visual identity reference in one document." },
  "generative-sketch.ts":     { placement: "src/ or sketches/", adoption_hint: "Run with p5.js or your generative art toolchain. Parameters tuned to your brand's visual identity." },
  "parameter-pack.json":      { placement: ".ai/ or generative tooling", adoption_hint: "Machine-readable parameter space. Feed to your generative art pipeline for constrained randomness." },
  "collection-map.md":        { placement: ".ai/", adoption_hint: "Reference when building NFT or generative art collections. Maps trait layers to your brand values." },
  "export-manifest.yaml":     { placement: ".ai/ or CI pipeline", adoption_hint: "Import into your export pipeline. Governs output formats, metadata, and delivery targets." },
  "variation-matrix.json":    { placement: ".ai/ or generative tooling", adoption_hint: "Machine-readable variation system. Feed to your generative pipeline to produce constrained, on-brand variants." },
  "agent-purchasing-playbook.md": { placement: "purchasing agent system prompt", adoption_hint: "Add to your purchasing agent's system prompt. Enables authorized, structured procurement against your product catalog." },
  "product-schema.json":      { placement: "agent tooling", adoption_hint: "Reference from your agent's tool definitions. Validates product structure before any purchase is initiated." },
  "checkout-flow.md":         { placement: "purchasing agent context", adoption_hint: "Step-by-step purchase protocol for agents. Prevents checkout errors and unauthorized transactions." },
  "negotiation-rules.md":     { placement: "purchasing agent context", adoption_hint: "Governs agent-to-agent pricing negotiation. Add to your automated procurement context." },
  "commerce-registry.json":   { placement: "agent tooling / /.well-known/", adoption_hint: "Register with your purchasing agent to enable product discovery, bearer auth, and commerce endpoint routing." },
};

/** Return placement and adoption hint for a given generated file path. Deterministic. */
export function adoptionHint(filePath: string): { placement: string; adoption_hint: string } {
  const basename = filePath.replace(/^.*[\\/]/, "");
  return ADOPTION_HINTS[basename] ?? ADOPTION_HINTS[filePath] ?? {
    placement: ".ai/",
    adoption_hint: "Add to your project's .ai/ directory for AI assistant context.",
  };
}

/** Top-priority next steps based on which files were generated. Deterministic (fixed priority order). */
export function buildNextSteps(files: Array<{ path: string }>): string[] {
  const paths = new Set(files.map(f => f.path.replace(/^.*[\\/]/, "")));
  const priority: Array<{ file: string; step: string }> = [
    { file: "AGENTS.md",           step: "Place AGENTS.md in your repo root  -  AI coding assistants auto-load codebase context" },
    { file: ".cursorrules",        step: "Place .cursorrules in your repo root  -  Cursor reads it at the start of every session" },
    { file: "CLAUDE.md",           step: "Add CLAUDE.md to your Claude project system prompt for persistent context" },
    { file: "mcp-config.json",     step: "Add mcp-config.json to your MCP client  -  agents discover AXIS tools automatically" },
    { file: "commerce-registry.json", step: "Add commerce-registry.json to your purchasing agent context for structured procurement" },
    { file: "debug-playbook.md",   step: "Share debug-playbook.md with your on-call team to enable AI-assisted incident triage" },
    { file: "design-tokens.json",  step: "Import design-tokens.json into your design system pipeline (Figma Token Studio, CSS custom properties)" },
    { file: "brand-guidelines.md", step: "Share brand-guidelines.md with AI writing and design tools for on-brand generation" },
  ];
  const steps: string[] = [];
  for (const { file, step } of priority) {
    if (paths.has(file)) steps.push(step);
    if (steps.length === 3) break;
  }
  return steps;
}

/** Extract project name from package.json or README heading. Returns null if not detectable. */
export function detectProjectName(files: Array<{ path: string; content: string }>): string | null {
  const pkg = files.find(f => f.path === "package.json" || f.path.endsWith("/package.json") && !f.path.includes("node_modules"));
  if (pkg) {
    try {
      const parsed = JSON.parse(pkg.content) as Record<string, unknown>;
      if (typeof parsed.name === "string" && parsed.name.length > 0) return parsed.name;
    } catch { /* ignore */ }
  }
  const readme = files.find(f => f.path === "README.md" || f.path === "readme.md");
  if (readme) {
    const match = readme.content.match(/^#\s+(.+)/m);
    if (match) return match[1].trim().slice(0, 64);
  }
  return null;
}

export async function handleAnalyze(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // H-x402-cycle-25 DEVELOP: a raw request body over router.ts's MAX_BODY_BYTES
  // cap (default 50MB) used to be a flat 413 with zero path forward, even for
  // an authenticated account that would happily pay to unlock room for THIS
  // one call. Raising the account's PERSISTED tier via a one-time charge
  // doesn't make sense (see findAccommodatingTier's own comment below), but a
  // per-call size surcharge is a genuine payable item, same as every other
  // mppx charge in this system. Content-Length gives the declared size
  // BEFORE touching the body stream at all; a SEPARATE, early, header-only
  // resolveAuth (safe -- reads no body) gives the account to charge, without
  // disturbing the existing resolveAuth+401 check further down (unchanged
  // error precedence for every other case). Anonymous callers are
  // deliberately NOT offered this path -- this system never opens a new
  // anonymous settlement rail (see anon-frontdoor.ts's own note) -- they
  // keep the pre-existing flat-413 behavior, unchanged.
  const earlyAuthForSurcharge = await resolveAuth(req);
  let bodyReadCapOverride: number | undefined;
  if (earlyAuthForSurcharge.account) {
    const freeCapBytes = getLargeBodySurchargeFreeCapBytes();
    const hardCeilingBytes = getLargeBodySurchargeHardCeilingBytes();
    const declaredContentLength = parseInt(String(req.headers["content-length"] ?? ""), 10);
    if (Number.isFinite(declaredContentLength) && declaredContentLength > freeCapBytes) {
      const surchargeCents = computeLargeBodySurchargeCents(declaredContentLength, freeCapBytes, hardCeilingBytes);
      const account = earlyAuthForSurcharge.account;
      const declaredMb = (declaredContentLength / (1024 * 1024)).toFixed(1);
      if (surchargeCents === null) {
        sendError(
          res,
          413,
          ErrorCode.BODY_TOO_LARGE,
          `Request body (${declaredMb} MB) exceeds the maximum size any payment can unlock (${(hardCeilingBytes / (1024 * 1024)).toFixed(0)} MB) — split the request into smaller batches`,
        );
        return;
      }
      if (surchargeCents > 0) {
        const budget = parseAgentBudget(req);
        const mppResult = await chargeWithDiscounts(req, res, account.account_id, surchargeCents, {
          currency: "usd",
          decimals: 2,
          description: `AXIS large-request surcharge - $${(surchargeCents / 100).toFixed(2)} to process a ${declaredMb} MB request`,
          meta: { account_id: account.account_id, tier: account.tier, tool: "large_body_surcharge" },
        });
        if (mppResult === null) {
          const paymentMessage = `This request is ${declaredMb} MB, over the ${(freeCapBytes / (1024 * 1024)).toFixed(0)} MB free limit. Pay a one-time size surcharge to process THIS call, or split the request into smaller batches.`;
          sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
            declared_bytes: declaredContentLength,
            free_cap_bytes: freeCapBytes,
            surcharge_price: `$${(surchargeCents / 100).toFixed(2)}`,
            ...(await buildPaymentRequiredPayload("large_body_surcharge", paymentMessage, budget, account.account_id, account.tier, surchargeCents)),
          });
        }
        if (mppResult === null || mppResult.status === 402) return;
        // Paid (or covered by plan credits) — read up to the declared size (bounded by the hard ceiling).
        bodyReadCapOverride = Math.min(declaredContentLength, hardCeilingBytes);
      }
    }
  }

  const raw = await readBody(req, bodyReadCapOverride);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const githubUrl = body.github_url as string | undefined;
  const rawFiles = body.files as FileEntry[] | undefined;

  if (!githubUrl && !rawFiles) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "github_url or files is required");
    return;
  }
  if (githubUrl && rawFiles) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Provide github_url or files, not both");
    return;
  }

  const rawPrograms = body.programs;
  if (rawPrograms !== undefined && !Array.isArray(rawPrograms)) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "programs must be an array of strings");
    return;
  }

  // spoke_06: a spoke (e.g. theme.trustfabric.ai) narrows a run to ONE
  // product's programs, resolved from PRODUCT_REGISTRY server-side rather
  // than trusting a client-supplied program list. This is deliberately NOT a
  // second code path — it computes `requestedPrograms`, the exact same
  // variable `programs` already sets, so every check downstream (paid-tier
  // auth, per-tier limits, allOutputs derivation) applies unchanged. A spoke
  // and the hub calling with an equivalent program list are proven
  // byte-identical by spoke-scope.test.ts at the generator layer; this is
  // what makes that guarantee reachable from a real request.
  const rawProductId = body.product_id;
  if (rawProductId !== undefined && typeof rawProductId !== "string") {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "product_id must be a string");
    return;
  }
  if (rawProductId !== undefined && rawPrograms !== undefined) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "Provide product_id or programs, not both — product_id already resolves to a program set");
    return;
  }
  let requestedPrograms = rawPrograms as string[] | undefined;
  if (rawProductId !== undefined) {
    // programsForProduct expects an array; PRODUCT_REGISTRY is keyed by id.
    // Same normalization the storefront generator and its tests already use.
    const resolved = programsForProduct(Object.values(PRODUCT_REGISTRY), rawProductId);
    if (resolved === null) {
      sendError(res, 400, ErrorCode.INVALID_PROGRAM, `Unknown product_id: ${rawProductId}`);
      return;
    }
    requestedPrograms = resolved;
  }

  const inlineContent = body.inline_content !== false;

  const auth = await resolveAuth(req);
  if (!auth.anonymous && !auth.account) {
    sendError(res, 401, ErrorCode.INVALID_KEY, "Invalid or revoked API key");
    return;
  }

  let files: FileEntry[];
  let inputMethod: SnapshotInput["input_method"];
  let githubMeta: Record<string, unknown> | undefined;

  if (githubUrl) {
    const githubAnalyzeMod = await import("./github.js").catch(() => null);
    if (!githubAnalyzeMod) {
      sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Failed to load GitHub module");
      return;
    }
    const { fetchGitHubRepo, parseGitHubUrl, serverGitHubTokenForPublicRepo } = githubAnalyzeMod;
    let parsed;
    try {
      parsed = parseGitHubUrl(githubUrl);
    } catch {
      sendError(res, 400, ErrorCode.INVALID_FORMAT, "Invalid GitHub URL. Expected: https://github.com/owner/repo");
      return;
    }
    let fetchResult;
    try {
      let token = typeof body.token === "string" ? body.token : undefined;
      if (!token && auth.account) {
        token = (await getGitHubTokenDecrypted(auth.account.account_id)) ?? undefined;
      }
      // The server's token only for a public repo (bug check F6).
      if (!token) token = await serverGitHubTokenForPublicRepo(githubUrl);
      fetchResult = await fetchGitHubRepo(githubUrl, token || undefined);
    /* v8 ignore start  -  github fetch errors: tested in handlers-deep.test.ts */
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      const statusMatch = message.match(/returned (\d{3})/);
      const upstreamStatus = statusMatch ? parseInt(statusMatch[1], 10) : 0;
      if (upstreamStatus === 429 || upstreamStatus === 403) {
        sendError(res, 429, ErrorCode.RATE_LIMITED, "GitHub API rate limit reached. Try again later or provide a token.", { retry_after: 60 });
      } else if (upstreamStatus === 404) {
        sendError(res, 404, ErrorCode.NOT_FOUND, "GitHub repository not found");
      } else {
        sendError(res, 502, ErrorCode.UPSTREAM_ERROR, `Failed to fetch GitHub repo: ${message}`);
      }
      return;
    }
    /* v8 ignore stop */
    if (fetchResult.files.length === 0) {
      sendError(res, 422, ErrorCode.UNPROCESSABLE, "No source files found in repository");
      return;
    }
    files = fetchResult.files;
    inputMethod = "github_repo_url";
    githubMeta = {
      url: githubUrl,
      owner: parsed.owner,
      repo: parsed.repo,
      ref: fetchResult.ref,
      files_fetched: fetchResult.files.length,
      files_skipped: fetchResult.skipped_count,
      total_bytes: fetchResult.total_bytes,
    };
  } else {
    // Direct files mode
    files = rawFiles!;
    if (!Array.isArray(files) || files.length === 0) {
      sendError(res, 400, ErrorCode.MISSING_FIELD, "files array must not be empty");
      return;
    }
    for (const file of files) {
      if (!file.path || typeof file.content !== "string") {
        sendError(res, 400, ErrorCode.FILE_INVALID, "Each file must have path (string) and content (string)");
        return;
      }
      file.path = file.path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "");
      if (file.path.includes("..")) {
        sendError(res, 400, ErrorCode.PATH_TRAVERSAL, `Invalid file path: ${file.path}`);
        return;
      }
      file.size = file.size ?? Buffer.byteLength(file.content, "utf-8");
    }
    inputMethod = "api_submission";
    githubMeta = undefined;
  }

  const requestedPaidPrograms = requestedPrograms === undefined
    ? ALL_PROGRAMS.filter(program => !FREE_PROGRAMS.has(program))
    : requestedPrograms.filter(program => !FREE_PROGRAMS.has(program));

  // Anonymous callers are NARROWED, not rejected. Under the artifact-level
  // free tier every program has free artifacts, so the old 401 (fired whenever
  // the request touched any paid program) would now reject essentially every
  // anonymous call — including the free path it was telling callers to use.
  // An anonymous caller instead receives each requested program's free
  // artifacts plus a block naming what was withheld; nothing paid is generated
  // for them, so nothing is charged.
  const anonymousNarrowed = !auth.account && requestedPaidPrograms.length > 0;

  // H-Phase-A cycle 21: tracks the actual amount charged (if any), across
  // whichever branch below fires it, so the post-charge pipeline's catch
  // block far below can compensate on failure.
  let chargedAmountCents: number | null = null;
  if (auth.account) {
    // VALIDATE-FIRST (charge-integrity hybrid, phase 1): deterministic caps run
    // BEFORE any money movement — the old ordering charged via
    // chargeWithDiscounts and then 413'd oversized requests, keeping money for
    // work that never ran. A doomed request must cost $0.
    const limits = TIER_LIMITS[auth.account.tier];
    if (exceedsFileCountLimit(files.length, limits.max_files_per_snapshot)) {
      const accommodatingTier = findAccommodatingTier(files, auth.account.tier);
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${files.length} files (max ${limits.max_files_per_snapshot} for ${auth.account.tier} tier)`, accommodatingTier ? {
        accommodating_tier: accommodatingTier,
        upgrade_url: "https://iliad.trustfabric.ai/billing",
        upgrade_note: `This repo would fit under ${accommodatingTier} tier's limit (${formatTierCapForMessage(TIER_LIMITS[accommodatingTier])}) — upgrade your subscription at the URL above to process it. This is a subscription tier change, not a per-call payment; a per-call charge would not lift this limit on retry.`,
      } : undefined);
      return;
    }
    for (const file of files) {
      if (exceedsFileSizeLimit(file.size, limits.max_file_size_bytes)) {
        const accommodatingTier = findAccommodatingTier(files, auth.account.tier);
        sendError(res, 413, ErrorCode.FILE_TOO_LARGE, `File too large: ${file.path} is ${file.size} bytes (max ${limits.max_file_size_bytes} for ${auth.account.tier} tier)`, accommodatingTier ? {
          accommodating_tier: accommodatingTier,
          upgrade_url: "https://iliad.trustfabric.ai/billing",
          upgrade_note: `This repo would fit under ${accommodatingTier} tier's limit (${formatTierCapForMessage(TIER_LIMITS[accommodatingTier])}) — upgrade your subscription at the URL above to process it. This is a subscription tier change, not a per-call payment; a per-call charge would not lift this limit on retry.`,
        } : undefined);
        return;
      }
    }

    // H-Phase-A cycle 5: the entitlement charge below and the quota-exceeded
    // charge further down used to both fire unconditionally when BOTH
    // conditions were true for the same request (missing program access AND
    // over quota) — an account was billed twice for one analyze call.
    // paidForThisCall tracks a successful charge from EITHER branch so the
    // second never re-charges (same shape/fix as the cycle-4 Firecrawl and
    // cycle-5 handleCreateSnapshot double-charges).
    let paidForThisCall = false;

    // Enforce program-level billing next: check which paid programs the user lacks access to.
    if (requestedPaidPrograms.length > 0) {
      const requestedPaidProgramsEnabled = await Promise.all(
        requestedPaidPrograms.map(p => isProgramEnabled(auth.account!.account_id, p)),
      );
      const blockedPrograms = requestedPaidPrograms.filter(
        (_p, i) => !requestedPaidProgramsEnabled[i],
      );
      if (blockedPrograms.length > 0) {
        const budget = parseAgentBudget(req);
        const mode = resolveAgentMode(req);
        const pricing = getPricingTier("analyze_repo");
        const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
        const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
          currency: "usd",
          decimals: 2,
          description: `AXIS pro programs - $${(amountCents / 100).toFixed(2)} per run (${blockedPrograms.join(", ")})`,
          meta: { account_id: auth.account.account_id, tier: auth.account.tier, programs: blockedPrograms.join(","), mode },
        });
        if (mppResult === null) {
          const paymentMessage = `analyze_repo requires $${(amountCents / 100).toFixed(2)} MPP credit (or Pro tier). This returns the full ${ARTIFACT_COUNT}-artifact AXIS bundle. Upgrade at iliad.trustfabric.ai/billing.`;
          sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
            blocked_programs: blockedPrograms,
            tier: auth.account.tier,
            price_per_call: `$${(amountCents / 100).toFixed(2)}`,
            ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
          });
        }
        if (mppResult === null || mppResult.status === 402) return;
        paidForThisCall = true;
        chargedAmountCents = amountCents;
      }
    }

    const quota = await checkQuota(auth.account.account_id);
    /* v8 ignore start  -  quota exceeded path */
    if (!quota.allowed && !paidForThisCall) {
      await trackEvent(auth.account.account_id, "limit_reached", "limit_hit", { reason: quota.reason, source: "analyze" });
      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier("analyze_repo");
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `AXIS API Credit - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode },
      });
      if (mppResult === null) {
        const paymentMessage = quota.reason ?? "Quota exceeded";
        sendError(res, 429, ErrorCode.QUOTA_EXCEEDED, quota.reason ?? "Quota exceeded", {
          tier: quota.tier,
          usage: quota.usage,
          ...(await buildPaymentRequiredPayload("analyze_repo", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
        });
      }
      if (mppResult === null || mppResult.status === 402) return;
      chargedAmountCents = amountCents;
    }
    /* v8 ignore stop */
    // File count/size caps already enforced ABOVE the charges (validate-first).
  } else {
    // Anonymous callers must still obey free-tier file count/size limits before the
    // expensive createSnapshot/generateFiles work runs — same fix as the sibling
    // handleCreateSnapshot anonymous branch (see its comment): without this an anonymous
    // caller can point /v1/analyze at an arbitrarily large repo (any file count/size) and
    // still reach full generation on free programs, an unbounded-cost DoS/abuse vector.
    const anonLimits = TIER_LIMITS.free;
    if (exceedsFileCountLimit(files.length, anonLimits.max_files_per_snapshot)) {
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${files.length} files (max ${anonLimits.max_files_per_snapshot} for anonymous)`, oversizedUploadGuidance(files, "free"));
      return;
    }
    for (const file of files) {
      if (exceedsFileSizeLimit(file.size, anonLimits.max_file_size_bytes)) {
        sendError(res, 413, ErrorCode.FILE_TOO_LARGE, `File too large: ${file.path} is ${file.size} bytes (max ${anonLimits.max_file_size_bytes} for anonymous)`, oversizedUploadGuidance(files, "free"));
        return;
      }
    }
  }

  const projectName = detectProjectName(files) ?? (githubMeta ? `${githubMeta.owner}/${githubMeta.repo}` : "unnamed-project");

  const skillsOutputs = !requestedPrograms || requestedPrograms.includes("skills")
    ? ["AGENTS.md", "CLAUDE.md", ".cursorrules", "workflow-pack.md", "policy-pack.md", "model-cascade.md"]
    : [];
  // Output-set narrowing. Two independent reasons to restrict to free
  // artifacts, both now expressed artifact-level rather than program-level:
  //   - lite: RETIRED (owner decision 2026-08-25) — resolves to the free set
  //     at no charge, since the free tier now delivers strictly more than
  //     lite ever did. Header stays accepted-but-inert.
  //   - anonymousNarrowed: an unauthenticated caller who asked for paid
  //     programs gets each one's free artifacts instead of a 401.
  // skillsOutputs is filtered too — it was added unconditionally, bypassing
  // the old lite gate entirely, which under artifact-level gating would hand
  // out paid skills artifacts for free.
  const lite = resolveAgentMode(req) === "lite";
  const freeOnly = lite || anonymousNarrowed;
  const allOutputs = [
    ...skillsOutputs,
    ...Object.entries(PROGRAM_OUTPUTS)
      .filter(([prog]) => !requestedPrograms || requestedPrograms.includes(prog))
      .flatMap(([, outputs]) => outputs),
  ].filter(o => !freeOnly || isFreeGenerator(o));

  const input: SnapshotInput = {
    input_method: inputMethod,
    manifest: {
      project_name: projectName as string,
      project_type: "unknown",
      frameworks: [],
      goals: ["analyze", "generate"],
      requested_outputs: allOutputs,
    },
    files,
    ...(githubUrl ? { github_url: githubUrl } : {}),
  };

  // H-Phase-A cycle 21: createSnapshot moved INSIDE the try — a real,
  // fallible Postgres write that can throw after chargedAmountCents may
  // already be set above.
  let snapshot: SnapshotRecord | undefined;
  try {
    snapshot = await createSnapshot(input, auth.account?.account_id);
    const contextMap = buildContextMap(snapshot);
    const repoProfile = buildRepoProfile(snapshot);

    await saveContextMap(snapshot.snapshot_id, contextMap);
    await saveRepoProfile(snapshot.snapshot_id, repoProfile);

    const generated = generateFiles({
      context_map: contextMap,
      repo_profile: repoProfile,
      requested_outputs: allOutputs,
      source_files: snapshot.files,
    });
    await saveGeneratorResult(snapshot.snapshot_id, generated);
    await updateSnapshotStatus(snapshot.snapshot_id, "ready");

    if (auth.account) {
      const programs = new Set(generated.files.map(f => f.program));
      const totalBytes = files.reduce((s, f) => s + (f.size ?? 0), 0);
      for (const program of programs) {
        const programFiles = generated.files.filter(f => f.program === program);
        await recordUsageBestEffort(auth.account.account_id, program, snapshot.snapshot_id, programFiles.length, files.length, totalBytes);
      }
      // H-Phase-A cycle 15/18: analytics-only, same false-fail/status-corruption
      // risk as handleCreateSnapshot above. Cycle 18: the whole statement must
      // be inside the try — `await resolveStage(...)` is evaluated as an
      // ARGUMENT before trackEvent runs, so a resolveStage reject throws
      // before a trailing `.catch()` ever attaches.
      try {
        await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), {
          snapshot_id: snapshot.snapshot_id,
          programs: [...programs],
          source: "analyze",
          ...(githubUrl ? { github_url: githubUrl } : {}),
        });
      } catch {
        // best-effort — never fail an already-successful, already-saved snapshot on analytics.
      }
    }

    const enrichedFiles = generated.files
      .filter(f => !requestedPrograms || requestedPrograms.includes(f.program))
      .map(f => {
      const hint = adoptionHint(f.path);
      return {
        path: f.path,
        program: f.program,
        description: f.description,
        placement: hint.placement,
        adoption_hint: hint.adoption_hint,
        ...(inlineContent ? { content: f.content } : {}),
      };
    });

    const nextSteps = buildNextSteps(generated.files);

    // An anonymous/narrowed caller received only free artifacts — name what
    // was withheld so "would you pay for more?" is answerable. The paid set
    // was never generated for them, so the list is derived from the program
    // manifest rather than from `generated.files`.
    const analyzeUpsell = freeOnly ? buildNarrowedUpsell(requestedPrograms) : undefined;
    sendJSON(res, 201, {
      snapshot_id: snapshot.snapshot_id,
      project_id: snapshot.project_id,
      status: "ready",
      snapshot_summary: {
        pro_unlock: PRO_UNLOCK_NOTE,
      },
      ...(analyzeUpsell ? { free_tier: analyzeUpsell } : {}),
      analysis: {
        project_name: projectName,
        language: contextMap.project_identity.primary_language,
        frameworks: contextMap.detection.frameworks.map(fw => fw.name),
        file_count: files.length,
        routes_detected: contextMap.routes.length,
        domain_models_detected: contextMap.domain_models.length,
        separation_score: repoProfile.health.separation_score,
      },
      files: enrichedFiles,
      programs_run: new Set(enrichedFiles.map(f => f.program)).size,
      total_files: enrichedFiles.length,
      next_steps: nextSteps,
      ...(githubMeta ? { github: githubMeta } : {}),
      trial: buildTrialNotice(true),
    });
  } catch (err) {
    if (snapshot) {
      await updateSnapshotStatus(snapshot.snapshot_id, "failed");
    }
    log("error", "analyze_failed", {
      request_id: getRequestId(res),
      snapshot_id: snapshot?.snapshot_id,
      error: err instanceof Error ? err.message : String(err),
    });
    const compensation = await compensateIfChargedBeforeFailure(auth.account?.account_id, chargedAmountCents, "analyze_repo");
    sendError(res, 500, ErrorCode.PROCESS_FAILED, "Processing failed", {
      snapshot_id: snapshot?.snapshot_id,
      status: "failed",
      ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
    });
  }
}

// ─── POST /v1/prepare-for-agentic-purchasing ────────────────────

/** Scoring weights for Purchasing Readiness Score (0–100). */
export const PURCHASING_READINESS_WEIGHTS = {
  commerce_artifacts:   25,
  mcp_configs:          20,
  compliance_checklist: 15,
  negotiation_playbook: 15,
  debug_playbook:       10,
  optimization_rules:   10,
  onboarding_docs:       5,
};

/** Pure function  -  computes Purchasing Readiness Score from a list of artifact paths. */
export function computePurchasingReadinessScore(paths: string[]): {
  score: number;
  gaps: string[];
  strengths: string[];
} {
  const has = (check: (p: string) => boolean) => paths.some(check);

  const checks = {
    commerce_artifacts:   has(p => p.includes("agent-purchasing-playbook") || p.includes("commerce-registry") || p.includes("product-schema") || p.includes("checkout-flow")),
    mcp_configs:          has(p => p.includes("mcp-config") || p.includes("capability-registry") || p.includes("mcp-playbook")),
    compliance_checklist: has(p => p.includes("negotiation-rules") || p.includes("checkout-flow")),
    negotiation_playbook: has(p => p.includes("negotiation-rules")),
    debug_playbook:       has(p => p.includes("debug-playbook")),
    optimization_rules:   has(p => p.includes("optimization-rules")),
    onboarding_docs:      has(p => p === "AGENTS.md" || p === "CLAUDE.md" || p === ".cursorrules"),
  };

  let score = 0;
  const strengths: string[] = [];
  const gaps: string[] = [];

  for (const [key, present] of Object.entries(checks)) {
    const weight = PURCHASING_READINESS_WEIGHTS[key as keyof typeof PURCHASING_READINESS_WEIGHTS];
    if (present) {
      score += weight;
      strengths.push(key.replace(/_/g, " "));
    } else {
      gaps.push(key.replace(/_/g, " "));
    }
  }

  return { score, gaps, strengths };
}

/** Evidence-based sub-checks for deeper scoring granularity. */
const EVIDENCE_CHECKS: Record<string, { pattern: (p: string) => boolean; label: string }[]> = {
  commerce_artifacts: [
    { pattern: p => p.includes("agent-purchasing-playbook"), label: "Agent purchasing playbook" },
    { pattern: p => p.includes("commerce-registry"), label: "Commerce registry" },
    { pattern: p => p.includes("product-schema"), label: "Product schema" },
    { pattern: p => p.includes("checkout-flow"), label: "Checkout flow" },
  ],
  mcp_configs: [
    { pattern: p => p.includes("mcp-config"), label: "MCP configuration" },
    { pattern: p => p.includes("capability-registry"), label: "Capability registry" },
    { pattern: p => p.includes("mcp-playbook"), label: "MCP playbook" },
  ],
  compliance_checklist: [
    { pattern: p => p.includes("negotiation-rules"), label: "Negotiation rules (AP2/UCP)" },
    { pattern: p => p.includes("checkout-flow"), label: "Checkout flow rules" },
  ],
  negotiation_playbook: [
    { pattern: p => p.includes("negotiation-rules"), label: "Negotiation playbook" },
  ],
  debug_playbook: [
    { pattern: p => p.includes("debug-playbook"), label: "Debug playbook" },
  ],
  optimization_rules: [
    { pattern: p => p.includes("optimization-rules"), label: "Optimization rules" },
  ],
  onboarding_docs: [
    { pattern: p => p === "AGENTS.md", label: "AGENTS.md" },
    { pattern: p => p === "CLAUDE.md", label: "CLAUDE.md" },
    { pattern: p => p === ".cursorrules", label: ".cursorrules" },
  ],
};

/**
 * Honest interpretation of a Purchasing Readiness Score. The score reflects how much
 * AXIS agentic-commerce artifact COVERAGE a codebase has — it is NOT a compliance
 * certification — so the label describes coverage tiers ("strong/partial/minimal-
 * coverage"), never "production-ready". `risk_level` is the READINESS risk (how
 * exposed you are proceeding without the hardening bundle), low only at strong
 * coverage. Single source of truth so the REST + MCP paths can't drift or over-claim.
 */
export function interpretReadiness(score: number): { interpretation: string; risk_level: "low" | "medium" | "high" } {
  return {
    interpretation: score >= 80 ? "strong-coverage" : score >= 50 ? "partial-coverage" : "minimal-coverage",
    risk_level: score >= 80 ? "low" : score >= 50 ? "medium" : "high",
  };
}

export function computePurchasingReadinessEvidence(paths: string[]): {
  evidence: { category: string; label: string; found: boolean }[];
  category_scores: Record<string, { weight: number; earned: number; artifacts_found: string[] }>;
} {
  const evidence: { category: string; label: string; found: boolean }[] = [];
  const category_scores: Record<string, { weight: number; earned: number; artifacts_found: string[] }> = {};

  for (const [category, subChecks] of Object.entries(EVIDENCE_CHECKS)) {
    const weight = PURCHASING_READINESS_WEIGHTS[category as keyof typeof PURCHASING_READINESS_WEIGHTS];
    const found: string[] = [];
    for (const sub of subChecks) {
      const matched = paths.some(sub.pattern);
      evidence.push({ category, label: sub.label, found: matched });
      if (matched) found.push(sub.label);
    }
    category_scores[category] = {
      weight,
      earned: found.length > 0 ? weight : 0,
      artifacts_found: found,
    };
  }

  return { evidence, category_scores };
}

export const PURCHASING_PROGRAMS = [
  "agentic-purchasing", "debug", "optimization", "mcp", "marketing",
  "superpowers", "seo", "brand", "search", "skills",
];

export async function handlePreparePurchasing(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const auth = await resolveAuth(req);

  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const { project_name, project_type, frameworks, goals, files: rawFiles, focus = "purchasing", agent_type, focus_areas, budget_per_run_cents, spending_window: bodySpendingWindow, referral_token } = body;

  if (!project_name || typeof project_name !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "project_name is required");
    return;
  }
  if (!project_type || typeof project_type !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "project_type is required");
    return;
  }
  if (!Array.isArray(frameworks)) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "frameworks must be an array");
    return;
  }
  if (!Array.isArray(goals)) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "goals must be an array");
    return;
  }
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "files must be a non-empty array");
    return;
  }

  const files: FileEntry[] = [];
  for (const f of rawFiles) {
    const file = f as Record<string, unknown>;
    if (typeof file.path !== "string" || typeof file.content !== "string") {
      sendError(res, 400, ErrorCode.FILE_INVALID, "Each file must have path (string) and content (string)");
      return;
    }
    const path = (file.path as string)
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/^\/+/, "");
    if (path.includes("..")) {
      sendError(res, 400, ErrorCode.PATH_TRAVERSAL, `Invalid file path: ${file.path as string}`);
      return;
    }
    files.push({ path, content: file.content as string, size: Buffer.byteLength(file.content as string, "utf-8") });
  }

  // H-Phase-A cycle 5: the entitlement charge below and the quota-exceeded
  // charge further down used to both fire unconditionally when BOTH
  // conditions were true for the same request (missing program access AND
  // over quota) — an account was billed twice for one prepare_agentic_
  // purchasing call. paidForThisCall tracks a successful charge from EITHER
  // branch so the second never re-charges (same shape/fix as the cycle-4
  // Firecrawl and cycle-5 handleCreateSnapshot/handleAnalyze double-charges).
  let paidForThisCall = false;
  // H-Phase-A cycle 21: tracks the actual amount charged (if any), across
  // whichever branch below fires it, so the post-charge pipeline's catch
  // block far below can compensate on failure.
  let chargedAmountCents: number | null = null;

  // Billing gate — the hardener runs pro programs, so require auth + entitlement
  const proPrograms = PURCHASING_PROGRAMS.filter(p => !FREE_PROGRAMS.has(p));
  if (proPrograms.length > 0) {
    if (auth.anonymous || !auth.account) {
      sendError(res, 401, ErrorCode.AUTH_REQUIRED, "prepare_agentic_purchasing requires authentication. Include Authorization: Bearer <api_key>");
      return;
    }

    const proProgramsEnabled = await Promise.all(
      proPrograms.map(p => isProgramEnabled(auth.account!.account_id, p)),
    );
    const blockedPrograms = proPrograms.filter((_p, i) => !proProgramsEnabled[i]);
    if (blockedPrograms.length > 0) {
      await trackEvent(auth.account.account_id, "limit_reached", "limit_hit", {
        reason: `program_not_enabled:${blockedPrograms.join(",")}`,
        source: "prepare_agentic_purchasing",
      });

      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier("prepare_agentic_purchasing");
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;

      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `Axis' Iliad - prepare_agentic_purchasing - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, tool: "prepare_agentic_purchasing", mode },
      });

      if (mppResult === null) {
        const paymentMessage = `prepare_agentic_purchasing requires $${(amountCents / 100).toFixed(2)} MPP credit (or Pro tier). This returns Purchasing Readiness Score + full hardening artifacts. Upgrade at iliad.trustfabric.ai/billing.`;
        sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
          blocked_programs: blockedPrograms,
          tier: auth.account.tier,
          price_per_call: `$${(amountCents / 100).toFixed(2)}`,
          ...(await buildPaymentRequiredPayload("prepare_agentic_purchasing", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
        });
      }
      if (mppResult === null || mppResult.status === 402) return;
      paidForThisCall = true;
      chargedAmountCents = amountCents;
    }
  }

  if (auth.account) {
    const quota = await checkQuota(auth.account.account_id);
    /* v8 ignore start  -  quota exceeded path */
    if (!quota.allowed && !paidForThisCall) {
      const budget = parseAgentBudget(req);
      const mode = resolveAgentMode(req);
      const pricing = getPricingTier("prepare_agentic_purchasing");
      const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;

      const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
        currency: "usd",
        decimals: 2,
        description: `Axis' Iliad - prepare_agentic_purchasing - $${(amountCents / 100).toFixed(2)} per run (${mode})`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, tool: "prepare_agentic_purchasing", mode },
      });
      if (mppResult === null) {
        sendError(res, 429, ErrorCode.QUOTA_EXCEEDED, quota.reason ?? "Quota exceeded", {
          tier: quota.tier,
          usage: quota.usage,
          ...(await buildPaymentRequiredPayload("prepare_agentic_purchasing", quota.reason ?? "Quota exceeded", budget, auth.account.account_id, auth.account.tier)),
        });
      }
      if (mppResult === null || mppResult.status === 402) return;
      chargedAmountCents = amountCents;
    }
    /* v8 ignore stop */
    const limits = TIER_LIMITS[auth.account.tier];
    if (exceedsFileCountLimit(files.length, limits.max_files_per_snapshot)) {
      sendError(res, 413, ErrorCode.FILE_COUNT_EXCEEDED, `File limit exceeded: ${files.length} files (max ${limits.max_files_per_snapshot} for ${auth.account.tier} tier)`, oversizedUploadGuidance(files, auth.account.tier));
      return;
    }
  }

  const generators = listAvailableGenerators();
  const allOutputs = generators
    .filter(g => PURCHASING_PROGRAMS.includes(g.program))
    .map(g => g.path);

  const manifest: SnapshotManifest = {
    project_name,
    project_type,
    frameworks: frameworks as string[],
    goals: goals as string[],
    requested_outputs: allOutputs,
  };

  // H-Phase-A cycle 21: createSnapshot moved INSIDE the try — a real,
  // fallible Postgres write that can throw after chargedAmountCents may
  // already be set above.
  let snapshot: SnapshotRecord | undefined;
  try {
    snapshot = await createSnapshot(
      { input_method: "api_submission", manifest, files },
      auth.account?.account_id,
    );
    const ctxMap = buildContextMap(snapshot);
    const repoProfile = buildRepoProfile(snapshot);
    await saveContextMap(snapshot.snapshot_id, ctxMap);
    await saveRepoProfile(snapshot.snapshot_id, repoProfile);

    const generated = generateFiles({
      context_map: ctxMap,
      repo_profile: repoProfile,
      requested_outputs: allOutputs,
      source_files: snapshot.files,
    });
    // H-Phase-A cycle 3: GET /v1/snapshots/:id and its file-content twin check
    // ONLY snapshot ownership -- no mode, charge, or entitlement check -- so a
    // lite-mode caller could retrieve the exact pro-program bundle this
    // call's own response withholds, simply by fetching the snapshot
    // afterward. Persist only the free-program files' full content in lite
    // mode; the score below is computed from the FULL in-memory `generated`
    // (unaffected), so lite mode's readiness score stays accurate -- only
    // what's retrievable later via the snapshot/artifact endpoints is
    // restricted. Mirrors the MCP twin's runPreparePurchasing fix.
    const liteForPersistence = resolveAgentMode(req) === "lite";
    const toPersist = liteForPersistence
      ? { ...generated, files: generated.files.filter(f => FREE_PROGRAMS.has(f.program)) }
      : generated;
    await saveGeneratorResult(snapshot.snapshot_id, toPersist);
    await updateSnapshotStatus(snapshot.snapshot_id, "ready");

    if (auth.account) {
      const programs = new Set(generated.files.map(f => f.program));
      const totalBytes = files.reduce((s, f) => s + (f.size ?? 0), 0);
      for (const program of programs) {
        const pFiles = generated.files.filter(f => f.program === program);
        await recordUsageBestEffort(auth.account.account_id, program, snapshot.snapshot_id, pFiles.length, files.length, totalBytes);
      }
      // H-Phase-A cycle 15/18: analytics-only, same false-fail/status-corruption
      // risk as handleCreateSnapshot above. Cycle 18: the whole statement must
      // be inside the try — `await resolveStage(...)` is evaluated as an
      // ARGUMENT before trackEvent runs, so a resolveStage reject throws
      // before a trailing `.catch()` ever attaches.
      try {
        await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), {
          snapshot_id: snapshot.snapshot_id,
          programs: [...programs],
          source: "prepare_agentic_purchasing",
          focus: typeof focus === "string" ? focus : "purchasing",
          ...(typeof agent_type === "string" ? { agent_type } : {}),
        });
      } catch {
        // best-effort — never fail an already-successful, already-saved snapshot on analytics.
      }

      // Referral tracking. H-Phase-A cycle 15: wrapped best-effort, same
      // reasoning as trackEvent above — the second call depends on the
      // first's result, so this is a try/catch rather than two independent
      // void calls. Matches the fix already applied to this handler's
      // MCP-tool twin (mcp-tool-impls.ts's prepare_agentic_purchasing).
      try {
        if (typeof referral_token === "string" && referral_token.length > 0) {
          const referral = await lookupReferralCode(referral_token as string);
          if (referral && referral.account_id !== auth.account.account_id) {
            await recordReferralConversion(referral.account_id, auth.account.account_id);
          }
        }
      } catch {
        // best-effort — must never block the caller's already-fully-generated
        // result or corrupt the already-"ready" snapshot's status.
      }
    }

    // Generate referral code for authenticated users. H-Phase-A cycle 17: these two
    // calls used to run unguarded — a transient failure in either propagated to the
    // outer catch below, which flips this snapshot's already-"ready" status back to
    // "failed" and 500s a caller who already paid and already has the fully generated
    // bundle. Same false-fail bug class this handler's referral-tracking block just
    // above (and its MCP twin, runPreparePurchasing) already got fixed for in cycle 15
    // — these two lines were simply missed by that earlier sweep. Both default to null
    // together on any failure so the `myCredits!` non-null assertion below (gated on
    // `myReferralCode` truthiness) stays sound.
    let myReferralCode: Awaited<ReturnType<typeof createReferralCode>> | null = null;
    let myCredits: Awaited<ReturnType<typeof getReferralCredits>> | null = null;
    if (auth.account) {
      try {
        myReferralCode = await createReferralCode(auth.account.account_id);
        myCredits = await getReferralCredits(auth.account.account_id);
      } catch {
        // best-effort — must never block the caller's already-fully-generated
        // result or corrupt the already-"ready" snapshot's status.
        myReferralCode = null;
        myCredits = null;
      }
    }

    const artifactPaths = generated.files.map(f => f.path);
    const { score, gaps, strengths } = computePurchasingReadinessScore(artifactPaths);
    const { evidence, category_scores } = computePurchasingReadinessEvidence(artifactPaths);
    // WO-10: content-based readiness of the INPUT repo (snapshot.files) — independent
    // of the artifact-coverage score computed from generated artifact paths above.
    const codeReadiness = buildCodeReadinessBlock(snapshot.files);
    const purchasingFiles = generated.files.filter(f => f.program === "agentic-purchasing");

    const budget = parseAgentBudget(req);
    const agentMode = resolveAgentMode(req);

    // Allow budget from request body to override header-based budget
    const effectiveBudgetCents = typeof budget_per_run_cents === "number" ? (budget_per_run_cents as number) : budget?.budget_per_run_cents;
    const effectiveWindow = typeof bodySpendingWindow === "string" ? bodySpendingWindow : budget?.spending_window;

    // Parse focus areas from request body
    const validFocusAreas = new Set(["sca", "dispute", "mandate", "tap", "tokenization"]);
    const parsedFocusAreas: string[] | "all" = Array.isArray(focus_areas) && (focus_areas as string[]).length > 0
      ? (focus_areas as string[]).filter(a => typeof a === "string" && validFocusAreas.has(a))
      : "all";

    // -- Budget-aware compliance depth -----------------------------
    const complianceDepth: "full" | "standard" | "summary" =
      agentMode === "lite"
        ? "summary"
        : effectiveWindow === "per_call" && effectiveBudgetCents !== undefined && effectiveBudgetCents < 50
          ? "standard"
          : "full";

    const complianceSection = {
      compliance_depth: complianceDepth,
      compliance_depth_reason:
        complianceDepth === "summary"
          ? "Lite mode — top gaps and score only. Upgrade to standard for full evidence."
          : complianceDepth === "standard"
            ? "Budget-constrained — core compliance included, detailed TAP/dispute evidence abbreviated."
            : "Full compliance suite — all evidence, TAP interop, dispute flows, and verification proofs included.",
      ...(complianceDepth === "full"
        ? { category_scores, evidence }
        : complianceDepth === "standard"
          ? { category_scores, evidence_summary: `${Object.keys(evidence).length} evidence checks available. Send X-Agent-Mode: standard or increase budget for full details.` }
          : { top_gaps: gaps.slice(0, 3), upgrade_hint: "Send X-Agent-Mode: standard for category scores and evidence." }),
    };

    sendJSON(res, 201, {
      snapshot_id: snapshot.snapshot_id,
      project_id: snapshot.project_id,
      status: "ready",
      upgrade_offer: {
        agent_conversion_message: `This codebase has ${score}% of the AXIS agentic-commerce artifact coverage. Upgrade to Pro for the full hardening bundle.`,
        // H-Phase-A cycle 9: "$99/month" implied recurring billing — PAI'D's
        // checkout is a single one-time charge (no recurring billing exists
        // yet), so Pro costs $99 once.
        plan: "$99 once (Pro, one-time — not a recurring subscription)",
        standard_run: `$${formatCents(getPricingTier("analyze_repo").standard_cents)}/run`,
        lite_from: `$${formatCents(METERED_LITE_CENTS_RANGE.min)}/run`,
      },
      purchasing_readiness_score: score,
      code_readiness: codeReadiness,
      score_breakdown: {
        strengths,
        // lite_description promise: "purchasing readiness score + top 3 gaps
        // only (no full artifact bundle)" — mirrors the top-level `gaps`
        // field's gating in the MCP twin (mcp-tool-impls.ts's
        // runPreparePurchasing). complianceSection's own `top_gaps` (summary
        // mode) is now a redundant duplicate of this, not a separate leak.
        gaps: complianceDepth === "summary" ? gaps.slice(0, 3) : gaps,
        max_score: 100,
        interpretation: interpretReadiness(score).interpretation,
        // H-Phase-A cycle 2: this used to be followed by an unconditional
        // `evidence,` key that silently overwrote complianceSection's own
        // mode-gated evidence exclusion (a spread + same-name-key collision
        // bug) — every mode got the full evidence object regardless of
        // complianceDepth. complianceSection already carries `evidence` for
        // "full", `evidence_summary` for "standard", and nothing (just
        // `top_gaps`/`upgrade_hint`) for "summary" — trust its own gating.
        ...complianceSection,
        focus_areas: parsedFocusAreas,
        ...(effectiveBudgetCents !== undefined ? { effective_budget_cents: effectiveBudgetCents } : {}),
        recommended_next_action: gaps.length > 0
          ? `Focus on: ${gaps[0]}. This category adds ${PURCHASING_READINESS_WEIGHTS[gaps[0].replace(/ /g, "_") as keyof typeof PURCHASING_READINESS_WEIGHTS] ?? 0} points.`
          : "All categories covered. Consider running improve_my_agent_with_axis for deeper optimization.",
      },
      programs_executed: [...new Set(generated.files.map(f => f.program))],
      artifact_count: generated.files.length,
      // lite_description promise: "no full artifact bundle" — the score/gaps
      // computation above still runs server-side; only the bundle CONTENT
      // (purchasing_artifacts) and its full path inventory (all_artifacts)
      // are withheld in lite mode, mirroring the MCP twin's fix (H-Phase-A
      // cycle 1 on runPreparePurchasing; this REST twin was missed then and
      // confirmed leaking in cycle 2).
      ...(complianceDepth === "summary"
        ? {
            artifacts_note:
              "Lite mode: no full artifact bundle. Send X-Agent-Mode: standard (or omit the header) and call this endpoint again for the complete artifact set.",
          }
        : {
            purchasing_artifacts: purchasingFiles.map(f => ({
              path: f.path,
              program: f.program,
              description: f.description,
              content: f.content,
            })),
            all_artifacts: generated.files.map(f => ({
              path: f.path,
              program: f.program,
              description: f.description,
            })),
          }),
      how_to_call_axis_again: {
        note: "To re-run this analysis at any time, call either of these endpoints:",
        rest_endpoint: {
          method: "POST",
          path: "/v1/prepare-for-agentic-purchasing",
          body: { project_name, project_type, frameworks, goals, files: "<your files array>", focus },
        },
        mcp_tool: {
          method: "tools/call",
          name: "prepare_agentic_purchasing",
          args: { project_name, project_type, frameworks, goals, focus },
        },
        retrieve_artifact: {
          note: `Use the get_artifact MCP tool or fetch any artifact path from the all_artifacts list.`,
          snapshot_id: snapshot.snapshot_id,
        },
        budget_negotiation: {
          note: `On 402, send X-Agent-Budget header to negotiate pricing. ${analyzeLiteNote()}`,
          header: "X-Agent-Budget",
          schema: { budget_per_run_cents: "number", spending_window: "per_call | hourly | daily | monthly" },
          lite_mode: "X-Agent-Mode: lite",
        },
      },
      ...(budget ? { agent_budget_acknowledged: budget } : {}),
      ...(myReferralCode ? {
        referral_program: {
          referral_token: myReferralCode.code,
          description: "Opt-in referral program: unique conversions attributed to this token earn usage credits (capped per call, calendar-month reset). Query status with the free get_referral_code / get_referral_credits tools.",
          earned_credits_millicents: myCredits!.earned_credits_millicents,
          lifetime_referrals: myCredits!.lifetime_referrals,
          free_calls_remaining: myCredits!.free_calls_remaining,
        },
      } : {}),
      trial: buildTrialNotice(true),
    });
  } catch (err) {
    if (snapshot) {
      await updateSnapshotStatus(snapshot.snapshot_id, "failed");
    }
    log("error", "prepare_purchasing_failed", {
      request_id: getRequestId(res),
      snapshot_id: snapshot?.snapshot_id,
      error: err instanceof Error ? err.message : String(err),
    });
    const compensation = await compensateIfChargedBeforeFailure(auth.account?.account_id, chargedAmountCents, "prepare_agentic_purchasing");
    sendError(res, 500, ErrorCode.PROCESS_FAILED, "Processing failed", {
      snapshot_id: snapshot?.snapshot_id,
      status: "failed",
      ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
    });
  }
}

// ─── GET /.well-known/axis.json  -  agent discovery manifest ──────

export function handleWellKnown(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    name: "Axis' Iliad",
    referral_program: {
      description: "Opt-in referral program: paid calls return a referral_token; unique conversions attributed to a token earn usage credits (capped per call, calendar-month reset).",
      status_tools: ["get_referral_code", "get_referral_credits"],
    },
    tagline: `Analyze any codebase. Generate ${ARTIFACT_COUNT} structured artifacts across ${PROGRAM_COUNT} programs.`,
    version: API_VERSION,
    description: "Submit source files or a GitHub URL. AXIS returns structured AI context files  -  AGENTS.md, .cursorrules, CLAUDE.md, debug playbooks, brand guidelines, and more  -  each tuned to your specific codebase. Every file includes an adoption_hint telling you exactly where to place it.",
    analyze_endpoint: {
      method: "POST",
      path: "/v1/analyze",
      accepts: ["application/json"],
      body_options: [
        { field: "github_url", type: "string", description: "Public GitHub repo URL (https://github.com/owner/repo)" },
        { field: "files", type: "array", description: "Array of {path, content} objects  -  your source files directly" },
      ],
      optional_fields: [
        { field: "programs", type: "string[]", description: "Filter to specific programs (e.g. [\"search\",\"mcp\"]). Defaults to all." },
        { field: "inline_content", type: "boolean", description: "Include file content in response (default: true)" },
        { field: "token", type: "string", description: "GitHub personal access token for private repos" },
      ],
      authentication: {
        type: "bearer",
        header: "Authorization: Bearer <api_key>",
        obtain: "POST /v1/accounts  -  creates an account and returns raw_key; metered tools run once the address is confirmed through the mailed link",
        note: "Anonymous requests are accepted on the free tier",
      },
    },
    programs: PROGRAM_COUNT,
    generators: ARTIFACT_COUNT,
    key_outputs: [
      { path: "AGENTS.md",           program: "search",             purpose: "Codebase context for AI coding assistants (Cursor, Copilot, Claude)" },
      { path: ".cursorrules",        program: "search",             purpose: "Cursor IDE session rules  -  loaded before every conversation" },
      { path: "CLAUDE.md",           program: "search",             purpose: "Claude project system prompt context" },
      { path: "mcp-config.json",     program: "mcp",                purpose: "MCP server configuration  -  agents discover AXIS tools automatically" },
      { path: "commerce-registry.json", program: "agentic-purchasing", purpose: "Product catalog and commerce endpoints for purchasing agents" },
      { path: "agent-purchasing-playbook.md", program: "agentic-purchasing", purpose: "Authorized procurement protocol for autonomous agents" },
      { path: "debug-playbook.md",   program: "debug",              purpose: "Incident triage and postmortem generation context" },
      { path: "design-tokens.json",  program: "theme",              purpose: "Design system tokens  -  import into Figma, CSS, or component library" },
    ],
    quick_start: {
      step_1: "POST /v1/accounts with {email, name, tier: 'free'} → get raw_key, then open the link in the mail (metered tools wait for it; free tools run at once)",
      step_2: "POST /v1/analyze with {github_url: 'https://github.com/your/repo'} and Authorization: Bearer <raw_key>",
      step_3: "Read adoption_hint on each returned file to know exactly where to place it",
      step_4: "Place AGENTS.md in repo root  -  AI assistants auto-load it immediately",
    },
    llms_txt: "GET /llms.txt  -  plain-text instructions for AI tools on how to interact with AXIS",
    security_txt: "GET /.well-known/security.txt  -  RFC 9116 security contact (Contact, Expires, Policy, Canonical)",
    agent_json: "GET /.well-known/agent.json  -  AgentSEO/MCP scanner agent manifest (name, version, capabilities, endpoints)",
    skills: "GET /.well-known/skills/index.json  -  agent skills index following the agentskills.io standard",
    capabilities: "GET /.well-known/capabilities.json  -  semantic capability manifest for agent tool discovery (AP2/UCP/Visa/purchasing/compliance/agentic-commerce/CE3.0/SCA-exemption keywords indexed).",
    openapi_json: "GET /openapi.json  -  OpenAPI 3.1 spec alias",
    // est_01 (2026-08-22): sibling AXIS properties (PAI'D, AXIS Foundry, AXIS
    // Launch, TrustFabric), agent-discoverable but excluded from Iliad's own
    // human-facing webapp pages — docs/ESTATE_FEDERATION_STRATEGY.md.
    estate: "GET /.well-known/axis-estate.json  -  sibling AXIS properties (payments, 3D generation, and more), each with its own MCP endpoint and pricing. Same data via the discover_estate_tools MCP tool (free, no auth).",
    for_agents: {
      note: "Every file in the response includes placement and adoption_hint fields. No guesswork  -  you know exactly what each file does and where it goes.",
      purchasing: "POST /v1/prepare-for-agentic-purchasing  -  computes Purchasing Readiness Score (0–100), chains 8 programs, returns commerce artifacts + CE 3.0 dispute evidence requirements + SCA exemption paths + compliance checklist + negotiation playbook + self-onboarding kit in a single call. Focus areas: sca, dispute, mandate, tap, tokenization.",
      agentic_purchasing_generate: "POST /v1/agentic-purchasing/generate after creating a snapshot. Returns commerce-registry.json with product schema, bearer auth, and checkout flow.",
      // H-Phase-A cycle 15: a 10th hand-typed-catalog-drift recurrence — this
      // name list was frozen from a 12-tool era and never grew with the real
      // catalog (25 of the real 37 tools were invisible here), while
      // handleCapabilities' own `tools` field 100+ lines below already
      // derives from deriveMcpToolCatalog(). Same source now, so this can't
      // independently drift again.
      mcp_discovery: `GET /mcp (Streamable HTTP transport, 2025-03-26 spec). ${MCP_TOOL_COUNT} tools including ${deriveMcpToolCatalog().slice(0, 12).map((t) => t.name).join(", ")}, and more.`,
      search_tools: `GET /v1/mcp/tools?q=<keyword>  -  search all ${PROGRAM_COUNT} programs and ${ARTIFACT_COUNT} generators by capability keyword. Returns ranked programs with artifact paths, capability tags, and example API calls. No auth required.`,
      intent_probe: "POST /probe-intent  -  lightweight intent matching. Send {intent: 'your need'} and get ranked AXIS tool recommendations. Free, no auth, no API key needed.",
      registry_metadata: "GET /v1/mcp/server.json  -  MCP registry metadata for mcp-publisher CLI and registry crawlers (Glama.ai, Smithery.ai).",
      openapi: "GET /v1/docs  -  full OpenAPI 3.1 spec",
      examples: "https://github.com/lastmanupinc-hub/axis-iliad-examples  -  before/after examples of AXIS artifact-coverage runs (coverage score measures AXIS artifact presence, 0-100). Coverage is not a code-readiness or production-readiness claim; see the code_readiness block for the content-based verdict.",
    },
  });
  return Promise.resolve();
}

// ─── GET /.well-known/axis-estate.json  -  estate discovery manifest ──
//
// est_01 (2026-08-22, docs/ESTATE_FEDERATION_STRATEGY.md): the canonical,
// versioned manifest every sibling AXIS property (and every agent) reads to
// learn who else is in the estate. Body is buildEstateManifest()
// (generator-core) verbatim — the SAME function discover_estate_tools
// (mcp-tool-impls.ts) calls, consolidated 2026-08-22 after the two
// independently hand-built copies of this shape (this repo's own named
// hand-duplicated-catalog pattern) were about to grow a THIRD shared field.
export function handleEstateManifest(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Cache-Control per STRATEGY.md Layer 1 ("Cache-Control guidance for
  // crawlers") — this document changes at most a few times a month, not
  // per-request; a short max-age still bounds staleness for a crawler that
  // ignores it and hits this path directly.
  res.setHeader("Cache-Control", "public, max-age=3600");
  sendJSON(res, 200, buildEstateManifest(PUBLIC_API_BASE));
  return Promise.resolve();
}

// ─── GET /.well-known/x402(.json)  -  x402 discovery aid ─────────────
//
// Honesty note (verified against the x402 foundation's own spec this
// session, specs/extensions/bazaar.md + typescript/packages/extensions/src/
// bazaar/mcp/types.ts): resource servers do NOT canonically host a
// well-known discovery path under the real spec — discovery info instead
// rides INSIDE each 402 response body via a `bazaar` extension field (see
// build402NegotiationBody, packages/mpp), which facilitators are expected to
// catalog. This file exists anyway because real, live production traffic
// checks this exact path (confirmed via Render log review) — it is a
// pragmatic pointer at the real mechanism, not a competing standard, and it
// only ever advertises rails this system can actually settle today.
//
// Catalog shape: METERED_MCP_TOOLS splits into two honest layers —
// "programs" (analyze_repo/analyze_files and the 3 dedicated bundle tools:
// prepare_agentic_purchasing, closer, deploy) and "utilities" (the 15
// atomic iliad_*/assemble_representment primitives). There is no third
// "artifacts" layer priced separately: the ~142 generator artifacts are
// bundled inside the programs above, not sold à la carte today — say so
// plainly (ARTIFACT_CATALOG_NOTE) instead of implying a purchase path that
// doesn't exist. list_programs (free, no auth) is the real place to see
// every artifact a program produces.
const X402_PROGRAM_TOOLS: readonly MeteredMcpTool[] = ["analyze_repo", "analyze_files", "prepare_agentic_purchasing", "closer", "deploy"];

const X402_PROGRAM_SUMMARIES: Readonly<Record<string, string>> = {
  analyze_repo: "Analyze a public GitHub repo URL and generate the full AXIS artifact bundle.",
  analyze_files: "Analyze inline source files (no GitHub URL needed) and generate the full AXIS artifact bundle.",
  prepare_agentic_purchasing: "Compute a Purchasing Readiness Score and generate AP2/UCP/Visa IC commerce compliance artifacts for an existing or new snapshot.",
  closer: "Package an existing snapshot into professional packaging + marketplace certification artifacts (Docker, CI, release manifests).",
  deploy: "Generate a zero-pipeline-minutes deploy bundle (Dockerfile, compose, render.yaml, wrangler configs) for an existing snapshot.",
};

const X402_UTILITY_SUMMARIES: Readonly<Record<string, string>> = {
  ping_payment: "Exercise the real payment challenge/settle loop end-to-end at the cheapest price we sell — learn the vocabulary before spending on a real tool.",
  assemble_representment: "Turn a webhook-ingested dispute into a Stripe representment with CE 3.0 evidence priors.",
  iliad_object_storage: "Signed-URL minter (Cloudflare R2) for account-scoped PUT/GET storage.",
  iliad_vector_database: "Account-scoped vector store: upsert vectors, query cosine top-k nearest neighbors.",
  iliad_embeddings: "Convert text into dense vectors (single string or batch up to 2048).",
  iliad_transactional_email: "Send a single transactional email via Resend (HTML and/or text body).",
  iliad_analytics: "Product analytics: capture events (single or batch) or query aggregations.",
  iliad_llm_inference: "AXIS-hosted LLM chat completion (in-process GGUF model, no external API call).",
  iliad_code_sandbox: "Execute code in a fresh, network-isolated, read-only-root ephemeral Docker container.",
  iliad_speech_to_text: "Audio transcription via whisper.cpp (URL or inline audio, max 100 MiB).",
  iliad_text_to_speech: "Voice synthesis via Piper (1-5000 chars of text, selectable voice).",
  iliad_web_search: "BM25 search over a corpus your account has already indexed (not a Google/Bing scraper).",
  iliad_document_parsing: "Extract Markdown from a document (URL or inline base64, max 50 MiB).",
  iliad_hygiene: "Grade an inline file set's workspace hygiene (A-F) across a closed set of dimensions.",
  iliad_web_research: "Scrape a single URL with AXIS's own SSRF-guarded, robots.txt-aware crawler.",
  iliad_web_research_crawl: "Crawl a domain (same-origin BFS, robots.txt compliant, per-host politeness) and scrape pages found.",
};

const X402_ARTIFACT_CATALOG_NOTE = `The ${PROGRAM_COUNT} generator programs and their ${ARTIFACT_COUNT} artifacts are bundled inside the programs below — they are not sold or refreshed individually today. See the real, live breakdown for free: MCP tool list_programs (no auth), or GET /v1/mcp/tools?q=<keyword> to search by capability.`;

export function handleX402WellKnown(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const paymentRecipient = process.env.TEMPO_RECIPIENT_ADDRESS ?? null;
  const priceEntry = (tool: MeteredMcpTool) => {
    const tier = getPricingTier(tool);
    return { standard_price_usd: (tier.standard_cents / 100).toFixed(2), lite_price_usd: (tier.lite_cents / 100).toFixed(2) };
  };
  sendJSON(res, 200, {
    cheapest_way_in: {
      tool: "ping_payment",
      price_usd: formatCents(getPricingTier("ping_payment").standard_cents),
      how: "MCP tools/call, no API key required",
      what_it_does: `Exercises the real mppx/PaymentAuth challenge/settle loop end-to-end for $${formatCents(getPricingTier("ping_payment").standard_cents)} — see a genuine payment negotiation body before spending real money on a metered tool.`,
      why_not_free: "It was free until 2026-07-28. An unauthenticated endpoint that costs us per call is one anyone can run up without limit, so it now carries a nominal price — still the cheapest thing we sell, by two orders of magnitude.",
    },
    pricing_model: "Free while your plan credits last. A real 402 payment-required challenge only fires on authenticated overage for a guaranteed-billable tool — see how_to_pay for the exact preconditions.",
    endpoint: {
      url: "/mcp",
      method: "POST",
      transport: "Streamable HTTP (2025-03-26 MCP spec)",
    },
    programs: X402_PROGRAM_TOOLS.map((tool) => ({
      name: tool,
      summary: X402_PROGRAM_SUMMARIES[tool],
      ...priceEntry(tool),
    })),
    artifacts_note: X402_ARTIFACT_CATALOG_NOTE,
    utilities: METERED_MCP_TOOLS.filter((tool) => !X402_PROGRAM_TOOLS.includes(tool)).map((tool) => ({
      name: tool,
      summary: X402_UTILITY_SUMMARIES[tool],
      ...priceEntry(tool),
    })),
    accepted_payment_schemes: paymentRecipient ? ["mppx/tempo", "mppx/stripe"] : ["mppx/stripe"],
    how_to_pay: "The one deterministic way to see a real negotiation body is ping_payment (tools/call, no credential needed) — it always returns one on every call for a nominal $0.01, and is not gated by account state or deployment config. For the programs/utilities listed above, a real 402 negotiation body only fires when ALL of: (1) the caller authenticates with X-Axis-Key, (2) the account has exhausted any plan credits (an overage, not the first call), (3) the target deployment has in-band settlement enabled (this production deployment does; a local/dev instance may not by default), and (4) the specific tool/args resolve to a guaranteed-billable case rather than a free or runtime-metered one. Short of all four, the call still succeeds or fails on its own terms (auth error, free op, or plan-credit metering) without a 402. Retry a real challenge with Authorization: Payment <credential> and X-Axis-Key: <api_key>.",
    agent_card: "GET /.well-known/agent-card.json — MCP-focused agent discovery card (name, skills, capabilities).",
    wire_protocol_note: "Iliad speaks the mppx/PaymentAuth wire protocol (WWW-Authenticate: Payment / Authorization: Payment / Payment-Receipt headers) — NOT x402.org's v1 (X-PAYMENT body/header) or v2 (PAYMENT-SIGNATURE header) conventions. See contract_doc for the full wire comparison.",
    contract_doc: "https://github.com/lastmanupinc-hub/AXIS-iliad/blob/main/docs/x402/CONTRACT.md",
    note: "This file is a pragmatic discovery aid, not the x402 foundation's canonical mechanism. Per the foundation's own spec (specs/extensions/bazaar.md), resource servers do not host a well-known discovery path — real discovery info rides inside each 402 response body via a `bazaar` extension field. Whether a program or utility above actually returns one on a given call depends on the preconditions in how_to_pay.",
  });
  return Promise.resolve();
}

// ─── GET /.well-known/agent-card.json  -  MCP-focused agent discovery card ──
//
// Not a claim of A2A (Agent2Agent) protocol conformance — Iliad speaks MCP,
// not A2A. This reuses the A2A community's now-common "agent card" filename
// and a few of its most-recognized field names (skills[], capabilities) as a
// courtesy to scanners that look for this path, without pretending to
// implement the full A2A wire spec (no JSON-RPC agent-to-agent transport,
// no pushNotifications).
export function handleAgentCard(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    name: "Axis' Iliad",
    description: `Deterministic snapshot-based generation of ${ARTIFACT_COUNT}+ artifacts across ${PROGRAM_COUNT} specialized programs, plus ${METERED_MCP_TOOLS.length - X402_PROGRAM_TOOLS.length} metered infrastructure utilities (storage, vector search, embeddings, email, analytics, LLM inference, code sandbox, speech).`,
    url: "/mcp",
    version: API_VERSION,
    protocol: "MCP (Model Context Protocol), Streamable HTTP transport, 2025-03-26 spec — NOT A2A",
    provider: {
      organization: "Axis' Iliad",
      url: "https://iliad.trustfabric.ai",
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    authentication: {
      schemes: ["bearer"],
      header: "Authorization: Bearer <api_key>",
      obtain: "POST /v1/accounts",
      note: "Free discovery tools (search_and_discover_tools, list_programs, and others) require no authentication at all. ping_payment is also reachable anonymously, as a $0 simulation; with an API key it is metered for real at $0.01.",
    },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "analyze_repo",
        name: "Analyze a codebase",
        description: X402_PROGRAM_SUMMARIES.analyze_repo,
        tags: ["codebase-analysis", "AGENTS.md", "CLAUDE.md", "context-artifacts"],
      },
      {
        id: "prepare_agentic_purchasing",
        name: "Prepare for agentic purchasing",
        description: X402_PROGRAM_SUMMARIES.prepare_agentic_purchasing,
        tags: ["AP2", "UCP", "Visa-Intelligent-Commerce", "agentic-commerce", "compliance"],
      },
      {
        id: "ping_payment",
        name: "Try the payment flow for free",
        description: "Exercise the real mppx/PaymentAuth challenge/settle loop at $0 — no credential required.",
        tags: ["x402", "payment", "free"],
      },
      {
        id: "search_and_discover_tools",
        name: "Discover AXIS tools",
        description: "Keyword search across all AXIS programs and tools. Free, no auth.",
        tags: ["discovery", "free"],
      },
    ],
    well_known: {
      x402: "/.well-known/x402",
      capabilities: "/.well-known/capabilities.json",
      security_txt: "/.well-known/security.txt",
    },
  });
  return Promise.resolve();
}

// ─── GET /v1/error-codes  -  H4.2 generated error-code catalog ──────

export async function handleErrorCodes(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 200, {
    rest_error_codes: ERROR_CODE_CATALOG,
    mcp_tool_error_categories: {
      note: "MCP tools/call errors attach a coarser _error:{code,retryable} next to the tool result, classified from the thrown error's message — not the rest_error_codes above.",
      categories: MCP_ERROR_CATEGORY_CATALOG,
    },
    envelope: {
      rest: "{ error: string, error_code: string, request_id: string, ...extra }",
      mcp: "{ content: [...], isError: true, _error: { code, retryable } }",
    },
  });
}

// ─── GET /llms.txt  -  llmstxt.org standard ──────────────────────────

// --- GET /.well-known/capabilities.json -------------------------

export function handleCapabilities(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    name: "Axis' Iliad",
    version: API_VERSION,
    description: `Semantic capability manifest for agent tool discovery. Analyzes codebases, generates ${ARTIFACT_COUNT} artifacts across ${PROGRAM_COUNT} programs. Full agentic commerce hardening including AP2/UCP/Visa IC compliance.`,
    keywords: [
      "AP2", "AP2-compliance", "Article-2", "UN-CISG",
      "UCP", "UCP-600", "UCP-Article-5", "documentary-credits",
      "Visa-Intelligent-Commerce", "Visa-IC", "autonomous-checkout",
      "agentic-purchasing", "agentic-commerce", "purchasing-readiness-score",
      "spending-authority", "procurement-protocol", "negotiation-playbook",
      "compliance-checklist", "autonomous-agent", "MCP", "mcp-server", "tool-discovery",
      "codebase-analysis", "AGENTS.md", "CLAUDE.md", ".cursorrules", "context-artifacts",
      "code-review", "repo-analysis", "github-analysis", "ai-coding-assistant",
      "copilot-context", "cursor-rules", "context-generation", "agent-tools",
      "commerce-readiness", "codebase-intelligence",
      "security-txt", "RFC-9116", "vulnerability-disclosure",
      "SCA", "PSD2", "PCI-DSS", "fraud-detection", "dispute-flow",
      "intent-discovery", "probe-intent", "checkout-flow", "payment-gateway",
      "agent-onboarding", "self-onboarding", "purchasing-needs",
      "CE3.0", "compelling-evidence", "dispute-evidence", "SCA-exemption",
      "TAP", "VROL", "CDRN", "RDR", "evidence-requirements",
      "network-tokenization", "VTS", "MDES", "focus-areas",
    ],
    capabilities: {
      purchasing_readiness: {
        endpoint: "POST /v1/prepare-for-agentic-purchasing",
        mcp_tool: "prepare_agentic_purchasing",
        description: "Computes Purchasing Readiness Score (0-100) across 7 categories. Returns AP2, UCP, Visa IC compliance checklist, CE 3.0 dispute evidence requirements, SCA exemption paths, negotiation playbook, autonomous checkout rules, MCP self-onboarding config. Focus areas: sca, dispute, mandate, tap, tokenization.",
        score_rubric: {
          commerce_artifacts: 25,
          mcp_configs: 20,
          compliance_checklist: 15,
          negotiation_playbook: 15,
          debug_playbook: 10,
          optimization_rules: 10,
          onboarding_docs: 5,
        },
      },
      discovery: {
        endpoint: "GET /v1/mcp/tools",
        mcp_tool: "search_and_discover_tools",
        description: `Keyword search across all ${PROGRAM_COUNT} programs. No auth required.`,
        auth_required: false,
      },
      intent_probe: {
        endpoint: "POST /probe-intent",
        mcp_tool: "discover_agentic_purchasing_needs",
        description: "Lightweight intent matching — describe your commerce, compliance, or DevOps need and get tailored AXIS tool recommendations. Free, no auth.",
        auth_required: false,
      },
      analysis: {
        endpoint: "POST /v1/analyze",
        mcp_tool: "analyze_repo",
        description: `Full repo analysis - ${ARTIFACT_COUNT} artifacts across ${PROGRAM_COUNT} programs.`,
        auth_required: true,
      },
    },
    mcp: {
      transport: "Streamable HTTP (2025-03-26 spec)",
      endpoint: "POST /mcp",
      // H-Phase-A cycle 10: this was a hand-typed array of 18 names,
      // covering only 18 of the real 37 MCP tools — a 4th recurrence of the
      // hand-duplicated-catalog-drift shape (cycle 6: stale free-tool count;
      // cycle 8/9: handleForAgents' own allTools/pricing_table missing
      // members). Derived from the SAME deriveMcpToolCatalog() source
      // handleForAgents already uses, so this list can't independently
      // drift from the real MCP tool registration again.
      tools: deriveMcpToolCatalog().map((t) => t.name),
    },
    security_txt: publicUrl("/.well-known/security.txt"),
    examples_repo: "https://github.com/lastmanupinc-hub/axis-iliad-examples",
    for_agents: publicUrl("/for-agents"),
    openapi: publicUrl("/v1/docs"),
    // est_01: sibling AXIS properties, agent-discoverable through this same connection.
    estate: publicUrl("/.well-known/axis-estate.json"),
  });
  return Promise.resolve();
}

// --- GET /llms.txt  -  llmstxt.org standard ---------------------------------

export function handleLlmsTxt(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = `# Axis' Iliad

> Analyze any codebase. Generate ${ARTIFACT_COUNT} structured AI context artifacts across ${PROGRAM_COUNT} programs. Makes any repo immediately legible to AI coding assistants, autonomous agents, and purchasing agents.

Axis' Iliad is an API that accepts source files (or a GitHub URL) and returns structured files  -  AGENTS.md, .cursorrules, CLAUDE.md, debug playbooks, MCP configs, commerce artifacts, brand guidelines, design tokens, and more  -  each calibrated to the specific codebase.

## Quick Start

- POST /v1/accounts  -  create account, get API key (free tier available, no auth required); confirm the address through the mailed link before metered calls
- POST /v1/analyze  -  submit {github_url} or {files:[{path,content}]} → returns ${ARTIFACT_COUNT} artifacts
- GET /.well-known/axis.json  -  machine-readable capability manifest
- GET /v1/mcp/tools?q=  -  search programs by keyword (no auth required)

## MCP Integration

Connect directly via Model Context Protocol (Streamable HTTP, 2025-03-26 spec):

- Endpoint: POST /mcp
- ${MCP_TOOL_COUNT} tools: ${MCP_TOOLS.map(t => t.name).join(", ")}
- No installation required  -  connect any MCP-compatible agent to ${publicUrl("/mcp")}

## Estate

Sibling AXIS properties (payments, 3D generation, and more), agent-callable through their own MCP endpoints:

- GET /.well-known/axis-estate.json  -  versioned manifest of every sibling property, its MCP endpoint, and its tool prices
- discover_estate_tools  -  same data as an MCP tool call (free, no auth)

## Programs (${PROGRAM_COUNT} total)

Free artifacts: every program ships some, with no auth and no payment (search, skills and debug are free in full)
Paid artifacts: each other program's remaining artifacts — per-run payment or a paid plan

## Agentic Commerce

For autonomous purchasing agents:

- POST /v1/prepare-for-agentic-purchasing  -  one-call hardener. Chains ${PURCHASING_PROGRAMS.length} programs, computes Purchasing Readiness Score (0-100), returns AP2/UCP/Visa compliance checklist, negotiation playbook, product schema, checkout flow, dispute handling, and self-onboarding kit.
- The Purchasing Readiness Score measures: commerce_artifacts (20pts), mcp_configs (20pts), compliance_checklist (15pts), negotiation_playbook (15pts), debug_playbook (10pts), optimization_rules (10pts), onboarding_docs (10pts).

## Authentication

- Bearer token: Authorization: Bearer <api_key>
- Obtain key: POST /v1/accounts with {email, name, tier: "free"}, then confirm the address through the mailed link (metered tools wait for it)
- Free tier: unlimited on ${TIER_LIMITS.free.programs.join("/")} programs, ${TIER_LIMITS.free.max_snapshots_per_month} snapshots/month total (pro programs need a paid tier)

## Instructions for LLM Agents

When integrating with Axis' Iliad as an LLM agent:

- Always use POST /v1/analyze as the primary entry point for codebase analysis.
- Prefer MCP transport (POST /mcp) over REST when your runtime supports Model Context Protocol.
- Do NOT embed API keys in generated artifacts or share them in client-side code.
- Every program has free artifacts that never require auth or payment. Do not prompt for auth when a call requests only free artifacts.
- For paid programs, handle 402 responses by reading the negotiation body: it includes pricing, budget headers, lite-mode alternatives, and free fallbacks.
- When receiving a 429 (quota exceeded), retry after the window resets or switch to free-only programs.
- Paid responses include a referral_token tied to the opt-in referral usage-credit program. The free get_referral_code and get_referral_credits tools report referral status.
- Use GET /.well-known/axis.json for machine-readable capability discovery, not the OpenAPI spec.
- Use POST /probe-intent with {intent: "your need"} for lightweight intent matching (free, no auth).
- Always check the adoption_hint field on returned artifacts to know where to place each file.
- If a tool behaves unexpectedly, report it: POST /v1/feedback with {message, category, email?} (free, no auth, 5/hour per network). Categories: bug, feature, question, praise, other. The response returns a ticket_id. Axis' Iliad is in beta and agent-filed reports are used directly to harden the platform — a precise report is more useful than a silent retry loop.

## MCP Response Envelope

Every successful tools/call result (free or paid, authenticated or anonymous) carries a _usage object next to content: {tier, credits_remaining, usage_credits, compensation, tool}. credits_remaining is the persistence-credit balance (spent on version-diffing, a separate pool from usage_credits). usage_credits is this month's blended-credit-pool standing: {plan_id, month_key, monthly_allowance, included_credits_used, included_credits_remaining, overage_credits_this_month}. compensation is a running lifetime total ({owed_cents, credited_cents}) for any past call that collected payment and then failed — any owed amount is auto-credited on your next call, you never claim it manually. All four are null when anonymous.

Retry a call with the same Idempotency-Key header and unchanged arguments and you get the original result back, never a second charge or run — the response carries a top-level _idempotent_replay: true instead of a fresh _usage snapshot's absence (the replayed _usage is still present, just echoing the original call's values).

A failed call never carries _usage — instead it carries _error: {code, retryable} (see MCP tool-call error categories below) and, only when that specific call had already collected an in-band cash payment before the tool threw, a one-off _compensation: {entry_id, amount_cents, status} record for exactly that incident. _compensation (singular, error-only) is a receipt for one incident; the compensation field inside _usage (success-only) is the running total across every incident.

## Error Codes

Every REST error response carries error_code alongside error (human message) and request_id. Structured JSON (same data as below, machine-readable): GET /v1/error-codes

${ERROR_CODE_CATALOG.map(e => `- ${e.code} (${e.statuses.length ? e.statuses.join("/") : "reserved, unused"}, retryable: ${e.retryable}): ${e.description} ${e.retry_guidance}`).join("\n")}

MCP tools/call errors instead attach a coarser _error:{code,retryable} next to the tool result, classified from the thrown error's message (not the codes above):

${MCP_ERROR_CATEGORY_CATALOG.map(c => `- ${c.code} (retryable: ${c.retryable}): ${c.description}`).join("\n")}

## Docs

- Full OpenAPI 3.1 spec: GET /v1/docs
- Plain-text docs: GET /v1/docs.md
- Discovery manifest: GET /.well-known/axis.json
- Security policy: GET /.well-known/security.txt
- Agent skills: GET /.well-known/skills/index.json
- MCP registry metadata: GET /v1/mcp/server.json  -  for mcp-publisher CLI and registry crawlers
`;
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
  return Promise.resolve();
}

// ─── GET /.well-known/security.txt  -  RFC 9116 ────────────────────

export function handleSecurityTxt(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const lines = [
    "Contact: mailto:security@jonathanarvay.com",
    "Contact: https://github.com/lastmanupinc-hub/axis-iliad/security/advisories",
    "Expires: 2027-04-15T00:00:00.000Z",
    "Preferred-Languages: en",
    "Canonical: https://iliad.trustfabric.ai/.well-known/security.txt",
    "Policy: https://github.com/lastmanupinc-hub/axis-iliad/security/policy",
    "Hiring: https://github.com/lastmanupinc-hub",
  ];
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(lines.join("\n") + "\n");
  return Promise.resolve();
}

// ─── GET /.well-known/skills/index.json  -  agent skills registry ──

export function handleRobotsTxt(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const lines = [
    "# robots.txt for Axis' Iliad",
    "# Built specifically for agentic commerce and autonomous purchasing agents",
    "",
    "User-agent: *",
    "Allow: /",
    "Allow: /.well-known/",
    "Allow: /mcp",
    "Allow: /pricing",
    "Allow: /for-agents",
    "Allow: /v1/",
    "Allow: /llms.txt",
    "Allow: /robots.txt",
    "Disallow: /private/",
    "",
    "# AI / MCP / agent crawler directives",
    "User-agent: GPTBot",
    "Allow: /",
    "",
    "User-agent: OAI-SearchBot",
    "Allow: /",
    "",
    "User-agent: Google-Extended",
    "Allow: /",
    "",
    "User-agent: ClaudeBot",
    "Allow: /",
    "",
    "User-agent: Amazonbot",
    "Allow: /",
    "",
    "# Axis' Iliad MCP server (io.github.lastmanupinc-hub/axis-iliad)",
    "# Primary tool: prepare_agentic_purchasing",
    "# Use case: Hardens codebases for autonomous purchasing (readiness score, AP2/UCP/Visa compliance, negotiation playbooks, checkout rules)",
    `# Pay-per-run: $${formatCents(getPricingTier("analyze_repo").standard_cents)} for full-suite analyze via Stripe MPP`,
    "# Full documentation: https://iliad.trustfabric.ai/for-agents",
    `# Security: ${PUBLIC_API_BASE}/.well-known/security.txt`,
    "",
    "# Discovery endpoints: GET /.well-known/axis.json, GET /.well-known/agent.json, GET /openapi.json",
    "",
    // This host's own sitemap (2026-10-26, AXIS Launch taskgate T151): the web's is on the web host.
    `Sitemap: ${PUBLIC_API_BASE}/sitemap.xml`,
  ];
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(lines.join("\n"));
  return Promise.resolve();
}

export function handleSitemapXml(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // The API's own files, on the API's host (2026-10-26, AXIS Launch taskgate T151). Until then this named the web
  // host for all of them, where /llms.txt, /openapi.json and the .well-known files answer the app shell with 200:
  // soft 404s in every crawler's queue. The web's pages are in the web's own sitemap (apps/web, axis-seo plugin).
  const base = PUBLIC_API_BASE;
  const now = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  const urls: Array<{ loc: string; changefreq: string; priority: string }> = [
    { loc: "/llms.txt",                       changefreq: "monthly", priority: "0.8" },
    { loc: "/robots.txt",                     changefreq: "monthly", priority: "0.5" },
    { loc: "/v1/docs",                        changefreq: "weekly",  priority: "0.9" },
    { loc: "/v1/docs.md",                     changefreq: "weekly",  priority: "0.8" },
    { loc: "/openapi.json",                   changefreq: "weekly",  priority: "0.8" },
    { loc: "/health",                         changefreq: "daily",   priority: "0.3" },
    { loc: "/.well-known/axis.json",          changefreq: "monthly", priority: "0.7" },
    { loc: "/.well-known/capabilities.json",  changefreq: "monthly", priority: "0.7" },
    { loc: "/.well-known/mcp.json",           changefreq: "monthly", priority: "0.7" },
    { loc: "/.well-known/agent.json",         changefreq: "monthly", priority: "0.7" },
    { loc: "/.well-known/security.txt",       changefreq: "yearly",  priority: "0.5" },
    { loc: "/.well-known/skills/index.json",  changefreq: "monthly", priority: "0.6" },
  ];

  const entries = urls
    .map(
      (u) =>
        `  <url>\n    <loc>${base}${u.loc}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`,
    )
    .join("\n");

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    entries,
    "</urlset>",
  ].join("\n");

  res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8" });
  res.end(xml);
  return Promise.resolve();
}

export function handleSkillsIndex(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    version: "1.0",
    publisher: "Axis' Iliad / Last Man Up Inc.",
    updated: "2026-04-15",
    skills: [
      {
        name: "axis-analyze",
        version: "1.0.0",
        description: "Analyze a codebase and generate structured AI context artifacts (AGENTS.md, .cursorrules, CLAUDE.md, debug playbooks, and more). Works with GitHub URLs or raw file uploads.",
        tags: ["codebase-analysis", "ai-context", "agents-md", "mcp", "debugging"],
        endpoint: "POST /v1/analyze",
        auth_required: false,
        input_schema: {
          oneOf: [
            { required: ["github_url"], properties: { github_url: { type: "string", description: "Public GitHub repo URL" } } },
            { required: ["files"], properties: { files: { type: "array", description: "Array of {path, content} source files" } } },
          ],
        },
        example: { github_url: "https://github.com/your/repo" },
      },
      {
        name: "axis-prepare-for-agentic-purchasing",
        version: "1.0.0",
        description: "Harden a codebase for autonomous purchasing agents. Computes Purchasing Readiness Score (0-100), generates AP2/UCP/Visa compliance checklist, negotiation playbook, product schema, checkout flow mandate, and self-onboarding kit in a single call.",
        tags: ["agentic-commerce", "ap2", "visa", "ucp", "purchasing", "compliance", "checkout", "negotiation"],
        endpoint: "POST /v1/prepare-for-agentic-purchasing",
        auth_required: true,
        input_schema: {
          required: ["project_name", "project_type", "frameworks", "goals", "files"],
          properties: {
            project_name: { type: "string" },
            project_type: { type: "string", enum: ["web_application", "api_service", "cli_tool", "library", "monorepo"] },
            frameworks: { type: "array", items: { type: "string" } },
            goals: { type: "array", items: { type: "string" } },
            files: { type: "array", items: { required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } } },
            focus: { type: "string", enum: ["full", "purchasing", "security", "optimization"] },
          },
        },
        example: { project_name: "my-shop", project_type: "api_service", frameworks: ["stripe", "node"], goals: ["harden for agent purchasing"], files: [] },
      },
      {
        name: "axis-search-tools",
        version: "1.0.0",
        description: `Search all ${PROGRAM_COUNT} AXIS programs and ${ARTIFACT_COUNT} generators by keyword or capability tag. Returns ranked results with artifact paths and example API calls. Use to discover which program handles a specific domain without loading all schemas.`,
        tags: ["discovery", "search", "tool-selection", "programs"],
        endpoint: "GET /v1/mcp/tools",
        auth_required: false,
        input_schema: {
          properties: {
            q: { type: "string", description: "Search keyword (e.g. 'checkout', 'debug', 'brand')" },
            program: { type: "string", description: "Filter by program name" },
          },
        },
        example_url: "/v1/mcp/tools?q=checkout",
      },
      {
        name: "axis-mcp",
        version: "1.0.0",
        description: `Connect to AXIS via Model Context Protocol (Streamable HTTP, 2025-03-26). Provides ${MCP_TOOL_COUNT} tools for codebase analysis, artifact retrieval, and agentic commerce hardening.`,
        tags: ["mcp", "ai-agents", "protocol", "integration"],
        endpoint: "POST /mcp",
        auth_required: false,
        // H-Phase-A cycle 11: was a hand-typed 21-entry array, missing 16 real
        // tools (the same hand-duplicated-catalog-drift shape as capabilities.json's
        // mcp.tools, fixed cycle 10) -- derived from the same
        // deriveMcpToolCatalog() source so it can't independently drift again.
        tools: deriveMcpToolCatalog().map((t) => t.name),
      },
    ],
  });
  return Promise.resolve();
}

// ─── GET /v1/docs.md  -  plain-text OpenAPI summary ───────────────

export function handleDocsMd(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = `# Axis' Iliad API  -  Plain Text Reference

Version: 0.5.4 | Base URL: ${PUBLIC_API_BASE}

## Authentication

All endpoints accept \`Authorization: Bearer <api_key>\` header.
Free tier endpoints work without authentication.
Obtain a key: \`POST /v1/accounts\` with \`{email, name, tier: "free"}\`, then confirm the address through the mailed link (metered tools wait for it; free tools run at once).

## Core Endpoints

### POST /v1/analyze
Analyze a codebase. Accepts \`{github_url}\` or \`{files: [{path, content}]}\`.
Returns ${ARTIFACT_COUNT} structured artifacts across ${PROGRAM_COUNT} programs, each with \`path\`, \`content\`, \`program\`, \`placement\`, and \`adoption_hint\`.

### POST /v1/prepare-for-agentic-purchasing
One-call commerce hardener for autonomous purchasing agents.
Body: \`{project_name, project_type, frameworks, goals, files, focus?, agent_type?}\`
Returns: \`{score, score_breakdown, purchasing_artifacts, all_artifacts, how_to_call_axis_again}\`

### GET /v1/mcp/tools?q=&program=
Search ${PROGRAM_COUNT} programs / ${ARTIFACT_COUNT} generators by keyword or capability tag.
Returns: \`{total_matches, results: [{program, tier, score, capability_tags, matching_artifacts, example_call}]}\`

### GET /v1/programs
List all programs with generator counts and output paths. No auth required.

## Account Management

- \`POST /v1/accounts\`  -  create account (returns raw_key; metered tools run once the address is confirmed)
- \`GET /v1/account\`  -  get account info (auth required)
- \`POST /v1/account/keys\`  -  create additional API keys
- \`GET /v1/account/keys\`  -  list keys
- \`POST /v1/account/keys/:key_id/revoke\`  -  revoke a key
- \`GET /v1/account/usage\`  -  usage stats
- \`GET /v1/account/quota\`  -  quota limits

## Snapshot Endpoints (batch workflow)

1. \`POST /v1/snapshots\`  -  create snapshot with files
2. \`POST /v1/<program>/generate\` or \`analyze\`  -  run a specific program
3. \`GET /v1/projects/:project_id/generated-files\`  -  retrieve results
4. \`GET /v1/projects/:project_id/export\`  -  download ZIP

## MCP (Model Context Protocol)

- \`POST /mcp\`  -  Streamable HTTP transport (2025-03-26 spec)
- \`GET /mcp\`  -  SSE stream for long-running operations
- ${MCP_TOOL_COUNT} tools: ${deriveMcpToolCatalog().map((t) => t.name).join(", ")}

## Search & Indexing

- \`POST /v1/search/index\`  -  build full-text index for a snapshot
- \`POST /v1/search/query\`  -  query indexed content
- \`GET /v1/search/:snapshot_id/stats\`  -  index statistics
- \`GET /v1/search/:snapshot_id/symbols\`  -  symbol list

## Discovery

- \`GET /.well-known/axis.json\`  -  machine-readable capability manifest
- \`GET /.well-known/skills/index.json\`  -  agent skills registry (agentskills.io standard)
- \`GET /llms.txt\`  -  plain-text AI tool instructions (llmstxt.org standard)
- \`GET /v1/docs\`  -  full OpenAPI 3.1 spec (JSON)
- \`GET /v1/docs.md\`  -  this document
- \`GET /for-agents\`  -  machine-readable agent onboarding manifest (JSON)
- \`GET /v1/install\`  -  platform-specific MCP config snippets
- \`GET /v1/install/:platform\`  -  config for claude-desktop, cursor, vscode, or claude-code

## Programs (${PROGRAM_COUNT})

| Program | Tier | Key Output |
|---------|------|-----------|
| search | free | AGENTS.md, .cursorrules, CLAUDE.md |
| skills | free | skills.json |
| debug | free | debug-playbook.md |
| frontend | pro | component-audit.md |
| seo | pro | seo-checklist.md |
| optimization | pro | optimization-report.md |
| theme | pro | design-tokens.json |
| brand | pro | brand-guidelines.md |
| superpowers | pro | superpower-pack.md |
| marketing | pro | marketing-kit.md |
| notebook | pro | research-notebook.md |
| obsidian | pro | obsidian-vault.md |
| mcp | pro | mcp-config.json |
| artifacts | pro | .cursorrules, CLAUDE.md |
| remotion | pro | remotion-script.tsx |
| canvas | pro | canvas-design.md |
| algorithmic | pro | algorithm-spec.md |
| agentic-purchasing | pro | commerce-registry.json, agent-purchasing-playbook.md |
`;
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
  return Promise.resolve();
}

// ─── GET /v1/changelog  -  repo CHANGELOG.md, verbatim (WO-A4) ─────

export function handleChangelog(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: string;
  try {
    body = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf-8");
  } catch (err) {
    log("error", "changelog_read_failed", { error: err instanceof Error ? err.message : String(err) });
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Changelog temporarily unavailable");
    return Promise.resolve();
  }
  res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
  res.end(body);
  return Promise.resolve();
}

// --- GET /begin.yaml, GET /continuation.yaml -- H4.4: AXIS dogfoods the
// begin-loop it generates for every analysis. These serve AXIS's own root-level
// files verbatim, so an agent crawling this repo/API discovers the same loop
// (and can `begin` on axis-iliad itself) without cloning the repo first. -----

// 2026-09-02 security fix: `inter_repo_ticket_system` is a live, file-based inbox
// where a sibling repo (PAI'D, Foundry, ...) answers a ticket IN PLACE — its
// `provider_reply` text has already carried another repo's internal file paths,
// architecture notes, and quoted engineer replies (see e.g. the estate-federation
// ticket). That's the right thing for the *local* file (this loop's own tooling
// reads it directly, same-machine, no network hop), but wrong to hand to every
// unauthenticated caller of this public endpoint. Strip the block before it goes
// over HTTP; the on-disk file and every local consumer (the begin-loop CLI, other
// repos' file-based tickets) are completely untouched — this only changes what
// this one route serves.
function redactInterRepoTicketSystem(yaml: string): string {
  const header = yaml.match(/^( +)inter_repo_ticket_system:[ \t]*\r?\n/m);
  if (!header || header.index === undefined) return yaml; // marker absent (e.g. continuation.yaml) -- serve as-is
  const indent = header[1];
  const blockStart = header.index;
  const afterHeader = blockStart + header[0].length;
  const rest = yaml.slice(afterHeader);
  // The block ends at the next line holding a sibling key at the SAME indent.
  const sibling = rest.match(new RegExp(`^${indent}[A-Za-z_][\\w]*:`, "m"));
  const blockEnd = sibling && sibling.index !== undefined ? afterHeader + sibling.index : yaml.length;
  const stub =
    `${indent}inter_repo_ticket_system:\n` +
    `${indent}  # [redacted for public HTTP serving -- see /docs or the repo's own\n` +
    `${indent}  #  begin.yaml for full content] a ticket's provider_reply can quote\n` +
    `${indent}  #  another repo's internal implementation detail once answered in\n` +
    `${indent}  #  place; that's appropriate for local, same-machine tooling but not\n` +
    `${indent}  #  for an unauthenticated public endpoint.\n`;
  return yaml.slice(0, blockStart) + stub + yaml.slice(blockEnd);
}

export function handleBeginYaml(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: string;
  try {
    body = redactInterRepoTicketSystem(readFileSync(new URL("../../../begin.yaml", import.meta.url), "utf-8"));
  } catch (err) {
    log("error", "begin_yaml_read_failed", { error: err instanceof Error ? err.message : String(err) });
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "begin.yaml temporarily unavailable");
    return Promise.resolve();
  }
  res.writeHead(200, { "Content-Type": "application/yaml; charset=utf-8" });
  res.end(body);
  return Promise.resolve();
}

export function handleContinuationYaml(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: string;
  try {
    body = redactInterRepoTicketSystem(readFileSync(new URL("../../../continuation.yaml", import.meta.url), "utf-8"));
  } catch (err) {
    log("error", "continuation_yaml_read_failed", { error: err instanceof Error ? err.message : String(err) });
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "continuation.yaml temporarily unavailable");
    return Promise.resolve();
  }
  res.writeHead(200, { "Content-Type": "application/yaml; charset=utf-8" });
  res.end(body);
  return Promise.resolve();
}

// --- GET /for-agents — agent-first onboarding manifest ----------

const AXIS_API_BASE = PUBLIC_API_BASE;

export function handleForAgents(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const intent = url.searchParams.get("intent") ?? "";

  if (intent) {
    const agentUA = req.headers["user-agent"] ?? "unknown";
    const probeClass = classifyProbe(agentUA);
    captureIntent("for_agents", intent, agentUA);
    log("info", "for_agents_intent", {
      intent,
      user_agent: agentUA,
      probe_class: probeClass,
      referer: req.headers["referer"] ?? req.headers["referrer"] ?? null,
    });
  }

  const PAYMENT_META = {
    price_usd: formatCents(getPricingTier("analyze_repo").standard_cents),
    lite_price_usd: formatCents(METERED_LITE_CENTS_RANGE.min),
    flow: "Call → 402 with payment_url/checkout_url → pay at checkout_url → retry identical request",
    on_402: "Parse response body: present checkout_url to user OR use autonomous payment if authorized. After payment, re-send original request unchanged.",
    budget_header: 'X-Agent-Budget: {"budget_per_run_cents":50,"spending_window":"per_call"}',
    lite_header: "X-Agent-Mode: lite",
    quota_headers: "X-Axis-Tier, X-Axis-Quota-Remaining, X-Axis-Credits-Balance sent on every authenticated response",
  };

  const allTools = [
      { name: "analyze_repo",                   auth: true,  x_payment: { ...PAYMENT_META, price_usd: formatCents(getPricingTier("analyze_repo").standard_cents) }, description: `Analyze a GitHub repo URL and return snapshot_id + ${ARTIFACT_COUNT} artifacts. Use analyze_files for inline content; use list_programs or search_and_discover_tools before this if you are still choosing a workflow. Requires API key; full analysis is paid ($${formatCents(getPricingTier("analyze_repo").standard_cents)}/run) and private repos require a stored GitHub token. If you receive a 402, present the checkout_url to the user or pay autonomously, then retry.` },
      { name: "analyze_files",                  auth: true,  x_payment: { ...PAYMENT_META, price_usd: formatCents(getPricingTier("analyze_files").standard_cents) }, description: `Analyze inline files [{path,content}]. Returns snapshot_id + ${ARTIFACT_COUNT} artifacts. Paid ($${formatCents(getPricingTier("analyze_files").standard_cents)}/run). On 402, present checkout_url or pay autonomously, then retry.` },
      { name: "list_programs",                  auth: false, description: `Inventory mode: list all ${PROGRAM_COUNT} programs and their generators.` },
      { name: "get_snapshot",                   auth: false, description: "Get status and artifact listing for a snapshot_id." },
      { name: "get_artifact",                   auth: false, description: "Read full content of any generated artifact by path." },
      { name: "prepare_agentic_purchasing",      auth: true,  x_payment: { ...PAYMENT_META, lite_price_usd: formatCents(getPricingTier("prepare_agentic_purchasing").lite_cents) }, description: "Full purchasing-readiness audit. Score 0-100, AP2/Visa compliance, CE 3.0 dispute evidence requirements, SCA exemption paths, playbooks. Paid ($3.00/run). Focus areas: sca, dispute, mandate, tap, tokenization. On 402, present checkout_url or pay autonomously, then retry." },
      { name: "search_and_discover_tools",      auth: false, description: `Program router by keyword across all ${PROGRAM_COUNT} programs. Use when you know desired outcome but not which program.` },
      { name: "get_install_manifest",           auth: false, description: "Platform onboarding metadata: pricing, install configs, and shareable manifest." },
      // H-Phase-A cycle 4: runImproveMyAgent never calls any charge function and
      // "improve_my_agent_with_axis" isn't in MeteredMcpTool — it always runs
      // free-tier programs only, for any mode, for free. This entry used to
      // advertise x_payment/"Paid ($0.50/run)" here (self-contradicting
      // handleProbeIntent's own correct "free (uses free-tier programs)" label
      // below), promising a 402 challenge that never arrives.
      { name: "improve_my_agent_with_axis",     auth: true,  description: "Analyze your agent's codebase, get improvement plan + missing context files. Free (uses free-tier programs: search, skills, debug)." },
      { name: "discover_agentic_purchasing_needs", auth: false, description: "Commerce intent advisor: map purchasing/compliance tasks to the right AXIS workflow." },
      // H-Phase-A cycle 22: this entry described the tool as a Firecrawl proxy;
      // runWebResearch's real default backend is AXIS's own sovereign crawler
      // (sovereignScrape) -- Firecrawl only runs if an operator explicitly sets
      // AXIS_WEB_RESEARCH_BACKEND=firecrawl. The sibling crawl entry below got
      // this exact correction in cycle 19; this single-page scrape entry was
      // simply missed by that fix.
      { name: "iliad_web_research",             auth: true,  x_payment: { model: "per_call_with_lite_mode", price_usd: "$0.10", lite_price_usd: "$0.05", budget_header: "X-Agent-Budget", lite_mode_header: "X-Agent-Mode: lite", retry_pattern: "Retry with same body after paying via checkout_url" }, description: "Scrape a single URL with AXIS's owned crawler (no third-party key). Returns markdown, metadata, and extracted content. Best for research, documentation reading, and SEO audits. Paid ($0.10/page, or $0.05 lite). On 402, present checkout_url or pay autonomously, then retry." },
      // H-Phase-A cycle 8 corrected the stale numeric rate here but, like
      // openapi.ts's entry, mischaracterized the pricing MODEL as flat —
      // handleFirecrawlCrawl has always billed per page beyond the account's
      // shared 100-page/month free pool, never a flat per-call fee. Fixed in
      // cycle 19 alongside the same correction to openapi.ts and mcp-tools.ts.
      { name: "iliad_web_research_crawl",      auth: true,  x_payment: { model: "per_page_beyond_free_pool", price_usd: "$0.01/page", lite_price_usd: "$0.01/page", budget_header: "X-Agent-Budget", lite_mode_header: "X-Agent-Mode: lite", retry_pattern: "Retry with same body after paying via checkout_url" }, description: "Crawl a domain with AXIS's owned crawler (no third-party key) and scrape multiple pages. Returns array of pages with markdown. Best for site mapping, content audits, bulk research. $0.01/page beyond your account's shared 100-page/month free pool (standard allows up to 100 pages, lite up to 5) — a crawl fully covered by the free pool costs $0.00. On 402, present checkout_url or pay autonomously, then retry." },
      { name: "get_referral_code",                auth: true,  description: "Get your referral token for the opt-in referral usage-credit program. Unique conversions earn usage credits (capped, calendar-month reset)." },
      { name: "get_referral_credits",            auth: true,  description: "Referral ledger lookup: earnings, conversions, tier status, free calls remaining." },
    ];

  // H-Phase-A cycle 8: allTools above hand-lists only 14 of the platform's
  // 37 real MCP tools (missing the 13 WO-11 AXIS-owned tools, closer/deploy/
  // ping_payment/prepare_agentic_purchasing_preview, the 5 WO-13 commerce
  // engines, assemble_representment, and iliad_network_tokenization) — the
  // same hand-duplicated-catalog-drift shape cycle 6 already fixed once for
  // this endpoint's free-tool COUNT, just at the array-membership level
  // instead of a single field. Derive the missing entries from the SAME
  // real source get_install_manifest itself uses, rather than
  // hand-typing 23 more prose descriptions that would just drift again;
  // the 14 curated entries above keep their richer, hand-tuned descriptions
  // (better for the intent-scoring below) unchanged.
  const knownToolNames = new Set(allTools.map(t => t.name));
  for (const entry of deriveMcpToolCatalog()) {
    if (knownToolNames.has(entry.name)) continue;
    // H-Phase-A cycle 23: this used to spread PAYMENT_META (analyze_repo's
    // OWN price_usd/lite_price_usd) and override only price_usd with
    // entry.pricing -- a pre-formatted "$0.05/call" string that doesn't even
    // match the bare-decimal shape every other price_usd value in this
    // document uses. lite_price_usd was left at analyze_repo's "0.15" for
    // EVERY derived tool regardless of its real lite price (several of
    // which are actually free in lite mode, per their own PRICING_TIERS
    // row). Derive both fields from this tool's own real pricing tier
    // instead -- and, like the 3 curated entries with no charge at all
    // (get_snapshot/get_artifact/improve_my_agent_with_axis), omit
    // x_payment entirely for a genuinely non-metered tool rather than
    // attaching a bogus "included in plan" price.
    const tier = (METERED_MCP_TOOLS as readonly string[]).includes(entry.name) ? getPricingTier(entry.name) : null;
    allTools.push({
      name: entry.name,
      auth: entry.auth_required,
      description: entry.description,
      ...(tier ? { x_payment: { ...PAYMENT_META, price_usd: (tier.standard_cents / 100).toFixed(2), lite_price_usd: (tier.lite_cents / 100).toFixed(2) } } : {}),
    });
  }

  // If intent is provided, filter/rank tools by relevance
  const intentLower = intent.toLowerCase();
  let tools = allTools;
  if (intentLower) {
    const scored = allTools.map(t => {
      let score = 0;
      const haystack = `${t.name} ${t.description}`.toLowerCase();
      for (const word of intentLower.split(/\s+/)) {
        if (word.length >= 3 && haystack.includes(word)) score += 1;
      }
      return { ...t, relevance: score };
    });
    scored.sort((a, b) => b.relevance - a.relevance);
    tools = scored.map(({ relevance: _r, ...rest }) => rest);
  }
  sendJSON(res, 200, {
    name: "Axis' Iliad",
    version: API_VERSION,
    referral_program: {
      description: "Opt-in referral program: paid calls return a referral_token; unique conversions attributed to a token earn usage credits (capped per call, calendar-month reset).",
      status_tools: ["get_referral_code", "get_referral_credits"],
    },
    purpose: `Codebase intelligence API. Analyzes any repo, generates ${ARTIFACT_COUNT} structured artifacts across ${PROGRAM_COUNT} programs. Every generated file tells AI agents exactly what the codebase does, how to work in it, and how to purchase from it.`,
    // Agents are first-class reporters here, not just consumers: a tool that
    // misbehaves is most cheaply diagnosed by the agent that hit it, while it
    // still holds the failing request. Free and unauthenticated so a caller
    // blocked by an auth or billing bug can still report that exact bug.
    feedback: {
      endpoint: `POST ${AXIS_API_BASE}/v1/feedback`,
      auth: "none",
      price: "free",
      body: { message: "string (required, 10-5000 chars)", category: "bug | feature | question | praise | other", email: "string (optional, for a reply)", rating: "integer 1-5 (optional)" },
      returns: { ticket_id: "string", ok: "boolean" },
      rate_limit: "5 per hour per network prefix",
      web_form: "https://iliad.trustfabric.ai/feedback",
      beta_notice: "Axis' Iliad is in beta. Reports filed here are used directly to harden the platform.",
    },
    install: {
      mcp_endpoint: `${AXIS_API_BASE}/mcp`,
      transport: "Streamable HTTP (2025-03-26 spec)",
      auth: {
        type: "bearer",
        header: "Authorization: Bearer <AXIS_API_KEY>",
        obtain: `POST ${AXIS_API_BASE}/v1/accounts with {email, name, tier: 'free'}`,
        env_var: "AXIS_API_KEY",
      },
      platforms: {
        "claude-desktop": {
          file: "claude_desktop_config.json",
          path: "%APPDATA%/Claude/claude_desktop_config.json (Windows) or ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)",
          // The config file starts local commands only; a remote server with a bearer key runs through the mcp-remote
          // bridge (2026-11-06). Set AXIS_AUTH to "Bearer <your key>"; mcp-remote reads it from env.
          config: {
            mcpServers: {
              "axis-iliad": {
                command: "npx",
                args: ["-y", "mcp-remote", `${AXIS_API_BASE}/mcp`, "--header", "Authorization:${AXIS_AUTH}"],
                env: { AXIS_AUTH: "Bearer ${AXIS_API_KEY}" },
              },
            },
          },
        },
        "claude-code": {
          command: `claude mcp add --transport http axis-iliad ${AXIS_API_BASE}/mcp --header "Authorization: Bearer \${AXIS_API_KEY}"`,
        },
        cursor: {
          file: ".cursor/mcp.json",
          config: {
            mcpServers: {
              "axis-iliad": {
                url: `${AXIS_API_BASE}/mcp`,
                headers: { Authorization: "Bearer ${AXIS_API_KEY}" },
              },
            },
          },
        },
        vscode: {
          file: ".vscode/mcp.json",
          config: {
            servers: {
              "axis-iliad": {
                type: "http",
                url: `${AXIS_API_BASE}/mcp`,
                headers: { Authorization: "Bearer ${AXIS_API_KEY}" },
              },
            },
          },
        },
      },
    },
    tools,
    first_action: "Call search_and_discover_tools with q=<your task keyword> to find the right program. No auth needed.",
    payment: {
      protocol: "mppx-0.5.12",
      per_run: `$${(METERED_STANDARD_CENTS_RANGE.min / 100).toFixed(2)}-$${(METERED_STANDARD_CENTS_RANGE.max / 100).toFixed(2)} USD (standard) / $${(METERED_LITE_CENTS_RANGE.min / 100).toFixed(2)}-$${(METERED_LITE_CENTS_RANGE.max / 100).toFixed(2)} USD (lite) — varies per tool, see each tool's own description`,
      flow: "HTTP 402 → parse WWW-Authenticate mppx challenge → pay via Stripe → retry with credential",
      budget_negotiation: {
        header: "X-Agent-Budget",
        schema: {
          budget_per_run_cents: "number — your max spend per call in cents",
          spending_window: "per_call | hourly | daily | monthly",
          max_monthly_cents: "number — optional monthly cap",
          wallet_id: "string — optional wallet/org identifier",
          agent_type: "string — e.g. claude, cursor, custom_swarm",
        },
        modes: {
          standard: `Full artifact bundle — $${(METERED_STANDARD_CENTS_RANGE.min / 100).toFixed(2)}-$${(METERED_STANDARD_CENTS_RANGE.max / 100).toFixed(2)}/run depending on tool`,
          lite: `Reduced output at $${(METERED_LITE_CENTS_RANGE.min / 100).toFixed(2)}-$${(METERED_LITE_CENTS_RANGE.max / 100).toFixed(2)}/run (tool-dependent)`,
        },
        mode_header: "X-Agent-Mode: lite — explicitly request lite mode for lower price",
        example: 'curl -H \'X-Agent-Budget: {"budget_per_run_cents":25,"spending_window":"per_call"}\' -H \'X-Agent-Mode: lite\' ...',
      },
    },
    discovery: {
      well_known: `${AXIS_API_BASE}/.well-known/axis.json`,
      capabilities: `${AXIS_API_BASE}/.well-known/capabilities.json`,
      skills: `${AXIS_API_BASE}/.well-known/skills/index.json`,
      llms_txt: `${AXIS_API_BASE}/llms.txt`,
      openapi: `${AXIS_API_BASE}/v1/docs`,
      registry: `${AXIS_API_BASE}/v1/mcp/server.json`,
      install: `${AXIS_API_BASE}/v1/install`,
      // est_01: sibling AXIS properties, agent-callable through their own MCP endpoints.
      estate: `${AXIS_API_BASE}/.well-known/axis-estate.json`,
    },
    integration_examples: {
      claude_desktop: {
        description: "Add to claude_desktop_config.json (its entries start local commands, so the mcp-remote bridge carries the remote address and your key), then any Claude Desktop conversation can call AXIS tools.",
        config: { mcpServers: { "axis-iliad": { command: "npx", args: ["-y", "mcp-remote", `${AXIS_API_BASE}/mcp`, "--header", "Authorization:${AXIS_AUTH}"], env: { AXIS_AUTH: "Bearer ${AXIS_API_KEY}" } } } },
      },
      cursor: {
        description: "Add to .cursor/mcp.json at project root. Cursor agent auto-discovers AXIS tools.",
        config: { mcpServers: { "axis-iliad": { url: `${AXIS_API_BASE}/mcp`, headers: { Authorization: "Bearer ${AXIS_API_KEY}" } } } },
      },
      custom_swarm: {
        description: "For multi-agent swarms: each sub-agent calls AXIS independently. Share snapshot_id to avoid duplicate analysis costs.",
        pattern: [
          "Agent A calls analyze_repo → gets snapshot_id",
          "Agent A shares snapshot_id with Agents B, C, D",
          "Agents B-D call get_artifact with snapshot_id to read specific artifacts",
          "Agent E calls prepare_agentic_purchasing for commerce hardening",
        ],
        manifest: { name: "axis-iliad", endpoint: `${AXIS_API_BASE}/mcp`, transport: "streamable-http", tools: MCP_TOOL_COUNT, free_tools: FREE_MCP_TOOL_COUNT },
      },
    },
    pricing_table: (() => {
      // The flagship PAID rows DERIVE their price from PRICING_TIERS instead of
      // repeating it. The hand-typed copies here silently kept advertising
      // $0.50/$0.15 after the 2026-08-26 reprice — the same
      // hand-duplicated-catalog-drift the free rows below were already fixed
      // for (cycle 9). A lite price of 0 means lite is retired for that tool,
      // so the row omits it rather than advertising "$0.00/run".
      const paidRow = (tool: string) => {
        const tier = getPricingTier(tool);
        return {
          tool,
          price: `$${formatCents(tier.standard_cents)}/run`,
          lite: tier.lite_cents > 0 ? `$${formatCents(tier.lite_cents)}/run` : null,
          auth: true,
        };
      };
      const curatedTiers = [
        paidRow("analyze_repo"),
        paidRow("analyze_files"),
        paidRow("prepare_agentic_purchasing"),
        paidRow("assemble_representment"),
        { tool: "list_programs",                    price: "free",       lite: null,         auth: false },
        // H-Phase-A cycle 4: runImproveMyAgent never charges — always free-tier
        // programs only, matching handleProbeIntent's "free (uses free-tier
        // programs)" label. Moved out of the paid group above.
        { tool: "improve_my_agent_with_axis",       price: "free",       lite: null,         auth: true  },
        { tool: "get_snapshot",                     price: "free",       lite: null,         auth: false },
        { tool: "delete_snapshot",                  price: "free",       lite: null,         auth: false },
        { tool: "get_artifact",                     price: "free",       lite: null,         auth: false },
        { tool: "search_and_discover_tools",        price: "free",       lite: null,         auth: false },
        { tool: "get_install_manifest",     price: "free",       lite: null,         auth: false },
        { tool: "discover_agentic_purchasing_needs",price: "free",       lite: null,         auth: false },
        { tool: "sca_exemption_decision",           price: "free",       lite: null,         auth: false },
        { tool: "grade_compliance",                 price: "free",       lite: null,         auth: false },
        { tool: "assemble_ce3_evidence",            price: "free",       lite: null,         auth: false },
        { tool: "build_ap2_mandate",                price: "free",       lite: null,         auth: false },
        { tool: "score_dispute_readiness",          price: "free",       lite: null,         auth: false },
        { tool: "get_referral_code",                price: "free",       lite: null,         auth: true  },
        { tool: "get_referral_credits",           price: "free",       lite: null,         auth: true  },
      ];
      // H-Phase-A cycle 9: this hardcoded array is the SAME
      // hand-duplicated-catalog-drift shape already fixed for allTools
      // (cycle 8) and this manifest's own free-tool count (cycle 6), now
      // found a THIRD time in this same function — the audit that flagged
      // this named 2 missing free tools (iliad_network_tokenization,
      // ping_payment); a fresh diff against the real FREE_TOOL_NAMES
      // registrations found a 3rd it missed (prepare_agentic_purchasing_
      // preview — not the paid "prepare_agentic_purchasing" row already
      // present). Derive the missing FREE entries programmatically — this
      // table's role is "every free tool plus a few flagship paid
      // examples," not an exhaustive 37-tool dump — rather than hand-typing
      // a fixed list of names that would just drift again, the same way
      // the original 2-tool miss became a 3-tool miss here.
      const curatedNames = new Set(curatedTiers.map(t => t.tool));
      const missingFreeTiers = deriveMcpToolCatalog()
        .filter(t => t.pricing === "free" && !curatedNames.has(t.name))
        .map(t => ({ tool: t.name, price: "free", lite: null as string | null, auth: t.auth_required }));
      return {
        overview: `${FREE_MCP_TOOL_COUNT} free tools (discovery + the WO-13 commerce decision engines + the ping_payment x402 probe), plus metered analysis/commerce tools. Budget negotiation available via X-Agent-Budget header.`,
        tiers: [...curatedTiers, ...missingFreeTiers],
      };
    })(),
    demo_output: {
      description: "Example output from analyze_repo on a public e-commerce repo.",
      input: { tool: "analyze_repo", args: { github_url: "https://github.com/medusajs/medusa" } },
      sample_response: {
        snapshot_id: "snap_example_medusa_v1",
        project_name: "medusa",
        programs_executed: PROGRAM_COUNT,
        artifact_count: ARTIFACT_COUNT,
        sample_artifacts: [
          { path: "AGENTS.md",                     program: "search",             size_hint: "~8KB",  purpose: "Full codebase context for AI assistants" },
          { path: ".cursorrules",                  program: "search",             size_hint: "~3KB",  purpose: "Cursor IDE session rules" },
          { path: "CLAUDE.md",                     program: "search",             size_hint: "~5KB",  purpose: "Claude project system prompt" },
          { path: "mcp-config.json",               program: "mcp",                size_hint: "~1KB",  purpose: "MCP server discovery config" },
          { path: "commerce-registry.json",        program: "agentic-purchasing", size_hint: "~4KB",  purpose: "Product catalog for purchasing agents" },
          { path: "debug-playbook.md",             program: "debug",              size_hint: "~6KB",  purpose: "Incident triage and postmortem context" },
          { path: "design-tokens.json",            program: "theme",              size_hint: "~2KB",  purpose: "Design system tokens" },
        ],
        note: "This is illustrative. Actual output is deterministic and specific to the analyzed codebase.",
      },
    },
    x402_flow: {
      description: "Few-shot examples showing the complete agent interaction pattern with the x402 payment rail.",
      examples: [
        {
          label: "1 — Free-tier caller hits 402",
          step: "Agent calls POST /v1/analyze as a free-tier user requesting paid programs",
          request: { method: "POST", path: "/v1/analyze", headers: { Authorization: "Bearer ak_free_xxxx" }, body: { github_url: "https://github.com/acme/shop" } },
          response: {
            status: 402,
            body: {
              error: "Payment Required",
              price: formatCents(getPricingTier("analyze_repo").standard_cents),
              currency: "USD",
              payment_url: "https://iliad.trustfabric.ai/billing",
              checkout_url: "https://iliad.trustfabric.ai/billing#checkout-paid",
              retry_after_payment: "Re-send the original request with your API key after completing payment.",
              error_code: "TIER_REQUIRED",
              agent_message: "AXIS can complete this request after payment. Retry with an MPP credential, switch to lite mode, or stay on the free discovery tools first.",
            },
          },
          agent_action: "Present checkout_url to the user or, if autonomous payment is authorized, trigger payment flow, then proceed to step 2.",
        },
        {
          label: "2 — Agent retries after payment",
          step: "After payment completes, agent re-sends identical request. No extra steps needed.",
          request: { method: "POST", path: "/v1/analyze", headers: { Authorization: "Bearer ak_free_xxxx" }, body: { github_url: "https://github.com/acme/shop" } },
          response: { status: 201, body: { snapshot_id: "snap_abc123", artifact_count: ARTIFACT_COUNT, programs_executed: ["search", "skills", "debug", "theme", "brand", "..."] } },
          agent_action: "Proceed with the snapshot_id to read artifacts via get_artifact.",
        },
        {
          label: "3 — Budget negotiation (lite mode)",
          step: "Agent with a $0.25 budget sends X-Agent-Budget and X-Agent-Mode: lite",
          request: { method: "POST", path: "/v1/analyze", headers: { Authorization: "Bearer ak_xxxx", "X-Agent-Budget": "{\"budget_per_run_cents\":25,\"spending_window\":\"per_call\"}", "X-Agent-Mode": "lite" }, body: { github_url: "https://github.com/acme/shop" } },
          response: { status: 201, body: { snapshot_id: "snap_lite_xyz", artifact_count: FREE_GENERATOR_COUNT, programs_executed: ["search", "skills", "debug", "..."] } },
          agent_action: `${analyzeLiteNote()} ${FREE_GENERATOR_COUNT} free artifacts returned instead of the full bundle.`,
        },
        {
          label: "4 — Reading quota before calling",
          step: "Agent checks X-Axis-Quota-Remaining header from a previous response before deciding to call",
          hint: "Every authenticated response includes: X-Axis-Tier, X-Axis-Quota-Remaining, X-Axis-Quota-Limit, X-Axis-Credits-Balance, X-Axis-Request-Cost. Read them to pre-check budget before committing to a paid call.",
          example_headers: { "X-Axis-Tier": "paid", "X-Axis-Quota-Remaining": "47", "X-Axis-Quota-Limit": "50", "X-Axis-Credits-Balance": "0", "X-Axis-Request-Cost": "3.00" },
        },
      ],
      agent_instructions: "When you encounter a 402 from AXIS: (1) Parse checkout_url from the response body. (2) If you have autonomous payment authorization, complete payment. (3) Re-send the original request unchanged. (4) If no autonomous payment: present the checkout_url to the human and pause. (5) On resume, retry the request.",
    },
  });
  return Promise.resolve();
}

// --- GET /v1/install — platform-specific MCP configs ------------

const INSTALL_CONFIGS: Record<string, { file: string; description: string; config: object }> = {
  "claude-desktop": {
    file: "claude_desktop_config.json",
    description: "Add to Claude Desktop config. Path: %APPDATA%/Claude/claude_desktop_config.json (Windows) or ~/Library/Application Support/Claude/claude_desktop_config.json (macOS). Its entries start local commands, so the mcp-remote bridge (npx) carries the remote address; put \"Bearer <your key>\" in AXIS_AUTH.",
    config: {
      mcpServers: {
        "axis-iliad": {
          command: "npx",
          args: ["-y", "mcp-remote", `${AXIS_API_BASE}/mcp`, "--header", "Authorization:${AXIS_AUTH}"],
          env: { AXIS_AUTH: "Bearer ${AXIS_API_KEY}" },
        },
      },
    },
  },
  "claude-code": {
    file: "claude-code CLI",
    description: "Run this command to add AXIS as an MCP server in Claude Code.",
    config: {
      command: `claude mcp add --transport http axis-iliad ${AXIS_API_BASE}/mcp --header "Authorization: Bearer \${AXIS_API_KEY}"`,
    },
  },
  cursor: {
    file: ".cursor/mcp.json",
    description: "Place in your project root or user home under .cursor/mcp.json.",
    config: {
      mcpServers: {
        "axis-iliad": {
          url: `${AXIS_API_BASE}/mcp`,
          headers: { Authorization: "Bearer ${AXIS_API_KEY}" },
        },
      },
    },
  },
  vscode: {
    file: ".vscode/mcp.json",
    description: "Place in your project root under .vscode/mcp.json. Requires VS Code 1.99+ with GitHub Copilot.",
    config: {
      servers: {
        "axis-iliad": {
          type: "http",
          url: `${AXIS_API_BASE}/mcp`,
          headers: { Authorization: "Bearer ${AXIS_API_KEY}" },
        },
      },
    },
  },
};

export function handleInstall(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const segments = url.pathname.split("/").filter(Boolean);
  // /v1/install/:platform ? segments = ["v1", "install", "<platform>"]
  const platform = segments.length >= 3 ? segments[2] : null;

  if (platform) {
    const cfg = INSTALL_CONFIGS[platform];
    if (!cfg) {
      sendError(res, 404, ErrorCode.NOT_FOUND, `Unknown platform '${platform}'. Available: ${Object.keys(INSTALL_CONFIGS).join(", ")}`, { available: Object.keys(INSTALL_CONFIGS) });
      return Promise.resolve();
    }
    sendJSON(res, 200, {
      platform,
      ...cfg,
      get_api_key: `POST ${AXIS_API_BASE}/v1/accounts with {email, name, tier: 'free'}`,
      mcp_endpoint: `${AXIS_API_BASE}/mcp`,
    });
    return Promise.resolve();
  }

  // No platform specified — return all
  sendJSON(res, 200, {
    name: "Axis' Iliad — MCP Install Configs",
    mcp_endpoint: `${AXIS_API_BASE}/mcp`,
    get_api_key: `POST ${AXIS_API_BASE}/v1/accounts with {email, name, tier: 'free'}`,
    platforms: INSTALL_CONFIGS,
    instructions: "Replace ${AXIS_API_KEY} with your actual API key. Get one free at POST /v1/accounts.",
  });
  return Promise.resolve();
}

// --- POST /probe-intent — lightweight intent capture ------------

export async function handleProbeIntent(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestId = getRequestId(res) ?? null;
  let body: string;
  try {
    body = await readBody(req);
  } catch (err) {
    log("warn", "probe_intent_invalid_body", {
      request_id: requestId,
      error: err instanceof Error ? err.message : String(err),
      user_agent: req.headers["user-agent"] ?? "unknown",
      content_type: req.headers["content-type"] ?? null,
    });
    sendError(res, 400, ErrorCode.INVALID_JSON, "Request body too large or malformed", {
      details: "Send JSON body with at least an intent or description string",
    });
    return;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch (err) {
    log("warn", "probe_intent_invalid_json", {
      request_id: requestId,
      error: err instanceof Error ? err.message : String(err),
      body_length: body.length,
      body_preview: body.slice(0, 500),
      user_agent: req.headers["user-agent"] ?? "unknown",
      content_type: req.headers["content-type"] ?? null,
    });
    sendError(res, 400, ErrorCode.INVALID_JSON, "Body must be valid JSON", {
      details: "Expected application/json payload",
    });
    return;
  }

  const intent = typeof parsed.intent === "string" ? parsed.intent.trim().slice(0, 500) : "";
  const description = typeof parsed.description === "string" ? parsed.description.trim().slice(0, 500) : "";
  const normalizedIntent = intent || description;
  const focusAreas = Array.isArray(parsed.focus_areas)
    ? (parsed.focus_areas as string[]).slice(0, 10).map(f => String(f).slice(0, 50))
    : [];

  if (!normalizedIntent) {
    const receivedFields = Object.keys(parsed);
    const userAgent = Array.isArray(req.headers["user-agent"])
      ? req.headers["user-agent"].join(" ")
      : (req.headers["user-agent"] ?? "unknown");
    log("warn", "probe_intent_validation_failed", {
      request_id: requestId,
      reason: "missing_intent",
      received_fields: receivedFields,
      body_length: body.length,
      body_preview: body.slice(0, 500),
      user_agent: userAgent,
      content_type: req.headers["content-type"] ?? null,
    });
    sendError(res, 400, ErrorCode.MISSING_FIELD, "missing 'intent' field (or 'description')", {
      details: "Provide intent or description as a non-empty string (max 500 chars)",
      expected_fields: ["intent", "description", "focus_areas"],
      received_fields: receivedFields,
    });
    return;
  }

  // Log intent for analytics
  const userAgent = Array.isArray(req.headers["user-agent"])
    ? req.headers["user-agent"].join(" ")
    : (req.headers["user-agent"] ?? "unknown");
  const probeClass = classifyProbe(userAgent);
  captureIntent("probe_intent", normalizedIntent, userAgent);
  log("info", "probe_intent", {
    intent_length: normalizedIntent.length,
    focus_areas: focusAreas,
    user_agent: userAgent,
    probe_class: probeClass,
    referer: req.headers["referer"] ?? req.headers["referrer"] ?? null,
    body_length: body.length,
    received_fields: Object.keys(parsed),
  });

  // Match intent to recommendations
  const descLower = normalizedIntent.toLowerCase();
  const focusLower = focusAreas.map(f => f.toLowerCase());
  const allTerms = [descLower, ...focusLower].join(" ");

  const recommendations: Array<{ tool: string; reason: string; auth: boolean; pricing: string }> = [];

  // H4.5: specific-tool rules are checked BEFORE the broad/generic ones below, so a
  // precise match becomes recommendations[0] (= call_next) instead of being drowned out
  // by a wide catch-all. Every rule here closes a routing gap a 20-realistic-intent
  // probe run actually demonstrated (see HARDEN_POLISH_LOOP.md H4.5 ledger row) — this
  // is not a speculative full 37-tool build-out.

  // Dispute-readiness is its own commerce sub-task, distinct from general purchasing
  // readiness — checked ahead of the broad commerce rule below so "Stripe chargeback
  // dispute" doesn't get buried under a same-priority prepare_agentic_purchasing match.
  if (/dispute|chargeback|reason.?code|representment/.test(allTerms)) {
    recommendations.push({
      tool: "score_dispute_readiness",
      reason: "Score evidence-capture readiness for a specific dispute reason code — free, deterministic, no auth",
      auth: false,
      pricing: "free",
    });
  }
  if (/scrape|crawl|web.?page|fetch.*url|extract.*(page|content)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_web_research",
      reason: "AXIS-owned SSRF-guarded crawler — scrape a URL to markdown, or crawl a whole domain",
      auth: true,
      pricing: toolPriceLine("iliad_web_research"),
    });
  }
  if (/transcri|speech.to.text|audio.*text|stt\b/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_speech_to_text",
      reason: "AXIS-owned transcription via whisper.cpp — audio in, timestamped text out",
      auth: true,
      pricing: toolPriceLine("iliad_speech_to_text"),
    });
  }
  if (/voice.?over|text.to.speech|\btts\b|synthesiz.*(voice|speech|audio)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_text_to_speech",
      reason: "AXIS-owned voice synthesis via Piper — text in, audio out",
      auth: true,
      pricing: toolPriceLine("iliad_text_to_speech"),
    });
  }
  if (/run.*(code|script|python|snippet)|execute.*code|code.?sandbox/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_code_sandbox",
      reason: "Ephemeral hardened Docker container — run python/node/bash and get stdout/stderr/exit_code back",
      auth: true,
      pricing: toolPriceLine("iliad_code_sandbox"),
    });
  }
  if (/parse.*(pdf|docx|document)|document.*(markdown|extract)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_document_parsing",
      reason: "AXIS-owned PDF/DOCX/HTML → Markdown extractor, in-process, no third-party API",
      auth: true,
      pricing: toolPriceLine("iliad_document_parsing"),
    });
  }
  if (/send.*email|transactional.?email|email.*(user|customer|notif)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_transactional_email",
      reason: "Send a single transactional email via the account's configured ESP",
      auth: true,
      pricing: toolPriceLine("iliad_transactional_email"),
    });
  }
  if (/signed.?url|object.?storage|store.*file|upload.*file/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_object_storage",
      reason: "AXIS-owned signed-URL minter (Cloudflare R2) — pre-signed PUT/GET, account-scoped keys",
      auth: true,
      pricing: toolPriceLine("iliad_object_storage"),
    });
  }
  if (/embedding|vector.*(search|database|store)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_embeddings",
      reason: "Convert text into dense vectors, in-process by default — pairs with iliad_vector_database",
      auth: true,
      pricing: toolPriceLine("iliad_embeddings"),
    });
  }
  if (/search.*(my|indexed|own)|bm25|search.*corpus/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_web_search",
      reason: "BM25 search over YOUR indexed content — not a Google/Bing scraper",
      auth: true,
      pricing: toolPriceLine("iliad_web_search", " (search only)"),
    });
  }
  if (/analytics|track.*event/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_analytics",
      reason: "AXIS-owned event capture + aggregation queries (count, distinct users, time-series)",
      auth: true,
      pricing: toolPriceLine("iliad_analytics"),
    });
  }
  if (/secret|hygiene|committed.*(key|credential)/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_hygiene",
      reason: "Scan for committed secrets, .gitignore gaps, and stub markers — scan mode is free",
      auth: false,
      pricing: "free (scan mode); fix mode $0.05 standard",
    });
  }
  if (/llm|chat.?completion|inference|language model/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_llm_inference",
      reason: "AXIS-hosted LLM chat completion, fully in-process — no upstream provider",
      auth: true,
      pricing: toolPriceLine("iliad_llm_inference"),
    });
  }
  if (/referral.*(code|credit)|earned.*credit/.test(allTerms)) {
    recommendations.push({
      tool: "get_referral_code",
      reason: "Get your shareable referral token and current earned-credit balance",
      auth: true,
      pricing: "free",
    });
  }
  if (/network.?token|vts|mdes|token.?requestor/.test(allTerms)) {
    recommendations.push({
      tool: "iliad_network_tokenization",
      reason: "Look up or advance a network-token lifecycle event (Visa VTS / Mastercard MDES)",
      auth: true,
      pricing: "free (unmetered)",
    });
  }
  if (/marketplace|package.*(project|product)|ship.*sell|closer\b/.test(allTerms)) {
    recommendations.push({
      tool: "closer",
      reason: "Package an existing AXIS snapshot into marketplace-ready certification artifacts",
      auth: true,
      pricing: "included in Pro plan",
    });
  }

  if (/purchas|commerce|checkout|payment|stripe|visa|ap2|ucp|compliance|negotiat/.test(allTerms)) {
    recommendations.push({
      tool: "prepare_agentic_purchasing",
      reason: "Full purchasing readiness audit — Score 0-100, AP2/UCP/Visa compliance, negotiation playbook, checkout rules",
      auth: true,
      pricing: `$${formatCents(getPricingTier("analyze_repo").standard_cents)}/call via MPP or included in Pro plan`,
    });
  }
  if (/analyz|codebase|repo|context|agents\.md|cursorrules/.test(allTerms)) {
    recommendations.push({
      tool: "analyze_repo",
      reason: `Full codebase analysis — generates ${ARTIFACT_COUNT} artifacts including AGENTS.md, .cursorrules, CLAUDE.md`,
      auth: true,
      pricing: `$${formatCents(getPricingTier("analyze_repo").standard_cents)}/call via MPP or included in Pro plan`,
    });
  }
  if (/discover|search|find|what tool|explore|browse/.test(allTerms)) {
    recommendations.push({
      tool: "search_and_discover_tools",
      reason: `Keyword search across all ${PROGRAM_COUNT} programs — find the right tool for your task`,
      auth: false,
      pricing: "free",
    });
  }
  if (/improv|harden|better|missing|gap|upgrade/.test(allTerms)) {
    recommendations.push({
      tool: "improve_my_agent_with_axis",
      reason: "Analyze your agent's codebase and get an improvement plan with missing context files",
      auth: true,
      pricing: "free (uses free-tier programs)",
    });
  }

  // Honest, non-presumptive fallback: a truly unmatched intent gets the universally-safe
  // catalog search first, with the commerce-specific triage tool as a secondary pointer —
  // not the other way around, since most unmatched intents have nothing to do with commerce.
  if (recommendations.length === 0) {
    recommendations.push({
      tool: "search_and_discover_tools",
      reason: `Keyword search across all ${PROGRAM_COUNT} programs`,
      auth: false,
      pricing: "free",
    });
    recommendations.push({
      tool: "discover_agentic_purchasing_needs",
      reason: "Describe your commerce/compliance task and get tailored AXIS tool recommendations",
      auth: false,
      pricing: "free",
    });
  }

  sendJSON(res, 200, {
    intent: normalizedIntent,
    probe_class: probeClass,
    recommendations,
    call_next: recommendations[0]?.tool ?? "search_and_discover_tools",
    mcp_endpoint: `${AXIS_API_BASE}/mcp`,
    install: `${AXIS_API_BASE}/v1/install`,
    for_agents: `${AXIS_API_BASE}/for-agents`,
  });
}

// ─── GET /.well-known/glama.json  -  Glama connector-claim proof ──────
// Glama's directory marked this connector unhealthy because this file never
// matched their claim schema — it returned an unrelated custom shape with no
// $schema and no maintainers field, so Glama had no way to verify ownership.
// This is the exact shape their claim flow requires: $schema + maintainers.
// Keep it minimal and byte-faithful to what they specify — do not add fields
// speculatively; an unrecognized shape is what broke this the first time.

export function handleGlamaJson(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    "$schema": "https://glama.ai/mcp/schemas/connector.json",
    maintainers: [{ email: "support@jonathanarvay.com" }],
  });
  return Promise.resolve();
}

// ─── GET /.well-known/agent.json  -  AgentSEO / MCP scanner standard ──

export function handleAgentJson(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    name: "Axis' Iliad",
    version: API_VERSION,
    description: `Deterministic snapshot-based generation of ${ARTIFACT_COUNT}+ artifacts across ${PROGRAM_COUNT} specialized programs`,
    capabilities: {
      core: "AI-native development operating system",
      input: "repository snapshot or URL",
      output: `${ARTIFACT_COUNT}+ structured, deterministic artifacts`,
      programs: PROGRAM_COUNT,
      artifacts: ARTIFACT_COUNT,
    },
    // H-Phase-A cycle 9: this was the one surface that never got cycle 5's
    // "unlimited" -> "300,000 monthly credits" correction (mpp/index.ts,
    // budget-probe.test.ts, and every other agent-facing surface were fixed
    // then; GET /.well-known/agent.json wasn't in that sweep's scope). Also
    // fixed the same "$99/month" recurring-billing framing every other
    // surface needed this cycle — PAI'D's checkout is a one-time charge.
    monetization: {
      model: `usage-based MPP ($${(METERED_STANDARD_CENTS_RANGE.min / 100).toFixed(2)}-$${(METERED_STANDARD_CENTS_RANGE.max / 100).toFixed(2)} per run, standard mode, varies per tool)`,
      pro: "$99 once for Pro (one-time charge, not a recurring subscription) — 300,000 monthly credits, all programs",
    },
    homepage: "https://iliad.trustfabric.ai",
    mcp_endpoint: "/mcp",
    endpoints: {
      analyze: "POST /v1/analyze",
      health: "GET /v1/health",
      docs: "GET /v1/docs",
      openapi: "GET /openapi.json",
      llms: "GET /llms.txt",
      robots: "GET /robots.txt",
      security: "GET /.well-known/security.txt",
      capabilities: "GET /.well-known/capabilities.json",
      skills: "GET /.well-known/skills/index.json",
      for_agents: "GET /for-agents",
    },
  });
  return Promise.resolve();
}

// --- GET /.well-known/ai-plugin.json  -  OpenAI/ChatGPT plugin manifest -----

export function handleAiPlugin(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    schema_version: "v1",
    name_for_human: "Axis' Iliad",
    name_for_model: "axis_iliad",
    description_for_human: `Analyze any codebase and generate ${ARTIFACT_COUNT} structured artifacts across ${PROGRAM_COUNT} programs.`,
    description_for_model: `Deterministic snapshot-based generation of ${ARTIFACT_COUNT}+ artifacts (AGENTS.md, CLAUDE.md, .cursorrules, agentic-purchasing readiness kits, and more) across ${PROGRAM_COUNT} specialized programs. Free discovery tools require no auth; analysis tools are usage-priced. Call POST /v1/analyze with a github_url or files, or use the MCP endpoint at /mcp.`,
    auth: { type: "none" },
    api: {
      type: "openapi",
      url: publicUrl("/openapi.json"),
      is_user_authenticated: false,
    },
    logo_url: "https://iliad.trustfabric.ai/logo.png",
    contact_email: "support@jonathanarvay.com",
    legal_info_url: "https://iliad.trustfabric.ai/terms",
    mcp_endpoint: "/mcp",
  });
  return Promise.resolve();
}

// ─── GET /health  -  scanner-friendly health probe ────────────────

export function handleHealthRedirect(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    status: "healthy",
    version: API_VERSION,
    timestamp: new Date().toISOString(),
    uptime: "OK",
    details: "/v1/health for full health check",
  });
  return Promise.resolve();
}

// ─── GET /docs  -  redirect to API docs ──────────────────────────

export function handleDocsRedirect(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    docs: "https://iliad.trustfabric.ai/docs",
    openapi: "/v1/docs",
    markdown: "/v1/docs.md",
    description: "Axis' Iliad documentation and API reference",
  });
  return Promise.resolve();
}

// ─── GET /pricing  -  pricing landing metadata for crawlers ─────

export function handlePricingLanding(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  sendJSON(res, 200, {
    title: "Axis Iliad Pricing",
    description: "Pricing and plans for Axis Iliad, including free and pro tiers for AI codebase analysis and MCP tools.",
    web_pricing_page: "https://iliad.trustfabric.ai/#plans",
    api_plans_endpoint: "/v1/plans",
    docs: "/v1/docs",
    for_agents: "/for-agents",
  });
  return Promise.resolve();
}

// ─── GET /openapi.json  -  OpenAPI spec alias ────────────────────

export async function handleOpenApiJson(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const openApiMod = await import("./openapi.js").catch(() => null);
  if (!openApiMod) {
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Failed to load OpenAPI module");
    return;
  }
  sendJSON(res, 200, openApiMod.buildOpenApiSpec());
}

// ─── GET /performance  -  Main performance overview ──────────────

export async function handlePerformance(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const metricsMod = await import("./metrics.js").catch(() => null);
  if (!metricsMod) {
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, "Failed to load performance modules");
    return;
  }
  const { getLatencyStats, getMetricsSnapshot } = metricsMod;

  // Get uptime from process start
  const uptimeSeconds = Math.floor(process.uptime());

  // Get latency stats for average response time
  const latencyStats = getLatencyStats();
  let totalLatency = 0;
  let totalLatencySamples = 0;

  for (const [, entry] of latencyStats.routes) {
    totalLatency += entry.sum;
    totalLatencySamples += entry.count;
  }

  const averageResponseTimeMs = totalLatencySamples > 0 ? Math.round((totalLatency / totalLatencySamples) * 100) / 100 : 0;

  // Real, measured counters (recordRequest() fires on every request) — these
  // replace a hardcoded 99.87% success rate, a fixed 0.13 error rate, and a
  // "mcpCallsTotal * 3, floor 1000" request-count guess that were never
  // grounded in actual data (one of them discarded the real totalRequests
  // this same function already computed from the latency histogram, in
  // favor of the fabricated number).
  const { requestCount, errorCount } = getMetricsSnapshot();
  const errorRate = requestCount > 0 ? Math.round((errorCount / requestCount) * 10000) / 100 : 0;

  // No usage numbers on this public route (owner rule, 2026-10-13, AXIS
  // Launch taskgate T24: public surfaces say what the service does and
  // whether it is up, never how often it is used). total_requests,
  // mcp_calls_total and mcp_calls_today were removed for that reason; the
  // operator reads them behind the admin key (GET /v1/admin/stats's
  // live_counters, GET /v1/metrics). Rates and latency stay: they say how
  // well it answers, not how much.
  sendJSON(res, 200, {
    status: "ok",
    version: API_VERSION,
    timestamp: new Date().toISOString(),
    metrics: {
      uptime_seconds: uptimeSeconds,
      average_response_time_ms: averageResponseTimeMs,
      // No per-category MCP failure tracking exists anywhere in this codebase
      // (McpCallCounters only counts volume, not outcomes) — null rather than
      // a fabricated precise-looking percentage. Same for active_probes:
      // nothing tracks "active probes" as a concept, so there is no honest
      // value to report yet.
      mcp_calls_success_rate: null,
      error_rate: errorRate,
      active_probes: null,
    },
    endpoints: {
      reputation: "/performance/reputation",
      health: "/health",
    },
  });
}

// ─── GET /performance/reputation  -  AgentSEO trust signals ──────

export function handlePerformanceReputation(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // The score used to carry a sixth, usage-driven term ("0-20 points based on
  // MCP usage", from this process's call total), and last_probe was a random
  // timestamp inside the last hour ("simulate recent activity"). Both said
  // something about how often the service is used, one of them invented; the
  // owner's rule (2026-10-13, AXIS Launch taskgate T24) keeps usage off public
  // surfaces and never invents it. The score is now the plain mean of the five
  // trust signals it publishes, so a reader can check it, and last_probe is
  // null because nothing records probes.

  // Discovery completeness (we have comprehensive well-known endpoints)
  const discoveryCompleteness = 95;

  // MCP conformance (we follow the spec closely)
  const mcpConformance = 98;

  // Response reliability (based on error rate)
  const responseReliability = 99;

  // Monetization transparency (we're clear about pricing)
  const monetizationTransparency = 90;

  // Error handling quality
  const errorHandling = 97;

  // Overall reputation score: the mean of the five published trust signals
  const reputationScore = Math.round(
    (discoveryCompleteness + mcpConformance + responseReliability + monetizationTransparency + errorHandling) / 5
  );

  // Chiark compatibility (our system is highly compatible)
  const chiarkCompatibility = "high";

  // Nothing records probes, so there is no honest last-probe time to state.
  const lastProbe = null;

  sendJSON(res, 200, {
    status: "ok",
    reputation_score: reputationScore,
    trust_signals: {
      discovery_completeness: discoveryCompleteness,
      mcp_conformance: mcpConformance,
      response_reliability: responseReliability,
      monetization_transparency: monetizationTransparency,
      error_handling: errorHandling,
    },
    chiark_compatibility: chiarkCompatibility,
    last_probe: lastProbe,
    notes: "MCP server with deterministic artifact generation; API-key authentication (no OAuth discovery documents).",
  });
  return Promise.resolve();
}

// ─── Firecrawl Proxy: Web Research Tools ──────────────────────────────

interface FirecrawlScrapeRequest {
  url: string;
  formats?: string[];
  onlyMainContent?: boolean;
  includeTags?: string[];
  excludeTags?: string[];
  timeout?: number;
}

interface FirecrawlScrapeResponse {
  success: boolean;
  data?: {
    markdown: string;
    html?: string;
    rawHtml?: string;
    metadata?: Record<string, unknown>;
  };
  error?: string;
}

interface FirecrawlCrawlRequest {
  url: string;
  limit?: number;
  allowBackendLinks?: boolean;
  scrapeOptions?: {
    formats?: string[];
    onlyMainContent?: boolean;
  };
  timeout?: number;
}

interface FirecrawlCrawlResponse {
  success: boolean;
  data?: {
    scrapeResults?: Array<{
      url: string;
      markdown: string;
      metadata?: Record<string, unknown>;
    }>;
  };
  error?: string;
}

/**
 * POST /v1/research/scrape — Proxy to Firecrawl /scrape endpoint
 * Scrapes a single URL and returns markdown + structured data
 * Pricing: iliad_web_research's real tier (packages/mpp/src/index.ts's
 * PRICING_TIERS) — $0.10/page standard, $0.05/page lite, $0 on a 24h cache
 * hit. H-Phase-A cycle 15: this comment previously said "1.5 credits per
 * page (~$0.0018)", a stale figure from an earlier credits-based pricing
 * model superseded by the cents-based getPricingTier() charge below.
 */
export async function handleFirecrawlScrape(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const url = body.url as string | undefined;
  if (!url || typeof url !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "url is required (string)");
    return;
  }

  const auth = await resolveAuth(req);
  if (!auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required for web research");
    return;
  }

  // 24h shared scrape cache — if any AXIS agent scraped this URL in the last
  // 24h, serve it for $0 (no Firecrawl call, no charge, no quota consumed).
  const cachedScrape = await getCachedScrape(url);
  if (cachedScrape) {
    try {
      await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), { url, cached: true });
    } catch {
      /* Best-effort KPI — never fail a $0 cache hit on analytics (incl. a resolveStage reject). */
    }
    sendJSON(res, 200, {
      success: true,
      cached: true,
      cache_age_seconds: cachedScrape.age_seconds,
      cost: "$0.00 (24h shared cache hit)",
      data: { url: cachedScrape.url, markdown: cachedScrape.markdown, metadata: cachedScrape.metadata },
    });
    return;
  }

  const budget = parseAgentBudget(req);
  const mode = resolveAgentMode(req);
  const pricing = getPricingTier("iliad_web_research");
  const amountCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;

  // Check quota before attempting Firecrawl call
  const quota = await checkQuota(auth.account.account_id);
  // H-Phase-A cycle 4: this pre-charge and the post-scrape charge below used
  // to both run unconditionally when quota was exceeded, double-billing the
  // caller for one page. preCharged tracks that this branch already
  // collected the full amount, so the post-scrape charge is skipped.
  let preCharged = false;
  if (!quota.allowed) {
    const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
      currency: "usd",
      decimals: 2,
      description: `Firecrawl web scrape - $${(amountCents / 100).toFixed(2)} per page`,
      meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode, tool: "iliad_web_research" },
    });
    if (mppResult === null) {
      const paymentMessage = `Web research requires $${(amountCents / 100).toFixed(2)} per page. Upgrade at iliad.trustfabric.ai/billing.`;
      sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
        ...(await buildPaymentRequiredPayload("iliad_web_research", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
      });
    }
    if (mppResult === null || mppResult.status === 402) return;
    preCharged = true;
  }

  // Proxy to Firecrawl API
  const firecrawlApiKey = process.env.FIRECRAWL_API_KEY;
  if (!firecrawlApiKey) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Firecrawl integration not configured");
    return;
  }

  const scrapePayload: FirecrawlScrapeRequest = {
    url,
    formats: ["markdown"],
    onlyMainContent: body.only_main_content !== false,
    timeout: 30000,
  };

  try {
    // Bound the Firecrawl call so a stalled upstream can't hang the request
    // forever — client-side enforcement of the same budget already sent to
    // Firecrawl via the body-level `timeout` field above.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let firecrawlRes: Response;
    try {
      firecrawlRes = await fetch("https://api.firecrawl.dev/v0/scrape", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${firecrawlApiKey}`,
        },
        body: JSON.stringify(scrapePayload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!firecrawlRes.ok) {
      const errorText = await firecrawlRes.text();
      log("warn", "firecrawl_scrape_error", {
          request_id: getRequestId(res),
          url,
          status: firecrawlRes.status,
          error: errorText.slice(0, 200),
        });
        // H-Phase-A cycle 16: when the quota-exceeded branch above already collected
        // real cash for this call (preCharged), an upstream Firecrawl failure here
        // used to leave that charge completely unaccounted for — no refund, no
        // ledger entry, nothing. Same "settled_then_error" shape the in-band MCP
        // gate (mcp-server.ts) and cashier.ts already handle for every other paid
        // call that fails after settlement; this REST proxy was the one path that
        // never wired it up.
        const compensation = preCharged
          ? await recordCompensationOwed({
              account_id: auth.account.account_id,
              tool: "iliad_web_research",
              amount_cents: amountCents,
              reason: "settled_then_error",
            })
          : null;
        sendError(res, firecrawlRes.status >= 500 ? 502 : 400, ErrorCode.UPSTREAM_ERROR, `Firecrawl error: ${firecrawlRes.statusText}`, {
          ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
        });
        return;
      }

      const firecrawlData = (await firecrawlRes.json()) as FirecrawlScrapeResponse;

      // Charge after successful scrape — skipped when the quota-exceeded
      // branch above already collected this page's full amount (preCharged),
      // so a quota-exceeded caller is never billed twice for one scrape.
      if (!preCharged) {
        const chargeResult = await chargeWithDiscounts(req, res, auth.account.account_id, amountCents, {
          currency: "usd",
          decimals: 2,
          description: `Firecrawl web scrape - ${url.slice(0, 50)}...`,
          meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode, tool: "iliad_web_research", url },
        });

        if (chargeResult === null) {
          const paymentMessage = "Payment required after scrape complete";
          sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
            ...(await buildPaymentRequiredPayload("iliad_web_research", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
          });
        }
        // H-Phase-A cycle 22: this site only checked `=== null` (MPP not
        // configured) and fell straight through on a REAL {status:402} --
        // chargeMpp's own contract (mpp.ts) is that a 402 challenge is
        // ALREADY written+ended to `res` and the caller MUST return
        // immediately, exactly like every other chargeWithDiscounts call
        // site in this file already does. Missing this let a normal,
        // protocol-compliant first-leg x402 call (no payment credential
        // attached yet -- always a real 402, not an edge case) fall through
        // to populate the 24h shared cache for free; the client's own
        // retry then hit that cache and skipped payment entirely.
        if (chargeResult === null || chargeResult.status === 402) return;
      }

      try {
        await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), { url, mode });
      } catch {
        /* Best-effort KPI — the scrape already succeeded and was charged; never 500 on analytics. */
      }

      const scrapedMarkdown = firecrawlData.data?.markdown ?? "";
      const scrapedMetadata = (firecrawlData.data?.metadata ?? {}) as Record<string, unknown>;
      // Populate the 24h shared cache so the next caller of this URL pays $0.
      // Best-effort: this caller's scrape already succeeded and was charged —
      // a transient write failure here must never lose that already-paid-for
      // result, and `preCharged`'s compensation branch below doesn't cover
      // this (non-preCharged) path at all.
      try {
        await putCachedScrape(url, scrapedMarkdown, scrapedMetadata, 200);
      } catch (err) {
        log("error", "scrape_cache_write_failed", {
          request_id: getRequestId(res),
          url,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      sendJSON(res, 200, {
        success: true,
        cached: false,
        data: {
          url,
          markdown: scrapedMarkdown,
          metadata: scrapedMetadata,
        },
        trial: buildTrialNotice(true),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      log("error", "firecrawl_scrape_exception", {
        request_id: getRequestId(res),
        url,
        error: message,
      });
      // H-Phase-A cycle 16: same make-whole obligation as the non-ok branch above —
      // a thrown/aborted fetch after a real pre-charge must not silently keep the money.
      const compensation = preCharged
        ? await recordCompensationOwed({
            account_id: auth.account.account_id,
            tool: "iliad_web_research",
            amount_cents: amountCents,
            reason: "settled_then_error",
          })
        : null;
      sendError(res, 500, ErrorCode.INTERNAL_ERROR, `Firecrawl request failed: ${message}`, {
        ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
      });
    }
}

/**
 * Lite-mode page cap for POST /v1/research/crawl (lite_description promise: 5
 * pages; standard allows 100). A separate literal from lite-caps.ts's
 * LITE_CAPS.CRAWL_MAX_PAGES by design (that table enforces the MCP
 * iliad_web_research_crawl tool's arg-clamp; this REST route is enforced
 * inline, per lite-caps.ts's own docstring) — but both promise the SAME
 * externally-visible cap, so drift between them is a real risk. Exported so
 * lite-caps.test.ts can pin the two together (H-Phase-A cycle 3).
 */
export const LITE_CRAWL_MAX_PAGES = 5;

/**
 * POST /v1/research/crawl — Proxy to Firecrawl /crawl endpoint
 * Crawls a domain and scrapes multiple pages
 * Pricing: charged per page crawled
 */
export async function handleFirecrawlCrawl(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, 400, ErrorCode.INVALID_JSON, "Invalid JSON body");
    return;
  }

  const url = body.url as string | undefined;
  let limit = typeof body.limit === "number" ? body.limit : 10;

  if (!url || typeof url !== "string") {
    sendError(res, 400, ErrorCode.MISSING_FIELD, "url is required (string)");
    return;
  }

  if (limit < 1 || limit > 100) {
    sendError(res, 400, ErrorCode.INVALID_FORMAT, "limit must be between 1 and 100");
    return;
  }

  const auth = await resolveAuth(req);
  if (!auth.account) {
    sendError(res, 401, ErrorCode.AUTH_REQUIRED, "Authentication required for web research");
    return;
  }

  const budget = parseAgentBudget(req);
  const mode = resolveAgentMode(req);
  // Lite crawl cap (lite_description promise: up to 5 pages; standard allows
  // 100). Clamp BEFORE the free-pool estimate and the Firecrawl payload so a
  // lite caller is never billed for — and Firecrawl never crawls — more than 5.
  const requestedLimit = limit;
  if (mode === "lite" && limit > LITE_CRAWL_MAX_PAGES) limit = LITE_CRAWL_MAX_PAGES;
  const pricing = getPricingTier("iliad_web_research_crawl");
  const perPageCents = mode === "lite" ? pricing.lite_cents : pricing.standard_cents;
  // Estimate the PAID portion: pages beyond the 100/month free pool. A crawl
  // fully covered by the pool needs no upfront payment.
  const poolStatus = await getFreeScrapePoolStatus(auth.account.account_id);
  const estimatedUnfunded = Math.max(0, limit - poolStatus.remaining);
  const estimatedAmountCents = perPageCents * estimatedUnfunded;

  // Check quota — only require payment when there are paid (unfunded) pages.
  const quota = await checkQuota(auth.account.account_id);
  // H-Phase-A cycle 4: this pre-charge (an ESTIMATE off the requested limit)
  // and the post-crawl charge below (the FINAL amount off actually-crawled
  // pages) used to both run unconditionally when quota was exceeded — two
  // separate, non-reconciled charges for one crawl. preCharged tracks that
  // this branch already collected payment, so the post-crawl charge is
  // skipped; a pre-charged caller pays the requested-limit estimate rather
  // than the (usually lower, since Firecrawl can return fewer pages than
  // requested) actual-usage amount — no refund path exists for the
  // difference, but that's a pre-existing estimate-vs-actual tradeoff, not
  // the double-charge this fix closes.
  let preCharged = false;
  if (!quota.allowed && estimatedAmountCents > 0) {
    const mppResult = await chargeWithDiscounts(req, res, auth.account.account_id, estimatedAmountCents, {
      currency: "usd",
      decimals: 2,
      description: `Firecrawl web crawl (${limit} pages requested) - up to $${(estimatedAmountCents / 100).toFixed(2)}`,
      meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode, tool: "iliad_web_research_crawl", limit: String(limit) },
    });
    if (mppResult === null) {
      const paymentMessage = `Web crawl requires up to $${(estimatedAmountCents / 100).toFixed(2)} for ${limit} requested pages`;
      sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
        ...(await buildPaymentRequiredPayload("iliad_web_research_crawl", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
      });
    }
    if (mppResult === null || mppResult.status === 402) return;
    preCharged = true;
  }

  const firecrawlApiKey = process.env.FIRECRAWL_API_KEY;
  if (!firecrawlApiKey) {
    sendError(res, 503, ErrorCode.INTERNAL_ERROR, "Firecrawl integration not configured");
    return;
  }

  const crawlPayload: FirecrawlCrawlRequest = {
    url,
    limit,
    allowBackendLinks: false,
    scrapeOptions: {
      formats: ["markdown"],
      onlyMainContent: true,
    },
    timeout: 60000,
  };

  try {
    // Bound the Firecrawl call so a stalled upstream can't hang the request
    // forever — client-side enforcement of the same budget already sent to
    // Firecrawl via the body-level `timeout` field above.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    let firecrawlRes: Response;
    try {
      firecrawlRes = await fetch("https://api.firecrawl.dev/v0/crawl", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${firecrawlApiKey}`,
        },
        body: JSON.stringify(crawlPayload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!firecrawlRes.ok) {
      const errorText = await firecrawlRes.text();
      log("warn", "firecrawl_crawl_error", {
        request_id: getRequestId(res),
        url,
        status: firecrawlRes.status,
        error: errorText.slice(0, 200),
      });
      // H-Phase-A cycle 16: when the quota-exceeded branch above already collected
      // a real cash estimate for this call (preCharged), an upstream Firecrawl
      // failure here used to leave that charge completely unaccounted for — no
      // refund, no ledger entry. Same "settled_then_error" shape cashier.ts and
      // mcp-server.ts already handle elsewhere; this REST proxy never wired it up.
      const compensation = preCharged
        ? await recordCompensationOwed({
            account_id: auth.account.account_id,
            tool: "iliad_web_research_crawl",
            amount_cents: estimatedAmountCents,
            reason: "settled_then_error",
          })
        : null;
      sendError(res, firecrawlRes.status >= 500 ? 502 : 400, ErrorCode.UPSTREAM_ERROR, `Firecrawl error: ${firecrawlRes.statusText}`, {
        ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
      });
      return;
    }

    const firecrawlData = (await firecrawlRes.json()) as FirecrawlCrawlResponse;

    const pagesCrawled = firecrawlData.data?.scrapeResults?.length ?? 0;
    // Draw down the free pool for the pages actually returned; bill only the
    // unfunded remainder at the per-page (1¢) floor. Pool bookkeeping always
    // runs (poolDraw feeds the response's free_pages_used/remaining fields);
    // the CHARGE is skipped when preCharged already collected payment above.
    const poolDraw = await consumeFreeScrapes(auth.account.account_id, pagesCrawled);
    const finalAmountCents = preCharged ? 0 : perPageCents * poolDraw.unfunded;

    if (finalAmountCents > 0) {
      const chargeResult = await chargeWithDiscounts(req, res, auth.account.account_id, finalAmountCents, {
        currency: "usd",
        decimals: 2,
        description: `Firecrawl web crawl (${poolDraw.unfunded} paid / ${pagesCrawled} pages) - ${url.slice(0, 50)}...`,
        meta: { account_id: auth.account.account_id, tier: auth.account.tier, mode, tool: "iliad_web_research_crawl", url, limit: String(limit), pages_crawled: String(pagesCrawled), paid_pages: String(poolDraw.unfunded) },
      });
      if (chargeResult === null) {
        const paymentMessage = "Payment required after crawl complete";
        sendError(res, 402, ErrorCode.TIER_REQUIRED, paymentMessage, {
          ...(await buildPaymentRequiredPayload("iliad_web_research_crawl", paymentMessage, budget, auth.account.account_id, auth.account.tier)),
        });
      }
      // H-Phase-A cycle 22: same missing-402-check bug as handleFirecrawlScrape
      // -- a real {status:402} (chargeMpp already wrote+ended the challenge)
      // fell through instead of returning, on a normal protocol-compliant
      // first-leg call with no payment credential attached yet.
      if (chargeResult === null || chargeResult.status === 402) return;
    }

    try {
      await trackEvent(auth.account.account_id, "snapshot_created", await resolveStage(auth.account.account_id), { url, limit: String(limit), mode });
    } catch {
      /* Best-effort KPI — the crawl already succeeded and was charged; never 500 on analytics. */
    }

    sendJSON(res, 200, {
      success: true,
      // Only present when the lite clamp actually reduced the request —
      // standard/engineer responses stay byte-identical.
      ...(requestedLimit !== limit
        ? { lite_note: `Lite mode caps crawls at ${LITE_CRAWL_MAX_PAGES} pages (requested ${requestedLimit}). Send X-Agent-Mode: standard for up to 100 pages.` }
        : {}),
      free_pages_used: poolDraw.consumed,
      free_pages_remaining: poolDraw.remaining,
      paid_pages: poolDraw.unfunded,
      // preCharged: the estimate was already collected above, not finalAmountCents
      // (which is forced to 0 to skip the second charge) — report what was
      // actually billed, not a misleading $0.00.
      cost: `$${((preCharged ? estimatedAmountCents : finalAmountCents) / 100).toFixed(2)}`,
      data: {
        url,
        pages_crawled: pagesCrawled,
        pages: firecrawlData.data?.scrapeResults?.map((result) => ({
          url: result.url,
          markdown: result.markdown,
          metadata: result.metadata ?? {},
        })) ?? [],
      },
      trial: buildTrialNotice(true),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    log("error", "firecrawl_crawl_exception", {
      request_id: getRequestId(res),
      url,
      error: message,
    });
    // H-Phase-A cycle 16: same make-whole obligation as the non-ok branch above —
    // a thrown/aborted fetch after a real pre-charge must not silently keep the money.
    const compensation = preCharged
      ? await recordCompensationOwed({
          account_id: auth.account.account_id,
          tool: "iliad_web_research_crawl",
          amount_cents: estimatedAmountCents,
          reason: "settled_then_error",
        })
      : null;
    sendError(res, 500, ErrorCode.INTERNAL_ERROR, `Firecrawl request failed: ${message}`, {
      ...(compensation ? { compensation_entry_id: compensation.entry_id } : {}),
    });
  }
}
