import type { IncomingMessage, ServerResponse } from "node:http";
import { Router, createApp } from "./router.js";
import { startAlerting } from "./alerting.js";
import { startWatchDispatcher } from "./watch-dispatcher.js";
import { startPollScheduler } from "./watch-poll-tick.js";
import { log } from "./logger.js";
import {
  handleCreateSnapshot,
  handleGetSnapshot,
  handleGetContext,
  handleGetGeneratedFiles,
  handleGetGeneratedFile,
  handleSearchExport,
  handleSkillsGenerate,
  handleDebugAnalyze,
  handleFrontendAudit,
  handleSeoAnalyze,
  handlePitchGenerate,
  handleOptimizationAnalyze,
  handleThemeGenerate,
  handleBrandGenerate,
  handleSuperpowersGenerate,
  handleMarketingGenerate,
  handleNotebookGenerate,
  handleObsidianAnalyze,
  handleMcpProvision,
  handleArtifactsGenerate,
  handleRemotionGenerate,
  handleCanvasGenerate,
  handleAlgorithmicGenerate,
  handleAgenticPurchasingGenerate,
  handleCloserGenerate,
  handleDeployGenerate,
  handleGitHubAnalyze,
  handleAnalyze,
  handleFirecrawlScrape,
  handleFirecrawlCrawl,
  handlePreparePurchasing,
  handleWellKnown,
  handleEstateManifest,
  handleX402WellKnown,
  handleCapabilities,
  handleLlmsTxt,
  handleErrorCodes,
  handleRobotsTxt,
  handleSkillsIndex,
  handleDocsMd,
  handleChangelog,
  handleBeginYaml,
  handleContinuationYaml,
  handleForAgents,
  handleInstall,
  handleProbeIntent,
  handleHealthCheck,
  handleSearchIndex,
  handleSearchQuery,
  handleSearchStats,
  handleSearchSymbols,
  handleDbStats,
  handleDbMaintenance,
  handleDeleteSnapshot,
  handleDeleteProject,
  handleSecurityTxt,
  handleGlamaJson,
  handleAgentJson,
  handleAgentCard,
  handleAiPlugin,
  handleHealthRedirect,
  handleDocsRedirect,
  handlePricingLanding,
  handleOpenApiJson,
  handleSitemapXml,
  handlePerformance,
  handlePerformanceReputation,
} from "./handlers.js";
import { handleNotebookAsk } from "./notebook-ask-handler.js";
import {
  handleCreateAccount,
  handleGetAccount,
  handlePatchAccount,
  handleDeleteAccount,
  handleCreateApiKey,
  handleListApiKeys,
  handleRevokeApiKey,
  handleGetUsage,
  handleGetUsageTimeseries,
  handleGetAnalyticsSummary,
  handleUpdateTier,
  handleUpdatePrograms,
  handleGetQuota,
  handleSaveGitHubToken,
  handleListGitHubTokens,
  handleDeleteGitHubToken,
  handleBillingHistory,
  handleProrationPreview,
  handleGetCredits,
  handleAddCredits,
} from "./billing.js";
import {
  handleGetPlans,
  handleInviteSeat,
  handleListSeats,
  handleAcceptSeat,
  handleRevokeSeat,
  handleGetUpgradePrompt,
  handleDismissUpgradePrompt,
  handleGetFunnelStatus,
  handleGetFunnelMetrics,
  handleTrackAnalyticsEvent,
} from "./funnel.js";
import { handleExportZip } from "./export.js";
import { handleFeedback } from "./feedback.js";
import { handleMcpPost, handleMcpGet, handleMcpDocs, handleMcpServerJson, runSearchTools, handlePublicStats } from "./mcp-server.js";
import { handleMcpHostedPost } from "./mcp-hosted.js";
import { handleGetAgenticCommerceIndex, startAgenticCommerceIndexScheduler } from "./agentic-commerce-index.js";
import { buildOpenApiSpec } from "./openapi.js";
import { handleLiveness, handleReadiness, handleMetrics } from "./metrics.js";
import { requireAdmin, handleAdminStats, handleAdminAccounts, handleAdminActivity, handleAdminMcpUsage, handleAdminRestUsage, handleAdminRevenue, handleListEntitlements, handleAdminGrantEntitlement } from "./admin.js";
import { handleCreateWebhook, handleListWebhooks, handleDeleteWebhook, handleToggleWebhook, handleWebhookDeliveries } from "./webhooks.js";
import { handleListVersions, handleGetVersion, handleDiffVersions } from "./versions.js";
import { handleListMemory, handleAddMemory } from "./memory-handlers.js";
import { handleGetFleet } from "./fleet-handlers.js";
import { handleListProjects, handleListProjectSnapshots } from "./projects-handlers.js";
import { handleGitHubOAuthStart, handleGitHubOAuthCallback, handleGoogleOAuthStart, handleGoogleOAuthCallback, handleOAuthExchange, handleOAuthLogout, handleCreateSession, handleAdminSessionLogin, handleAdminSessionLogout } from "./oauth.js";
import { requireVerifiedEmail, handleVerifyEmail, handleResendVerification } from "./email-verification.js";
import { handleStripeWebhook, handleGetSubscription, handleCancelSubscription } from "./stripe.js";
import { handleGitHubWebhook } from "./github-webhook.js";
import { handleSentryWebhook } from "./sentry-webhook.js";
import { handleSaveSentryConnection, handleListSentryConnections, handleDeleteSentryConnection } from "./sentry.js";
import { handleSaveProviderCredential, handleListProviderCredentials, handleDeleteProviderCredential } from "./provider-key.js";
import { handlePitchRender } from "./pitch-render-handler.js";
import { handlePitchCompose } from "./pitch-compose-handler.js";
import { handleArchitectureDriftWebhook } from "./architecture-drift-webhook.js";
import { handlePaidSubscribe, handlePaidConfig, handlePaidWebhook } from "./paid-handlers.js";
import { handleListCreditPacks, handleCreateCreditTopup, handleListMyPurchases } from "./credit-pack-handlers.js";
import {
  handleListKits,
  handleCreateKitCheckout,
  handleListMyKitPurchases,
  handleCreateKitDownloadLink,
  handleDownloadKit,
} from "./kit-handlers.js";
import {
  handleCreateProspect,
  handleEnrichProspect,
  handleAppendEvent,
  handleGetProspect,
  handleTodayQueue,
  handleFunnel,
  handleScanProspect,
} from "./revops.js";
import { validateEnv } from "./env.js";
import { ARTIFACT_COUNT, PROGRAM_COUNT, ENDPOINT_COUNT, API_VERSION } from "./counts.js";

// ─── Startup env validation (fail-fast) ─────────────────────────
/* v8 ignore start — server.ts startup block not imported by tests */
const envResult = validateEnv();
if (!envResult.valid) {
  for (const err of envResult.errors) {
    console.error(`[env] ${err.message}`);
  }
  process.exitCode = 1;
}
/* v8 ignore stop */

export const router = new Router();

// Root — API landing page for probes, crawlers, and humans
router.get("/", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 200, {
    name: "Axis' Iliad API",
    version: API_VERSION,
    docs: "/v1/docs",
    health: "/v1/health",
    llms: "/llms.txt",
    mcp: "/mcp",
    endpoints: ENDPOINT_COUNT,
    programs: PROGRAM_COUNT,
    generators: ARTIFACT_COUNT,
  });
});

// Health
router.get("/v1/health", handleHealthCheck);
router.get("/v1/health/live", handleLiveness);
router.get("/v1/health/ready", handleReadiness);
// Admin-only since 2026-10-13 (AXIS Launch taskgate T24): the Prometheus text
// carries request totals, per-route request counts and every table's row
// count (accounts, payment receipts, MCP calls), which is usage, and the owner's
// rule keeps usage off public surfaces. Same gate as /v1/admin/* and
// /v1/db/stats; the handler itself stays unchanged so its tests read it directly.
router.get("/v1/metrics", async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  await handleMetrics(req, res);
});

// Performance monitoring (AgentSEO/trust signals)
router.get("/performance", handlePerformance);
router.get("/performance/reputation", handlePerformanceReputation);

// Database maintenance
router.get("/v1/db/stats", handleDbStats);
router.post("/v1/db/maintenance", handleDbMaintenance);

// Closer — revenue pipeline (admin-only; holds prospect PII + targeting intel).
// Route order matters: the more specific /events path is registered before the
// bare /:prospect_id so it cannot be shadowed.
router.post("/v1/revops/prospects", handleCreateProspect);
router.post("/v1/revops/prospects/:prospect_id/events", handleAppendEvent);
router.patch("/v1/revops/prospects/:prospect_id", handleEnrichProspect);
router.get("/v1/revops/prospects/:prospect_id", handleGetProspect);
router.get("/v1/revops/today", handleTodayQueue);
router.post("/v1/revops/prospects/:prospect_id/scan", handleScanProspect);
router.get("/v1/revops/funnel", handleFunnel);

// OpenAPI docs
router.get("/v1/docs", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 200, buildOpenApiSpec());
});

// Every route below that spends (a snapshot, a generator, a search index, an upstream call) is wrapped in
// requireVerifiedEmail (T106): an account whose address is unconfirmed gets 403 EMAIL_UNVERIFIED before the handler
// runs; anonymous callers still get the handler's own 401. The metered MCP tools carry the same gate in mcp-server.ts.
// Snapshot endpoints (originally per axis_all_tools.yaml's api_architecture,
// since demoted to a historical spec -- see continuation.yaml's boundary_truth)
router.post("/v1/snapshots", requireVerifiedEmail(handleCreateSnapshot));
router.get("/v1/snapshots/:snapshot_id", handleGetSnapshot);
router.delete("/v1/snapshots/:snapshot_id", handleDeleteSnapshot);

// Generation version history & diff
router.get("/v1/snapshots/:snapshot_id/versions", handleListVersions);
router.get("/v1/snapshots/:snapshot_id/versions/:version_number", handleGetVersion);
router.get("/v1/snapshots/:snapshot_id/diff", handleDiffVersions);

// Projects list (WO-A1 — CRITICAL PATH for the web Dashboard/Projects pages)
router.get("/v1/projects", handleListProjects);

// Project context endpoints
router.get("/v1/projects/:project_id/snapshots", handleListProjectSnapshots);
router.get("/v1/projects/:project_id/context", handleGetContext);
router.get("/v1/projects/:project_id/generated-files", handleGetGeneratedFiles);
router.get("/v1/projects/:project_id/generated-files/:file_path*", handleGetGeneratedFile);
router.get("/v1/projects/:project_id/memory", handleListMemory);
router.post("/v1/projects/:project_id/memory", requireVerifiedEmail(handleAddMemory));
router.delete("/v1/projects/:project_id", handleDeleteProject);

// Program endpoints (per axis_master_blueprint.yaml api_architecture)
router.post("/v1/search/export", requireVerifiedEmail(handleSearchExport));
router.post("/v1/skills/generate", requireVerifiedEmail(handleSkillsGenerate));
router.post("/v1/debug/analyze", requireVerifiedEmail(handleDebugAnalyze));
router.post("/v1/frontend/audit", requireVerifiedEmail(handleFrontendAudit));
router.post("/v1/seo/analyze", requireVerifiedEmail(handleSeoAnalyze));
router.post("/v1/pitch/generate", requireVerifiedEmail(handlePitchGenerate));
router.post("/v1/pitch/render", requireVerifiedEmail(handlePitchRender));
// Wrapped: the router passes route params as a third argument, which would
// collide with the handler's optional test-injection completion override.
router.post("/v1/pitch/compose", requireVerifiedEmail((req, res) => handlePitchCompose(req, res)));
router.post("/v1/optimization/analyze", requireVerifiedEmail(handleOptimizationAnalyze));
router.post("/v1/theme/generate", requireVerifiedEmail(handleThemeGenerate));
router.post("/v1/brand/generate", requireVerifiedEmail(handleBrandGenerate));
router.post("/v1/superpowers/generate", requireVerifiedEmail(handleSuperpowersGenerate));
router.post("/v1/marketing/generate", requireVerifiedEmail(handleMarketingGenerate));
router.post("/v1/notebook/generate", requireVerifiedEmail(handleNotebookGenerate));
router.post("/v1/notebook/ask", requireVerifiedEmail(handleNotebookAsk));
router.post("/v1/obsidian/analyze", requireVerifiedEmail(handleObsidianAnalyze));
router.post("/v1/mcp/provision", requireVerifiedEmail(handleMcpProvision));
router.post("/v1/artifacts/generate", requireVerifiedEmail(handleArtifactsGenerate));
router.post("/v1/remotion/generate", requireVerifiedEmail(handleRemotionGenerate));
router.post("/v1/canvas/generate", requireVerifiedEmail(handleCanvasGenerate));
router.post("/v1/algorithmic/generate", requireVerifiedEmail(handleAlgorithmicGenerate));
router.post("/v1/agentic-purchasing/generate", requireVerifiedEmail(handleAgenticPurchasingGenerate));
router.post("/v1/closer/generate", requireVerifiedEmail(handleCloserGenerate));
router.post("/v1/deploy/generate", requireVerifiedEmail(handleDeployGenerate));
router.post("/v1/prepare-for-agentic-purchasing", requireVerifiedEmail(handlePreparePurchasing));

// Unified one-call analysis endpoint
router.post("/v1/analyze", requireVerifiedEmail(handleAnalyze));

// GitHub URL intake
router.post("/v1/github/analyze", requireVerifiedEmail(handleGitHubAnalyze));

// GitHub App webhook (push / pull_request / installation events)
router.post("/v1/github/webhook", handleGitHubWebhook);
// app_32: the debug program's W trigger — incidents in, watch jobs out
router.post("/v1/sentry/webhook", handleSentryWebhook);

// E5 Living Architecture: push-triggered architecture-drift PR mode
router.post("/v1/github/architecture-drift", handleArchitectureDriftWebhook);

// Firecrawl proxy — web research (Phase 1)
router.post("/v1/research/scrape", requireVerifiedEmail(handleFirecrawlScrape));
router.post("/v1/research/crawl", requireVerifiedEmail(handleFirecrawlCrawl));

// Agent discovery manifest
router.get("/.well-known/axis.json", handleWellKnown);
router.get("/.well-known/capabilities.json", handleCapabilities);
// est_01: sibling AXIS properties (PAI'D, Foundry, Launch, TrustFabric) —
// docs/ESTATE_FEDERATION_STRATEGY.md.
router.get("/.well-known/axis-estate.json", handleEstateManifest);
router.get("/.well-known/mcp.json", handleMcpServerJson);
router.get("/.well-known/security.txt", handleSecurityTxt);
router.get("/.well-known/glama.json", handleGlamaJson);
router.get("/.well-known/agent.json", handleAgentJson);
router.get("/.well-known/agent-card.json", handleAgentCard);
router.get("/.well-known/ai-plugin.json", handleAiPlugin);
// x402 discovery aid — real production traffic checks this path (verified via
// Render log review); see handleX402WellKnown's own docblock for the honesty
// note on why this isn't the x402 foundation's actual canonical mechanism.
router.get("/.well-known/x402", handleX402WellKnown);
router.get("/.well-known/x402.json", handleX402WellKnown);

// Root-level discovery aliases probed by crawlers that skip the .well-known prefix
router.get("/agents.json", handleAgentJson);

// Aliases added from Render production logs (2026-07-28). A single agent
// crawler walked ten discovery paths in one pass and took SEVEN 404s: it found
// /agents.json, /.well-known/mcp.json and /llms.txt, and missed everything
// below. Each 404 is a crawler that has our manifest sitting one path spelling
// away and gives up instead — the cheapest possible discovery failure to fix.
//
// These are pure aliases: same handlers, same payloads, no new information.
// Serving the content directly rather than 30x-redirecting because a crawler
// that does not follow redirects still gets a usable answer, and there is no
// canonical-URL cost on a JSON manifest.
//
// Singular/plural and directory spellings of the agent card.
router.get("/.well-known/agents.json", handleAgentJson);
router.get("/.well-known/agent-directory.json", handleAgentJson);
router.get("/agent-directory.json", handleAgentJson);
// MCP server card: we served /.well-known/mcp.json but not the bare-root or
// server-card spellings the same crawler tried.
router.get("/mcp.json", handleMcpServerJson);
router.get("/.well-known/mcp", handleMcpServerJson);
router.get("/.well-known/mcp/server-card.json", handleMcpServerJson);
// agents.txt is not a standard — llms.txt is — but crawlers probe it as the
// agent-flavoured spelling, so serve the same document rather than 404.
router.get("/agents.txt", handleLlmsTxt);

// MCP discovery under prefixed paths (for compatibility) — production logs
// showed real crawler/client traffic hitting these exact paths, so they stay
// even though (per the cycle 28 audit finding below) they are NOT the form
// RFC 8414/9728 actually specify.
router.get("/mcp/.well-known/mcp.json", handleMcpServerJson);
router.get("/mcp/.well-known/mcp", handleMcpServerJson);
router.get("/mcp/.well-known/agent.json", handleAgentJson);
// No OAuth discovery documents (RFC 8414 / 9728) are served since 2026-11-10 (AXIS Launch taskgate T106, red-team
// I-01): the authorization server they advertised was demo code that issued codes to anyone and tokens nothing
// consumed. Callers authenticate with an API key (Authorization: Bearer or X-Axis-Key); an MCP client that probes
// these paths gets a 404 and uses the key it was configured with.

// Crawler + agent probe directives
router.get("/robots.txt", handleRobotsTxt);
router.get("/sitemap.xml", handleSitemapXml);

// Scanner-friendly root-level aliases
router.get("/health", handleHealthRedirect);
router.get("/docs", handleDocsRedirect);
router.get("/pricing", handlePricingLanding);
router.get("/openapi.json", handleOpenApiJson);

// AI tool discovery standards (llmstxt.org + agentskills.io)
router.get("/llms.txt", handleLlmsTxt);
router.get("/.well-known/skills/index.json", handleSkillsIndex);
// ext_01: cloudflare/agent-skills-discovery-rfc's checklist path is
// /.well-known/agent-skills/index.json, not the /.well-known/skills/
// path this repo shipped first. Added as an ALIAS to the same handler —
// the original path already has real consumers, so it is not moved, only
// duplicated onto the RFC's expected path.
router.get("/.well-known/agent-skills/index.json", handleSkillsIndex);

// Plain-text API docs (Stripe-style .md suffix)
router.get("/v1/docs.md", handleDocsMd);

// H4.2: generated error-code catalog (rest_error_codes + mcp_tool_error_categories)
router.get("/v1/error-codes", handleErrorCodes);

// Repo changelog, verbatim (WO-A4)
router.get("/v1/changelog", handleChangelog);

// The agentic-commerce index (AXIS Launch taskgate T16): weekly shares of MCP
// tool usage from Iliad's own call ledger — shares, ranks and week-over-week
// changes only, never counts. Served from the stored weekly snapshot; the
// scheduler started at the bottom of this file computes it. DARK until the
// first published edition: until then it answers the router's own 404 and is
// deliberately absent from OpenAPI and every discovery file
// (docs/OPEN_WORK_STRATEGY.md §H lists what to add back).
router.get("/v1/agentic-commerce-index", handleGetAgenticCommerceIndex);

// AXIS's own begin-loop files, verbatim (H4.4) — root-level, alongside llms.txt/robots.txt
router.get("/begin.yaml", handleBeginYaml);
router.get("/continuation.yaml", handleContinuationYaml);

// Agent onboarding — machine-readable manifest + install configs
router.get("/for-agents", handleForAgents);
router.post("/probe-intent", handleProbeIntent);
// Public feedback / support ticket intake — no auth, so a customer blocked by
// a sign-in bug can still report it, and an agent can file a structured report
// about a tool call that misbehaved.
router.post("/v1/feedback", handleFeedback);
router.get("/v1/install", handleInstall);
router.get("/v1/install/:platform", handleInstall);

// File Content Search
router.post("/v1/search/index", requireVerifiedEmail(handleSearchIndex));
router.post("/v1/search/query", requireVerifiedEmail(handleSearchQuery));
router.get("/v1/search/:snapshot_id/stats", handleSearchStats);
router.get("/v1/search/:snapshot_id/symbols", handleSearchSymbols);

// Export
router.get("/v1/projects/:project_id/export", handleExportZip);

// Programs listing
router.get("/v1/programs", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  const { listAvailableGenerators } = await import("@axis/generator-core");
  const generators = listAvailableGenerators();
  const programMap = new Map<string, string[]>();
  for (const g of generators) {
    const list = programMap.get(g.program) ?? [];
    list.push(g.path);
    programMap.set(g.program, list);
  }
  const programs = Array.from(programMap.entries()).map(([name, outputs]) => ({
    name,
    outputs,
    generator_count: outputs.length,
  }));
  sendJSON(res, 200, { programs, total_generators: generators.length });
});

// MCP Server — Streamable HTTP transport (2025-03-26)
const handleMcpEntrypoint = async (req: IncomingMessage, res: ServerResponse) => {
  // Parse once here and pass pre-read JSON to handleMcpPost.
  // Auth is enforced inside MCP tool handlers so clients get JSON-RPC/tool
  // errors instead of a transport-level HTTP 401.
  const { readBody } = await import("./router.js");
  let raw: string;
  try {
    raw = await readBody(req);
  } catch {
    const { sendJSON } = await import("./router.js");
    sendJSON(res, 400, { error: "Request body too large" });
    return;
  }

  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    const { sendJSON } = await import("./router.js");
    sendJSON(res, 400, { error: "Invalid JSON" });
    return;
  }

  // Pass route params placeholder and parsed body to avoid double-parsing
  return handleMcpPost(req, res, {}, msg);
};

router.post("/mcp", handleMcpEntrypoint);
router.post("/mcp/", handleMcpEntrypoint);
router.post("/v1/mcp", handleMcpEntrypoint);
router.post("/v1/mcp/", handleMcpEntrypoint);
router.get("/mcp", handleMcpGet);
router.get("/mcp/", handleMcpGet);
router.get("/v1/mcp", handleMcpGet);
router.get("/v1/mcp/", handleMcpGet);
router.get("/mcp/docs", handleMcpDocs);

// app_20_mcp_hosted: per-account, per-repo hosted MCP endpoint. Account comes
// ONLY from Authorization (resolveAuth inside the handler) — the repo path
// alone never identifies who can read it.
router.post("/v1/mcp/hosted/:repo*", handleMcpHostedPost);

// Keep browsers quiet: favicon requests hit API hosts too.
router.get("/favicon.ico", async (_req, res) => {
  res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
  res.end();
});

// Clean 404/405 handlers for SSE and sub-path noise
router.get("/mcp/sse", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 404, { error: "SSE endpoint not available. Use POST /mcp for MCP protocol." });
});
router.post("/mcp/sse", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 405, { error: "Method not allowed. Use POST /mcp for MCP protocol." });
});
router.get("/mcp/mcp/*", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 404, { error: "Invalid MCP sub-path. Use /mcp for MCP protocol." });
});
router.post("/mcp/mcp/*", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 404, { error: "Invalid MCP sub-path. Use /mcp for MCP protocol." });
});
router.delete("/mcp/mcp/*", async (_req, res) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 404, { error: "Invalid MCP sub-path. Use /mcp for MCP protocol." });
});

// Public stats (no auth) — no usage numbers since 2026-10-13 (AXIS Launch
// taskgate T24); the counters are the operator's, at GET /v1/admin/stats.
// See handlePublicStats (mcp-server.ts).
router.get("/v1/stats", handlePublicStats);

// MCP registry metadata — for mcp-publisher CLI and registry crawlers
router.get("/v1/mcp/server.json", handleMcpServerJson);

// MCP tool discovery via REST
router.get("/v1/mcp/tools", async (req, res) => {
  const { sendJSON } = await import("./router.js");
  const url = new URL(req.url ?? "/", "http://localhost");
  const q = url.searchParams.get("q") ?? undefined;
  const program = url.searchParams.get("program") ?? undefined;
  const result = runSearchTools({ q, program });
  sendJSON(res, 200, JSON.parse(result));
});

// Billing & Account management
router.post("/v1/accounts", handleCreateAccount);
// Backward-compatible alias for clients that call unversioned account creation.
router.post("/accounts", handleCreateAccount);
// Email verification (T106): the link in the mail, and a resend for the signed-in key.
router.get("/v1/account/verify", handleVerifyEmail);
router.post("/v1/account/verification", handleResendVerification);
const handleAccountsMethodHint = async (_req: IncomingMessage, res: ServerResponse) => {
  const { sendJSON } = await import("./router.js");
  sendJSON(res, 405, {
    error: "Method not allowed",
    message: "POST /v1/accounts (or POST /accounts) creates an account. To read the authenticated caller's own account, use GET /v1/account (singular) with Authorization: Bearer <api_key> instead.",
    allowed_methods: ["POST"],
    see_also: "/v1/account",
  });
};
router.get("/v1/accounts", handleAccountsMethodHint);
router.get("/v1/accounts/", handleAccountsMethodHint);
router.get("/accounts", handleAccountsMethodHint);
router.get("/accounts/", handleAccountsMethodHint);
router.get("/v1/account", handleGetAccount);
router.patch("/v1/account", handlePatchAccount);
router.delete("/v1/account", handleDeleteAccount);
router.post("/v1/account/keys", handleCreateApiKey);
router.get("/v1/account/keys", handleListApiKeys);
router.get("/v1/account/entitlements", handleListEntitlements);
router.post("/v1/account/keys/:key_id/revoke", handleRevokeApiKey);
router.get("/v1/account/usage", handleGetUsage);
router.get("/v1/account/usage/timeseries", handleGetUsageTimeseries);
router.get("/v1/account/analytics/summary", handleGetAnalyticsSummary);
router.get("/v1/account/quota", handleGetQuota);
router.post("/v1/account/tier", handleUpdateTier);
router.post("/v1/account/programs", handleUpdatePrograms);

// GitHub Token Management
router.post("/v1/account/github-token", handleSaveGitHubToken);
router.get("/v1/account/github-token", handleListGitHubTokens);
router.delete("/v1/account/github-token/:token_id", handleDeleteGitHubToken);
// app_32: Sentry connect flow (debug → wired to real incidents)
router.post("/v1/account/sentry-token", handleSaveSentryConnection);
router.get("/v1/account/sentry-token", handleListSentryConnections);
router.delete("/v1/account/sentry-token/:token_id", handleDeleteSentryConnection);
// app_33: LLM provider-key connect flow (optimization → live cost meter)
router.post("/v1/account/provider-key", handleSaveProviderCredential);
router.get("/v1/account/provider-key", handleListProviderCredentials);
router.delete("/v1/account/provider-key/:credential_id", handleDeleteProviderCredential);

// Billing
router.get("/v1/billing/history", handleBillingHistory);
router.get("/v1/billing/proration", handleProrationPreview);

// Persistence Credits
router.get("/v1/account/credits", handleGetCredits);
router.post("/v1/account/credits", handleAddCredits);

// Fleet (E6 — cross-project intelligence, paid/suite only)
router.get("/v1/account/fleet", handleGetFleet);

// Credit-pack top-ups (paid persistence-credit purchases via PAI'D)
router.get("/v1/credits/packs", handleListCreditPacks);
router.post("/v1/credits/topup", handleCreateCreditTopup);
router.get("/v1/credits/purchases", handleListMyPurchases);

// Digital kits (one-time PAI'D checkout + signed download)
router.get("/v1/kits", handleListKits);
router.post("/v1/kits/checkout", handleCreateKitCheckout);
router.get("/v1/kits/purchases", handleListMyKitPurchases);
router.get("/v1/kits/download", handleDownloadKit);
router.post("/v1/kits/:product_id/download-link", handleCreateKitDownloadLink);

// Plans & Funnel
router.get("/v1/plans", handleGetPlans);
router.post("/v1/account/seats", handleInviteSeat);
router.get("/v1/account/seats", handleListSeats);
router.post("/v1/account/seats/:seat_id/accept", handleAcceptSeat);
router.post("/v1/account/seats/:seat_id/revoke", handleRevokeSeat);
router.get("/v1/account/upgrade-prompt", handleGetUpgradePrompt);
router.post("/v1/account/upgrade-prompt/dismiss", handleDismissUpgradePrompt);
router.get("/v1/account/funnel", handleGetFunnelStatus);
router.get("/v1/funnel/metrics", handleGetFunnelMetrics);
router.post("/v1/account/analytics/events", handleTrackAnalyticsEvent);

// Admin
router.get("/v1/admin/stats", handleAdminStats);
router.get("/v1/admin/accounts", handleAdminAccounts);
router.get("/v1/admin/activity", handleAdminActivity);
router.get("/v1/admin/mcp-usage", handleAdminMcpUsage);
router.get("/v1/admin/rest-usage", handleAdminRestUsage);
router.get("/v1/admin/revenue", handleAdminRevenue);
router.post("/v1/admin/entitlements/grant", handleAdminGrantEntitlement);
router.post("/v1/admin/session", handleAdminSessionLogin);
router.delete("/v1/admin/session", handleAdminSessionLogout);

// OAuth
router.get("/v1/auth/github", handleGitHubOAuthStart);
router.get("/v1/auth/github/callback", handleGitHubOAuthCallback);
router.get("/v1/auth/google", handleGoogleOAuthStart);
router.get("/v1/auth/google/callback", handleGoogleOAuthCallback);
router.post("/v1/auth/exchange", handleOAuthExchange);
router.post("/v1/auth/session", handleCreateSession);
router.post("/v1/auth/logout", handleOAuthLogout);

// Webhooks
router.post("/v1/account/webhooks", handleCreateWebhook);
router.get("/v1/account/webhooks", handleListWebhooks);
router.delete("/v1/account/webhooks/:webhook_id", handleDeleteWebhook);
router.post("/v1/account/webhooks/:webhook_id/toggle", handleToggleWebhook);
router.get("/v1/account/webhooks/:webhook_id/deliveries", handleWebhookDeliveries);

// Lemon Squeezy Payments
router.post("/v1/webhooks/stripe", handleStripeWebhook);
router.get("/v1/account/subscription", handleGetSubscription);
router.post("/v1/account/subscription/cancel", handleCancelSubscription);

// PAI'D payment processor (subscriptions + config probe + webhook)
router.post("/portal/api/subscribe", handlePaidSubscribe);
router.get("/portal/api/paid/config", handlePaidConfig);
router.post("/portal/api/paid/webhook", handlePaidWebhook);

/* v8 ignore next — server.ts is never imported by test suites */
const port = parseInt(process.env.PORT ?? "4000", 10);
/* v8 ignore next */
export const app = createApp(router, port);

// Opt-in threshold alerting on the metrics already emitted (no-op without ALERT_WEBHOOK_URL).
/* v8 ignore next */
startAlerting();

// The agentic-commerce index: an hourly check on every instance; a database
// claim lets exactly one instance compute each closed week.
/* v8 ignore next */
startAgenticCommerceIndexScheduler();

// Watch queue (app_01 substrate): ONE dispatcher registration fanning out to
// every program's processor (app_11 skills-refresh, app_12 theme-token-sync,
// ...). Caught, not awaited — a pg-boss startup hiccup must never block the
// HTTP server from listening, the same standard as startAlerting() above.
/* v8 ignore next 3 */
startWatchDispatcher().catch((err) => {
  log("error", "watch-dispatcher.start_failed", { error: err instanceof Error ? err.message : String(err) });
});

// Scheduled half of the Watch substrate (infra_04): one cron tick fanning
// out ordinary watch jobs for poll-driven products. Self-disabling while
// POLL_PRODUCTS is empty; same caught-not-awaited standard as above.
/* v8 ignore next 3 */
startPollScheduler().catch((err) => {
  log("error", "watch-poll-tick.start_failed", { error: err instanceof Error ? err.message : String(err) });
});
