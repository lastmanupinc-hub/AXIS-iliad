export type { SnapshotInput, SnapshotRecord, SnapshotManifest, FileEntry, InputMethod, SnapshotStatus } from "./types.js";
export type { ProjectListEntry } from "./store.js";
export {
  createSnapshot,
  getSnapshot,
  updateSnapshotStatus,
  getProjectSnapshots,
  getProjectOwner,
  listProjectsByAccount,
  listProjectsWithLatestSnapshot,
  deleteSnapshot,
  deleteProject,
  saveContextMap,
  getContextMap,
  saveRepoProfile,
  getRepoProfile,
  saveGeneratorResult,
  getGeneratorResult,
  discardAccountSnapshotContent,
} from "./store.js";
// Postgres (Neon) async data core — the migration target. Stores now run on `sql`;
// callers init with runPgMigrations() and shut down with closePool(). See NEON_MIGRATION_PLAN.md.
export { sql, getPool, peekPool, closePool, pgPlaceholders } from "./pg.js";
export { runPgMigrations, getPgSchemaVersion, dropAllPgTables, PG_LATEST_VERSION } from "./pg-schema.js";
export { resetTestDb, closeTestDb } from "./pg-test.js";
export { getPgDbStats, pgIntegrityCheck, runPgMaintenance } from "./pg-maintenance.js";

// Search
export type { SearchIndexEntry, SearchResult, CodeSymbol, SymbolSearchResult, SymbolType } from "./search-store.js";
export { indexSnapshotContent, searchSnapshotContent, clearSearchIndex, getSearchIndexStats, indexSymbols, searchSymbols, clearSymbols, getSymbolStats, extractSymbols } from "./search-store.js";
export type { GitHubFetchResult, ParsedGitHubUrl } from "./github.js";
export { parseGitHubUrl, fetchGitHubRepo } from "./github.js";

// Billing
export type { Account, ApiKey, BillingTier, ProgramEntitlement, UsageRecord, UsageSummary, TierLimits, ProgramName, PersistenceOp, PersistenceCreditRecord, PersistencePackId } from "./billing-types.js";
export type { QuotaCheck, SystemStats, AccountSummary, RecentActivity, ApiEndpointUsage, ApiStatusUsage, AccountApiAnalyticsSummary, UsageDayBucket } from "./billing-store.js";
export { TIER_LIMITS, ALL_PROGRAMS, PERSISTENCE_CREDIT_COSTS, PERSISTENCE_CREDIT_PACKS, PERSISTENCE_MIN_TIER, SUITE_MONTHLY_PERSISTENCE_CREDITS, exceedsFileSizeLimit, exceedsFileCountLimit } from "./billing-types.js";
export {
  createAccount,
  getAccount,
  getAccountByEmail,
  markAccountEmailVerified,
  updateAccountProfile,
  deleteAccount,
  updateAccountTier,
  updateAccountTierIfCurrent,
  getAccountPaidPlanId,
  updateAccountPaidPlanId,
  createApiKey,
  resolveApiKey,
  revokeApiKey,
  revokeAccountAccessSurfaces,
  listApiKeys,
  enableProgram,
  disableProgram,
  getEntitlements,
  isProgramEnabled,
  recordUsage,
  getUsageSummary,
  getUsageByDay,
  getMonthlySnapshotCount,
  getProjectCount,
  checkQuota,
  getSystemStats,
  listAllAccounts,
  getRecentActivity,
  recordApiCall,
  getApiCallSummary,
  getRestUsageSummary,
} from "./billing-store.js";
export type { RestUsageSummary } from "./billing-store.js";

// Funnel & Seats
export type { FunnelStage, FunnelEventType, FunnelEvent, SeatRole, Seat, PlanFeature, PlanDefinition, UpgradePrompt } from "./funnel-types.js";
export { SEAT_LIMITS, resolveSeatLimit, PLAN_CATALOG, PLAN_FEATURES, ACTIVATION_THRESHOLD, ENGAGEMENT_THRESHOLD, CHURN_RISK_DAYS } from "./funnel-types.js";
export type { FunnelMetrics } from "./funnel-store.js";
export {
  inviteSeat,
  acceptSeat,
  revokeSeat,
  getSeat,
  getActiveSeats,
  getAllSeats,
  getSeatByEmail,
  getSeatCount,
  trackEvent,
  getAccountEvents,
  getLatestEvent,
  getEventsByType,
  resolveStage,
  generateUpgradePrompt,
  getFunnelMetrics,
} from "./funnel-store.js";

// Growth & revenue snapshot (data source for the ME-01 readiness score)
export type { GrowthSnapshot } from "./growth-store.js";
export { getGrowthSnapshot } from "./growth-store.js";

// Payment receipts — settled H1 cash payments (WO-19 revenue-mrr-tracker)
export type { PaymentReceipt, PaymentProvider, SettledRevenue } from "./payment-receipts-store.js";
export { recordSettledPayment, getSettledRevenue } from "./payment-receipts-store.js";

// Payment funnel — x402 onboarding program Phase 0 (challenges issued, $0 probe settlements)
export type { PaymentFunnelEventKind, PaymentFunnelEventInput, PaymentFunnelStats } from "./payment-funnel-store.js";
export { recordPaymentFunnelEvent, getPaymentFunnelStats } from "./payment-funnel-store.js";

// Compensation ledger — WO-20 phase 3 (H2): money moved, work didn't.
export type { CompensationEntry, CompensationReason, CompensationStatus, RecordCompensationInput } from "./compensation-store.js";
export {
  recordCompensationOwed,
  claimCompensationForCredit,
  revertCompensationClaim,
  resolveCompensation,
  getCompensationSummary,
  getTotalCompensationOwed,
  listOwedCompensation,
  listOwedCompensationForAccount,
} from "./compensation-store.js";

// Webhooks
export type { WebhookEventType, Webhook, WebhookDelivery, RetryCandidate } from "./webhook-store.js";
export { VALID_WEBHOOK_EVENTS, MAX_RETRY_ATTEMPTS, RETRY_BACKOFF_BASE_MS } from "./webhook-store.js";
export {
  createWebhook,
  listWebhooks,
  getWebhook,
  deleteWebhook,
  updateWebhookActive,
  getActiveWebhooksForEvent,
  recordDelivery,
  getDeliveries,
  signPayload,
  dispatchWebhookEvent,
  computeNextRetryAt,
  getPendingRetries,
  clearRetrySchedule,
  getDeadLetters,
  processRetryQueue,
} from "./webhook-store.js";

// Generation Versions
export type { GenerationVersion, VersionFile, FileDiff, VersionDiff } from "./version-store.js";
export {
  saveGenerationVersion,
  listGenerationVersions,
  getGenerationVersion,
  diffGenerationVersions,
} from "./version-store.js";

// GitHub Token Management
export type { GitHubToken } from "./github-token-store.js";
export {
  saveGitHubToken,
  getGitHubTokens,
  getGitHubTokenDecrypted,
  deleteGitHubToken,
  markTokenUsed,
  markTokenInvalid,
  markTokenValidated,
} from "./github-token-store.js";

// Sentry Connection Management (app_32 — debug wired to real incidents)
export type { SentryConnection, SentryConnectionSecrets } from "./sentry-token-store.js";
export {
  saveSentryConnection,
  getSentryConnections,
  getSentryConnectionDecrypted,
  getSentryConnectionsForProject,
  deleteSentryConnection,
  markSentryConnectionUsed,
  markSentryConnectionInvalid,
} from "./sentry-token-store.js";

// Provider Credential Management (app_33 — optimization live meter; generalized,
// see pg-schema.ts v46 for why this isn't a third bespoke token-store mirror)
export type { LlmProvider, ProviderCredential, ProviderCredentialSecrets } from "./provider-credential-store.js";
export {
  saveProviderCredential,
  getProviderCredentials,
  getProviderCredentialDecrypted,
  getProviderCredentialsForRepo,
  deleteProviderCredential,
  markProviderCredentialUsed,
  markProviderCredentialInvalid,
} from "./provider-credential-store.js";

// Tier Audit
export type { TierChange, ProrationResult } from "./tier-audit.js";
export {
  logTierChange,
  getTierHistory,
  getLastTierChange,
  calculateProration,
} from "./tier-audit.js";

// Hub-and-spoke product entitlements (docs/saas-strategy/APPLICATION_BUILD_STRATEGY.md)
export type { Entitlement, EntitlementSource } from "./entitlements.js";
export { grantEntitlement, hasEntitlement, listEntitlements } from "./entitlements.js";

// Repo subscriptions + the durable watch queue (docs/saas-strategy/
// APPLICATION_BUILD_STRATEGY.md substrate table)
export type { RepoSubscription } from "./repo-subscriptions.js";
export { subscribeRepo, unsubscribeRepo, listSubscriptionsForRepo, listSubscriptionsForAccount, listSubscriptionsForProduct, getRepoSubscription, setLatestSnapshot } from "./repo-subscriptions.js";
export type { WatchJobPayload, WatchJobHandler, PollTickHandler } from "./watch-queue.js";
export { enqueueWatchJob, registerWatchWorker, schedulePollTick, registerPollTickWorker, stopWatchQueue } from "./watch-queue.js";

// Persistence metering (add-on, metered on top of paid/suite)
export type { MeterResult, PersistenceSpendDayBucket } from "./persistence-metering.js";
export {
  getPersistenceBalance,
  canUsePersistence,
  addPersistenceCredits,
  applySuiteMonthlyGrant,
  meterPersistenceOp,
  getPersistenceLedger,
  getPersistenceSpendByDay,
} from "./persistence-metering.js";

// Project memory
export type { MemoryKind, MemoryEntry } from "./memory-store.js";
export {
  MEMORY_KINDS,
  MEMORY_CONTENT_MAX,
  MEMORY_SOURCE_MAX,
  MEMORY_PROJECT_CAP,
  addMemoryEntry,
  listMemoryEntries,
  countMemoryEntries,
  getMemoryProject,
} from "./memory-store.js";

// OAuth
export type { GitHubTokenResponse, GitHubUser, GoogleTokenResponse, GoogleUser } from "./oauth-store.js";
export {
  createOAuthState,
  consumeOAuthState,
  createAuthCode,
  consumeAuthCode,
  getGitHubAuthUrl,
  exchangeGitHubCode,
  getGitHubUser,
  getAccountByGitHubId,
  linkGitHubId,
  upsertAccountByGitHub,
  getGoogleAuthUrl,
  exchangeGoogleCode,
  getGoogleUser,
  getAccountByGoogleId,
  linkGoogleId,
  upsertAccountByGoogle,
} from "./oauth-store.js";

// Admin sessions (bug check F2): random, expiring admin-elevation tokens
export type { AdminSessionSource } from "./admin-session-store.js";
export {
  createAdminSession,
  isValidAdminSession,
  revokeAdminSession,
  accountHasSocialIdentity,
} from "./admin-session-store.js";

// Email Notifications
export type { EmailTemplate, EmailMessage, EmailDelivery, EmailProvider } from "./email-store.js";
export {
  renderTemplate,
  recordEmailDelivery,
  getEmailDeliveries,
  getEmailDelivery,
  setEmailProvider,
  getEmailProvider,
  consoleEmailProvider,
  sendEmail,
  sendSeatInvitation,
  sendWelcomeEmail,
  sendUpgradeConfirmation,
  sendUsageAlert,
  sendApiKeyNotification,
} from "./email-store.js";

// Disputes (WO-08 dispute-lifecycle) — webhook-ingested DisputeRecords +
// append-only transition ledger. Structural types; the strongly-typed state
// machine lives in @axis/agentic-compliance.
export type { StoredDisputeRecord, StoredDisputeTransition } from "./dispute-store.js";
export {
  upsertDispute,
  getDispute,
  listDisputesByAccount,
  logDisputeTransition,
  listDisputeTransitions,
} from "./dispute-store.js";

// Stripe Payments
export type { StripeSubscriptionStatus, StripeSubscription } from "./stripe-store.js";
export {
  priceToTier,
  priceToPlanId,
  upsertSubscription,
  getSubscription,
  getSubscriptionByAccount,
  getActiveSubscriptionByAccount,
  updateSubscriptionStatus,
  listSubscriptionsByAccount,
  deleteSubscription,
  getActiveSubscriptionTier,
} from "./stripe-store.js";

// Usage credit metering (monthly plan credits + overage)
export type { UsageCreditPlanId, UsageCreditSummary, UsageCreditChargeResult, UsageCreditReservation } from "./usage-credit-metering.js";
export {
  creditsFromUsdCents,
  getUsageCreditSummary,
  previewUsageCredits,
  consumeUsageCredits,
  reserveUsageCredits,
  releaseUsageCredits,
  grantUsageCredits,
} from "./usage-credit-metering.js";

// Marketed pricing constants (single source of truth — WO-01 billing-tiers-4)
export type { MarketedTier, MarketedPlanId } from "./pricing-constants.js";
export { MARKETED_TIERS, OVERAGE_USD_PER_CREDIT, OVERAGE_CENTS_PER_CREDIT, REFERRAL_MAX_REDUCTION_RATE, resolveAccountMonthlyPriceCents } from "./pricing-constants.js";
export {
  getIdempotentResult,
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
  pruneIdempotencyKeys,
} from "./idempotency-store.js";
export type { IdempotentRecord } from "./idempotency-store.js";

// Credit-pack top-ups — one-shot persistence-credit purchases routed through PAI'D.
export type { CreditPackPurchase, CreditPackStatus, CreditPackCatalogEntry } from "./credit-pack-store.js";
export {
  listCreditPackCatalog,
  getCreditPack,
  recordPendingPurchase,
  markPurchaseSucceeded,
  getPurchaseBySession,
  listPurchasesByAccount,
} from "./credit-pack-store.js";

// One-shot digital-kit purchases (Crawler Visibility Kit) routed through PAI'D.
export type { KitPurchase, KitPurchaseStatus, KitCatalogEntry } from "./kit-purchase-store.js";
export {
  CRAWLER_VISIBILITY_KIT,
  listKitCatalog,
  getKitProduct,
  recordPendingKitPurchase,
  markKitPurchaseSucceeded,
  getKitPurchaseBySession,
  listKitPurchasesByAccount,
  accountOwnsKit,
} from "./kit-purchase-store.js";

// money_01 — subscription checkouts, tracked so their settlement is joinable
// and a webhook can write a real payment_receipts row for real subscription money.
export type { SubscriptionPurchase, SubscriptionPurchaseStatus } from "./subscription-purchase-store.js";
export {
  recordPendingSubscription,
  markSubscriptionSucceeded,
  getSubscriptionPurchaseBySession,
  listSubscriptionPurchasesByAccount,
  getLastSucceededPurchase,
} from "./subscription-purchase-store.js";

// 24h shared scrape cache (Firecrawl dedup across the network)
export type { CachedScrape, ScrapeCacheStats } from "./scrape-cache-store.js";
export {
  normalizeUrl,
  getCachedScrape,
  putCachedScrape,
  cleanupExpiredScrapes,
  getScrapeCacheStats,
} from "./scrape-cache-store.js";

// Free Firecrawl page pool (100 pages/account/month, scrape + crawl)
export type { FreeScrapeConsumption, FreeScrapePoolStatus } from "./free-scrape-pool-store.js";
export {
  FREE_SCRAPE_POOL_MONTHLY,
  consumeFreeScrapes,
  getFreeScrapePoolStatus,
} from "./free-scrape-pool-store.js";

// Free trial mode (temporary, owner-triggered: every program/tool free, no payment gate)
export type { TrialWindow } from "./trial-mode.js";
export { getTrialWindow, isFreeTrialActive } from "./trial-mode.js";

// Referral System
export type { ReferralCode, ReferralConversion, ReferralCredits, ReferralTokenUsageModifier } from "./referral-store.js";
export {
  REWARD_MILLICENTS,
  MAX_EARNED_MILLICENTS,
  createReferralCode,
  lookupReferralCode,
  getReferralCodes,
  recordReferralConversion,
  getReferralConversionCount,
  getReferralCredits,
  getReferralTokenUsageModifier,
  recordPaidCall,
  consumeFreeCall,
  applyReferralDiscount,
  buildIncentivesSummary,
} from "./referral-store.js";

// MCP usage telemetry (persistent per-call tracking)
export type {
  McpUsageInput,
  McpUsageRow,
  McpUsageWindows,
  McpUsageSummary,
  McpNewVsReturning,
} from "./mcp-usage-store.js";
export {
  recordMcpUsage,
  getMcpUsageWindows,
  getMcpUsageSummary,
  getMcpUsageNewVsReturning,
  getRecentMcpUsage,
} from "./mcp-usage-store.js";

// The agentic-commerce index (pg-schema.ts v48): aggregate-only reads of
// mcp_usage plus the weekly single-instance claim / publish / latest read.
export type {
  McpUsageAggregate,
  AgenticCommerceIndexStatus,
  AgenticCommerceIndexClaim,
  StoredAgenticCommerceIndex,
} from "./agentic-commerce-index-store.js";
export {
  aggregateMcpUsageForIndex,
  getAgenticCommerceIndexStatus,
  claimAgenticCommerceIndexPeriod,
  publishAgenticCommerceIndex,
  getLatestAgenticCommerceIndex,
  getLatestPublishedAgenticCommerceEdition,
} from "./agentic-commerce-index-store.js";

// Closer — revenue pipeline persistence (pg-schema.ts v47). Facts only: no
// stage/next_action is stored, both are derived by @axis/revops on read.
export type {
  StoredProspect,
  StoredEvent,
  ProspectWithEvents,
  CreateProspectInput,
} from "./revops-store.js";
export {
  createProspect,
  getProspect,
  enrichProspect,
  appendEvent,
  listEvents,
  loadPipeline,
  countProspects,
} from "./revops-store.js";
