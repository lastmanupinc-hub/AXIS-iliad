/**
 * Tests for mpp.ts — mppx Machine Payments Protocol integration
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import { Challenge } from "mppx";
import { chargeMpp, resetMppxCache, minorUnitsToDecimal } from "./mpp.js";
import { resolveAgentMode, priceForMode, getPricingTier, build402NegotiationBody, PRICING_TIERS, computeLargeBodySurchargeCents, LARGE_BODY_SURCHARGE_FREE_CAP_BYTES, LARGE_BODY_SURCHARGE_HARD_CEILING_BYTES } from "./mpp.js";
import { resolveAuth } from "./billing.js";
import { METERED_MCP_TOOLS } from "./mcp-runtime.js";
import { ErrorCode } from "./logger.js";
import { resetTestDb } from "@axis/snapshots";

// ---------------------------------------------------------------------------
// Minimal HTTP server helpers
// ---------------------------------------------------------------------------

function startServer(): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      chargeMpp(req, res, {
        amount: "100",
        currency: "usd",
        decimals: 2,
        description: "Axis' Iliad - $1.00",
        meta: { test: "true" },
      }).then((result) => {
        if (!result || result.status === 402) return;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server)); // OS-assigned port
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

function serverPort(server: http.Server): number {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return addr.port;
}

interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

async function fetchFrom(
  server: http.Server,
  path: string,
  opts?: FetchOptions,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const port = serverPort(server);
  const url = "http://127.0.0.1:" + port + path;
  const method = opts?.method ?? "POST";
  const hasBody = method !== "GET" && method !== "HEAD";
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", ...(opts?.headers ?? {}) },
    ...(hasBody ? { body: opts?.body ?? JSON.stringify({ repo_url: "https://github.com/test/repo" }) } : {}),
  });
  const ct = res.headers.get("content-type") ?? "";
  const body =
    ct.includes("application/json") || ct.includes("problem+json")
      ? await res.json()
      : await res.text();
  return { status: res.status, headers: res.headers, body };
}

// ---------------------------------------------------------------------------
// chargeMpp - no STRIPE_SECRET_KEY
// ---------------------------------------------------------------------------

describe("chargeMpp -- no STRIPE_SECRET_KEY", () => {
  beforeEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    resetMppxCache();
  });

  it("returns null when STRIPE_SECRET_KEY is not set", async () => {
    const req = { headers: {}, method: "POST" } as unknown as http.IncomingMessage;
    const res = { writeHead: () => {}, end: () => {} } as unknown as http.ServerResponse;
    const result = await chargeMpp(req, res, {
      amount: "100",
      currency: "usd",
      decimals: 2,
      description: "test",
      meta: {},
    });
    expect(result).toBeNull();
  });

  // WO-03: the previously-silent "not configured" path (mpp.ts's null-instance
  // branch) must now be observable in logs.
  it("emits a '[MPP] not configured' warn (path (a) is now observable)", async () => {
    const originalTestLogs = process.env.AXIS_ENABLE_TEST_LOGS;
    process.env.AXIS_ENABLE_TEST_LOGS = "1";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const req = { headers: {}, method: "POST" } as unknown as http.IncomingMessage;
      const res = { writeHead: () => {}, end: () => {} } as unknown as http.ServerResponse;
      const result = await chargeMpp(req, res, {
        amount: "100",
        currency: "usd",
        decimals: 2,
        description: "test",
        meta: {},
      });
      expect(result).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/\[MPP\] not configured/));
    } finally {
      warnSpy.mockRestore();
      if (originalTestLogs === undefined) delete process.env.AXIS_ENABLE_TEST_LOGS;
      else process.env.AXIS_ENABLE_TEST_LOGS = originalTestLogs;
    }
  });
});

// ---------------------------------------------------------------------------
// chargeMpp - with STRIPE_SECRET_KEY (Stripe SPT)
// ---------------------------------------------------------------------------

describe("chargeMpp -- with STRIPE_SECRET_KEY (Stripe SPT)", () => {
  let server: http.Server;

  beforeEach(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    delete process.env.TEMPO_RECIPIENT_ADDRESS;
    resetMppxCache();
    server = await startServer();
  });

  afterEach(async () => {
    await stopServer(server);
    delete process.env.STRIPE_SECRET_KEY;
    resetMppxCache();
  });

  it("returns HTTP 402 when no payment credential is presented", async () => {
    const { status } = await fetchFrom(server, "/analyze");
    expect(status).toBe(402);
  });

  it("response body follows MPP RFC 9457 format (paymentauth.org)", async () => {
    const { body } = await fetchFrom(server, "/analyze");
    expect((body as Record<string, unknown>).type).toBe(
      "https://paymentauth.org/problems/payment-required",
    );
    expect((body as Record<string, unknown>).title).toBe("Payment Required");
    expect((body as Record<string, unknown>).status).toBe(402);
  });

  it("response body includes a challengeId", async () => {
    const { body } = await fetchFrom(server, "/analyze");
    expect(typeof (body as Record<string, unknown>).challengeId).toBe("string");
    expect(((body as Record<string, unknown>).challengeId as string).length).toBeGreaterThan(0);
  });

  it("response Content-Type is application/problem+json (RFC 9457)", async () => {
    const { headers } = await fetchFrom(server, "/analyze");
    const ct = headers.get("content-type") ?? "";
    expect(ct).toContain("problem+json");
  });

  it("response includes WWW-Authenticate header with stripe scheme", async () => {
    const { headers } = await fetchFrom(server, "/analyze");
    const auth = headers.get("www-authenticate") ?? "";
    expect(auth.toLowerCase()).toContain("stripe");
  });

  it("returns a new unique challengeId on each request", async () => {
    const { body: b1 } = await fetchFrom(server, "/analyze");
    const { body: b2 } = await fetchFrom(server, "/analyze");
    const id1 = (b1 as Record<string, unknown>).challengeId;
    const id2 = (b2 as Record<string, unknown>).challengeId;
    expect(id1).not.toBe(id2);
  });

  it("GET requests also return 402 challenge", async () => {
    const { status } = await fetchFrom(server, "/analyze", { method: "GET", body: undefined });
    expect(status).toBe(402);
  });
});

// ---------------------------------------------------------------------------
// chargeMpp - with TEMPO_RECIPIENT_ADDRESS
// ---------------------------------------------------------------------------

describe("chargeMpp -- with TEMPO_RECIPIENT_ADDRESS", () => {
  let server: http.Server;

  beforeEach(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    process.env.TEMPO_RECIPIENT_ADDRESS = "0xDeAdBeEf00000000000000000000000000000001";
    resetMppxCache();
    server = await startServer();
  });

  afterEach(async () => {
    await stopServer(server);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.TEMPO_RECIPIENT_ADDRESS;
    resetMppxCache();
  });

  it("returns 402 with both stripe and tempo in WWW-Authenticate", async () => {
    const { headers } = await fetchFrom(server, "/analyze");
    const auth = (headers.get("www-authenticate") ?? "").toLowerCase();
    expect(auth).toContain("stripe");
    expect(auth).toContain("tempo");
  });
});

// ---------------------------------------------------------------------------
// chargeMpp - the challenge asks for the overage, not 100x it (bug check F1)
// ---------------------------------------------------------------------------
//
// ChargeOptions.amount is in minor units (cents, decimals 2) -- that is what
// settleOverageCash passes. mppx's request schemas treat `amount` as a DECIMAL
// amount and scale it by `decimals` (viem parseUnits), so handing mppx "300"
// cents asked for $300 on Stripe and 300 USDC on Tempo. Each rail's challenge
// must carry cents x 10^(decimals - 2) base units: 300 on Stripe (decimals 2),
// 3,000,000 on Tempo (decimals 6) -- the same figure the 402 JSON body's
// x402.amount states (standard_cents * 10_000).

function startServerCharging(cents: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      void chargeMpp(req, res, { amount: String(cents), currency: "usd", decimals: 2, description: "overage" });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function challengeAmounts(server: http.Server): Promise<Record<string, string>> {
  const res = await fetch("http://127.0.0.1:" + serverPort(server) + "/analyze", { method: "POST", body: "{}" });
  await res.text();
  expect(res.status).toBe(402);
  const out: Record<string, string> = {};
  for (const c of Challenge.fromHeadersList(res.headers)) out[c.method] = String(c.request.amount);
  return out;
}

describe("chargeMpp -- challenge amount is the overage on every rail (F1)", () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    if (server) await stopServer(server);
    server = undefined;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.TEMPO_RECIPIENT_ADDRESS;
    resetMppxCache();
  });

  it("Stripe alone: 300 cents is challenged as 300 base units ($3.00), not $300", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    delete process.env.TEMPO_RECIPIENT_ADDRESS;
    resetMppxCache();
    server = await startServerCharging(300);
    const amounts = await challengeAmounts(server);
    expect(amounts.stripe).toBe(String(300 * 10 ** (2 - 2)));
  });

  it("both rails: Stripe 300 cents -> 300; Tempo (decimals 6) -> 3,000,000 (= x402.amount)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    process.env.TEMPO_RECIPIENT_ADDRESS = "0xDeAdBeEf00000000000000000000000000000001";
    resetMppxCache();
    server = await startServerCharging(300);
    const amounts = await challengeAmounts(server);
    expect(amounts.stripe).toBe(String(300 * 10 ** (2 - 2)));
    expect(amounts.tempo).toBe(String(300 * 10 ** (6 - 2)));
    expect(amounts.tempo).toBe(String(300 * 10_000));
  });

  it("sub-dollar and single-cent overages keep their exact value; Stripe is offered only from its $0.50 minimum", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    process.env.TEMPO_RECIPIENT_ADDRESS = "0xDeAdBeEf00000000000000000000000000000001";
    resetMppxCache();
    for (const cents of [1, 15, 49, 50, 1234]) {
      server = await startServerCharging(cents);
      const amounts = await challengeAmounts(server);
      expect(amounts.tempo).toBe(String(cents * 10_000));
      // mppx's stripe.charge canOffer drops Stripe under Stripe's own minimum.
      expect(amounts.stripe).toBe(cents >= 50 ? String(cents) : undefined);
      await stopServer(server);
      server = undefined;
    }
  });

  it("Stripe alone under its minimum: no unpayable challenge, the caller's own 402 answers (null)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    delete process.env.TEMPO_RECIPIENT_ADDRESS;
    resetMppxCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() } as unknown as http.ServerResponse;
    const result = await chargeMpp({} as http.IncomingMessage, res, { amount: "15", currency: "usd", decimals: 2 });
    expect(result).toBeNull();
    expect((res.writeHead as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("chargeMpp -- a decimal amount is refused, never charged (F1)", () => {
  afterEach(() => { delete process.env.STRIPE_SECRET_KEY; resetMppxCache(); });
  it("returns null and writes no challenge for amount '1.00'", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_mpp_tests";
    resetMppxCache();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const req = {} as http.IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() } as unknown as http.ServerResponse;
    const result = await chargeMpp(req, res, { amount: "1.00", currency: "usd", decimals: 2 });
    expect(result).toBeNull();
    expect((res.writeHead as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("minorUnitsToDecimal (F1)", () => {
  it("converts minor units to the decimal amount mppx scales", () => {
    expect(minorUnitsToDecimal("300", 2)).toBe("3");
    expect(minorUnitsToDecimal("50", 2)).toBe("0.5");
    expect(minorUnitsToDecimal("1", 2)).toBe("0.01");
    expect(minorUnitsToDecimal("1234", 2)).toBe("12.34");
    expect(minorUnitsToDecimal("0", 2)).toBe("0");
    expect(minorUnitsToDecimal("7", 0)).toBe("7");
  });
  it("refuses anything that is not a whole number of minor units", () => {
    expect(() => minorUnitsToDecimal("1.00", 2)).toThrow();
    expect(() => minorUnitsToDecimal("-5", 2)).toThrow();
    expect(() => minorUnitsToDecimal("", 2)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// resolveAuth - X-Axis-Key fallback
// ---------------------------------------------------------------------------

describe("resolveAuth -- X-Axis-Key fallback", () => {
  beforeEach(async () => { await resetTestDb(); });

  it("returns anonymous when neither Authorization nor X-Axis-Key is present", async () => {
    const req = { headers: {} } as unknown as http.IncomingMessage;
    const result = await resolveAuth(req);
    expect(result.anonymous).toBe(true);
  });

  it("returns invalid (not anonymous) when X-Axis-Key contains an invalid key", async () => {
    const req = {
      headers: { "x-axis-key": "invalid_key_that_does_not_exist" },
    } as unknown as http.IncomingMessage;
    const result = await resolveAuth(req);
    expect(result.anonymous).toBe(false);
    expect(result.account).toBeNull();
  });

  it("returns anonymous when X-Axis-Key is empty string", async () => {
    const req = {
      headers: { "x-axis-key": "" },
    } as unknown as http.IncomingMessage;
    const result = await resolveAuth(req);
    expect(result.anonymous).toBe(true);
  });

  it("prefers Authorization: Bearer over X-Axis-Key when both present", async () => {
    const req = {
      headers: {
        authorization: "Bearer invalid_bearer_token",
        "x-axis-key": "also_invalid",
      },
    } as unknown as http.IncomingMessage;
    const result = await resolveAuth(req);
    // Authorization header takes precedence; invalid key -> not anonymous
    expect(result.anonymous).toBe(false);
    expect(result.account).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ErrorCode enum
// ---------------------------------------------------------------------------

describe("ErrorCode.PAYMENT_REQUIRED", () => {
  it("is defined and equals PAYMENT_REQUIRED string", () => {
    expect(ErrorCode.PAYMENT_REQUIRED).toBe("PAYMENT_REQUIRED");
  });
});

// ─── Engineer tier (E0): X-Agent-Mode: engineer as a 3rd MPP mode ───
describe("X-Agent-Mode: engineer tier", () => {
  function reqWithMode(mode?: string): http.IncomingMessage {
    return { headers: mode ? { "x-agent-mode": mode } : {} } as unknown as http.IncomingMessage;
  }

  it("resolveAgentMode parses engineer / lite / standard", () => {
    expect(resolveAgentMode(reqWithMode("engineer"))).toBe("engineer");
    expect(resolveAgentMode(reqWithMode("lite"))).toBe("lite");
    expect(resolveAgentMode(reqWithMode("standard"))).toBe("standard");
    expect(resolveAgentMode(reqWithMode())).toBe("standard");
  });

  it("resolveAgentMode normalizes a duplicated (array) X-Agent-Mode header", () => {
    const req = { headers: { "x-agent-mode": ["engineer", "lite"] } } as unknown as http.IncomingMessage;
    expect(resolveAgentMode(req)).toBe("engineer");
  });

  it("priceForMode returns the engineer price when a tool defines one", () => {
    const tier = getPricingTier("iliad_object_storage");
    expect(tier.engineer_cents).toBe(5);
    expect(priceForMode(tier, "engineer")).toBe(5);
    expect(priceForMode(tier, "standard")).toBe(tier.standard_cents);
    expect(priceForMode(tier, "lite")).toBe(tier.lite_cents);
  });

  it("priceForMode falls back to standard for tools without an engineer price (flag is always safe)", () => {
    const tier = getPricingTier("iliad_analytics");
    expect(tier.engineer_cents).toBeUndefined();
    expect(priceForMode(tier, "engineer")).toBe(tier.standard_cents);
  });

  it("the 402 body advertises the engineer tier only when present", () => {
    const withEng = build402NegotiationBody("iliad_web_search");
    const eng = (withEng.pricing as Record<string, unknown>).engineer as Record<string, unknown> | undefined;
    expect(eng).toBeDefined();
    expect(eng!.amount_cents).toBe(25);
    expect(String(eng!.how)).toContain("X-Agent-Mode: engineer");

    const withoutEng = build402NegotiationBody("iliad_analytics");
    expect((withoutEng.pricing as Record<string, unknown>).engineer).toBeUndefined();
  });

  it("every engineer_cents is a STRICT premium over standard (no inverted/under-charging ladder)", () => {
    for (const tier of Object.values(PRICING_TIERS)) {
      if (tier.engineer_cents !== undefined) {
        // An engineer tier must cost more than standard — otherwise X-Agent-Mode:
        // engineer under-charges. Only price tiers whose engineer behavior ships.
        expect(tier.engineer_cents, `${tier.tool} engineer_cents must exceed standard_cents`).toBeGreaterThan(tier.standard_cents);
        expect(tier.engineer_description, `${tier.tool} engineer_description`).toBeTruthy();
      }
    }
  });

  it("only the IMPLEMENTED engineer tools carry an engineer price", () => {
    const priced = Object.values(PRICING_TIERS).filter(t => t.engineer_cents !== undefined).map(t => t.tool).sort();
    // Built engineer tiers in the integrated tier: E1-E3, E5, E6, E8, E9 (8 tools).
    // E4 (vector) is Neon-blocked; E7/E10/E11/E12 unbuilt. Pinned so an unbuilt
    // tool can't silently advertise/charge an engineer price.
    expect(priced).toEqual([
      "analyze_files",
      "analyze_repo",
      "iliad_code_sandbox",
      "iliad_document_parsing",
      "iliad_embeddings",
      "iliad_hygiene",
      "iliad_llm_inference",
      "iliad_object_storage",
      "iliad_speech_to_text",
      "iliad_text_to_speech",
      "iliad_transactional_email",
      "iliad_vector_database",
      "iliad_web_search",
      "prepare_agentic_purchasing",
    ]);
  });
});

describe("build402NegotiationBody — canonical fields (H2.5)", () => {
  it("always includes upgrade_url, pointing at the same PAI'D destination as payment_url/checkout_url — never the dead legacy /v1/checkout", () => {
    const body = build402NegotiationBody("analyze_repo");
    expect(typeof body.upgrade_url).toBe("string");
    expect(body.upgrade_url).toBe(body.payment_url);
    expect(String(body.upgrade_url)).not.toContain("/v1/checkout");
  });

  it("includes upgrade_url regardless of budget/options — the ~20 REST + MCP call sites that spread this shape all inherit it for free", () => {
    const withBudget = build402NegotiationBody("iliad_web_search", { budget_per_run_cents: 25, spending_window: "per_call" });
    const withOptions = build402NegotiationBody("iliad_web_search", undefined, { message: "custom", referral_token: "ref-1" });
    expect(typeof withBudget.upgrade_url).toBe("string");
    expect(typeof withOptions.upgrade_url).toBe("string");
  });
});

// The x402 foundation's real, spec-defined discovery mechanism (specs/extensions/
// bazaar.md, verified against the foundation's own TypeScript types this session) —
// NOT a well-known file. Resource servers embed discovery info directly in the 402
// body; facilitators catalog it from there.
describe("build402NegotiationBody — bazaar discovery extension (x402 foundation spec)", () => {
  it("omits the bazaar field entirely when no bazaar info is supplied — never fabricates one", () => {
    const body = build402NegotiationBody("analyze_repo");
    expect(body.bazaar).toBeUndefined();
  });

  it("emits the real bazaar extension shape when the caller supplies real tool info", () => {
    const body = build402NegotiationBody("analyze_repo", undefined, {
      bazaar: {
        toolName: "analyze_repo",
        description: "Analyze a GitHub repository.",
        inputSchema: { type: "object", required: ["github_url"], properties: { github_url: { type: "string" } } },
        example: { github_url: "https://github.com/expressjs/express" },
      },
    });
    const bazaar = body.bazaar as Record<string, unknown>;
    expect(bazaar.key).toBe("bazaar");
    const info = bazaar.info as Record<string, unknown>;
    const input = info.input as Record<string, unknown>;
    expect(input.type).toBe("mcp");
    expect(input.toolName).toBe("analyze_repo");
    expect(input.description).toBe("Analyze a GitHub repository.");
    // The spec REQUIRES inputSchema — this must be the real schema, not a placeholder.
    expect(input.inputSchema).toEqual({ type: "object", required: ["github_url"], properties: { github_url: { type: "string" } } });
    expect(input.example).toEqual({ github_url: "https://github.com/expressjs/express" });
    // schema.required must list inputSchema as a spec-required field, per the
    // foundation's own McpDiscoveryExtension type.
    const schema = bazaar.schema as { required: string[] };
    expect(schema.required).toContain("input");
  });

  it("omits example/output/description when not supplied, but always includes the required inputSchema", () => {
    const body = build402NegotiationBody("iliad_web_search", undefined, {
      bazaar: { toolName: "iliad_web_search", inputSchema: { type: "object" } },
    });
    const bazaar = body.bazaar as { info: { input: Record<string, unknown> } };
    expect(bazaar.info.input.toolName).toBe("iliad_web_search");
    expect(bazaar.info.input.inputSchema).toEqual({ type: "object" });
    expect(bazaar.info.input.description).toBeUndefined();
    expect(bazaar.info.input.example).toBeUndefined();
  });
});

describe("computeLargeBodySurchargeCents (H-x402-cycle-25 DEVELOP)", () => {
  const MB = 1024 * 1024;

  it("charges nothing at or under the free cap", () => {
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_FREE_CAP_BYTES)).toBe(0);
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_FREE_CAP_BYTES - 1)).toBe(0);
    expect(computeLargeBodySurchargeCents(1024)).toBe(0);
  });

  it("scales with the amount over the free cap, rounding up to whole MB", () => {
    // Exactly 1 MB over -> 2 cents/MB * 1 MB = 2 cents.
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_FREE_CAP_BYTES + MB)).toBe(2);
    // A partial MB over still rounds UP to a full MB, never undercharges.
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_FREE_CAP_BYTES + 1)).toBe(2);
    // 10 MB over -> 20 cents.
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_FREE_CAP_BYTES + 10 * MB)).toBe(20);
  });

  it("returns null (no amount unlocks it) beyond the hard ceiling", () => {
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_HARD_CEILING_BYTES + 1)).toBeNull();
    expect(computeLargeBodySurchargeCents(LARGE_BODY_SURCHARGE_HARD_CEILING_BYTES)).not.toBeNull();
  });
});

describe("build402NegotiationBody — priceOverrideCents (H-x402-cycle-25 DEVELOP)", () => {
  it("uses the override for standard/lite/x402.amount instead of the tool's PRICING_TIERS lookup", () => {
    const body = build402NegotiationBody("large_body_surcharge", undefined, { priceOverrideCents: 20 });
    expect(body.price).toBe("0.20");
    expect(body.lite_price).toBe("0.20");
    const pricing = body.pricing as { standard: { amount_cents: number }; lite: { amount_cents: number } };
    expect(pricing.standard.amount_cents).toBe(20);
    expect(pricing.lite.amount_cents).toBe(20);
    const x402 = body.x402 as { amount: string };
    expect(x402.amount).toBe(String(20 * 10_000));
  });

  it("feeds the SAME override into negotiation math, not a re-derived PRICING_TIERS.default lookup", () => {
    // Before wiring negotiatePrice's own tierOverride param, this would have
    // silently re-looked-up "large_body_surcharge" (unregistered -> falls
    // back to PRICING_TIERS.default) and negotiated against THAT price
    // instead of the real 20-cent surcharge just displayed above.
    const body = build402NegotiationBody("large_body_surcharge", { budget_per_run_cents: 20 }, { priceOverrideCents: 20 });
    const negotiation = body.negotiation as { amount_cents: number; accepted: boolean };
    expect(negotiation.amount_cents).toBe(20);
    expect(negotiation.accepted).toBe(true);
  });

  it("without an override, behaves exactly as before (getPricingTier lookup)", () => {
    const body = build402NegotiationBody("analyze_repo", undefined, {});
    const tier = getPricingTier("analyze_repo");
    expect(body.price).toBe((tier.standard_cents / 100).toFixed(2));
  });
});

// 2026-07-28: PRICING_TIERS.ping_payment shipped at standard_cents/lite_cents:
// 0.5 and broke production the same day. Every real call charges through
// settleOverageCash into recordPaymentFunnelEvent's amount_cents column
// (packages/snapshots/src/pg-schema.ts: `amount_cents INTEGER NOT NULL`), and
// Postgres rejects a fractional cent outright — "invalid input syntax for type
// integer: 0.5". Nothing upstream of that insert validated the price could
// ever reach the database; the full test suite (run in CI, not the narrow
// single-file runs used to verify the change) was the first thing to catch it.
//
// This is the check that should catch it next time, before merge. No entry in
// PRICING_TIERS may price a tool at a fractional cent — every consumer of this
// registry assumes whole-cent integers all the way to the database.
describe("PRICING_TIERS — no tool prices at a fractional cent", () => {
  it("every standard_cents and lite_cents value is a whole number", () => {
    const fractional: string[] = [];
    for (const [name, tier] of Object.entries(PRICING_TIERS)) {
      if (!Number.isInteger(tier.standard_cents)) fractional.push(`${name}.standard_cents = ${tier.standard_cents}`);
      if (!Number.isInteger(tier.lite_cents)) fractional.push(`${name}.lite_cents = ${tier.lite_cents}`);
      if (tier.engineer_cents !== undefined && !Number.isInteger(tier.engineer_cents)) {
        fractional.push(`${name}.engineer_cents = ${tier.engineer_cents}`);
      }
    }
    expect(fractional, `fractional-cent prices found: ${fractional.join(", ")}`).toEqual([]);
  });
});

// ─── Every metered tool must carry an EXPLICIT price ────────────────
// getPricingTier() falls back to PRICING_TIERS.default ($0.50) for any tool
// with no entry of its own. That fallback is silent: a newly-metered tool
// ships billing real money at a price nobody chose, and nothing fails. This
// is the guard the 2026-08-26 reprice added — the default stays as a runtime
// safety net (throwing in a live charge path would be worse), but it can no
// longer be reached by a REGISTERED metered tool without CI saying so.
describe("PRICING_TIERS covers every metered tool explicitly", () => {
  it("no metered tool silently inherits PRICING_TIERS.default", () => {
    const inheriting = METERED_MCP_TOOLS.filter((t) => PRICING_TIERS[t] === undefined);
    expect(
      inheriting,
      `these metered tools have no PRICING_TIERS entry and would silently bill at the ` +
        `$${(PRICING_TIERS.default.standard_cents / 100).toFixed(2)} default: ${inheriting.join(", ")}`,
    ).toEqual([]);
  });

  it("the flagship programs are priced above the single-bundle tools (work performed, not a flat rate)", () => {
    const std = (t: string) => getPricingTier(t).standard_cents;
    // analyze_* spans all 21 programs; closer/deploy are one bundle each.
    expect(std("analyze_repo")).toBeGreaterThan(std("closer"));
    expect(std("analyze_files")).toBeGreaterThan(std("deploy"));
    // and every flagship must beat the default, or the default is doing the pricing
    for (const t of ["analyze_repo", "analyze_files", "prepare_agentic_purchasing"]) {
      expect(std(t), `${t} must be priced above the generic default`).toBeGreaterThan(
        PRICING_TIERS.default.standard_cents,
      );
    }
  });
});

// U2: the Tempo rail settles pathUSD on testnet (mppx's default there), USDC on
// mainnet; the 402 body must name the asset it will actually settle.
describe("build402NegotiationBody -- the Tempo asset is named as settled (U2)", () => {
  afterEach(() => { delete process.env.TEMPO_TESTNET; delete process.env.TEMPO_RECIPIENT_ADDRESS; });
  const rail = (b: Record<string, unknown>) =>
    (b.payment_rails as Array<{ scheme: string; asset?: string; summary: string }>).find((r) => r.scheme === "mppx/tempo")!;

  it("testnet: pathUSD in x402.asset and the rail", () => {
    process.env.TEMPO_TESTNET = "true";
    process.env.TEMPO_RECIPIENT_ADDRESS = "0xDeAdBeEf00000000000000000000000000000001";
    const body = build402NegotiationBody("analyze_repo") as Record<string, unknown>;
    expect((body.x402 as { asset: string }).asset).toBe("pathUSD");
    expect(rail(body).asset).toBe("pathUSD");
    expect(rail(body).summary).toContain("pathUSD on tempo-testnet");
  });

  it("mainnet: USDC", () => {
    process.env.TEMPO_RECIPIENT_ADDRESS = "0xDeAdBeEf00000000000000000000000000000001";
    const body = build402NegotiationBody("analyze_repo") as Record<string, unknown>;
    expect((body.x402 as { asset: string }).asset).toBe("USDC");
    expect(rail(body).asset).toBe("USDC");
  });
});
