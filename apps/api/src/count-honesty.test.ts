import { describe, it, expect } from "vitest";
import { TOTAL_GENERATORS, TOTAL_PROGRAMS, GENERATOR_PROGRAMS, isFreeGenerator, FREE_GENERATOR_COUNT } from "@axis/generator-core";
import { TIER_LIMITS } from "@axis/snapshots";
import { MCP_TOOL_COUNT, ENDPOINT_COUNT } from "./counts.js";
import { deriveMcpToolCatalog } from "./mcp-tool-impls.js";
import { PRICING_TIERS } from "@axis/mpp";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { visible, htmlWithMetaContent, programClaims, generatorClaims, toolClaims, endpointClaims } from "./count-extractors.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// apps/api/src -> repo root
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Extractors live in count-extractors.ts — ONE implementation shared by every
// honesty guard (this file, launch-claims, strategic-docs-honesty,
// counts-consistency). They used to be copy-pasted per guard, four near-identical
// PROG_ADJ/GEN_ADJ sets free to drift apart. The CORPORA stay separate per
// SPEC-12; only the extraction logic is shared.

function indexHtmlText(): string {
  return htmlWithMetaContent(readFileSync(join(ROOT, "apps", "web", "index.html"), "utf8"));
}

// Read once per run, not once per test. Nine tests call docs(), and each call
// re-walked apps/web/src and re-read every .tsx (109 of them at the time of
// writing) plus the four fixed files — ~1000 redundant reads per run. That made
// the whole suite scale with the web app's file count against a fixed 5s
// per-test budget, and the endpoint-count test started failing at 5354ms under
// CI load while passing on an idle machine: a flake that looks like a content
// regression. The files cannot change mid-run, so caching is safe and fixes the
// cause rather than raising the budget and waiting for it to be outgrown again.
let docsCache: Array<{ name: string; text: string }> | null = null;

function docs(): Array<{ name: string; text: string }> {
  if (docsCache) return docsCache;
  const out = [
    { name: "README.md", text: readFileSync(join(ROOT, "README.md"), "utf8") },
    // The public SEO/JSON-LD surface (og:title, twitter:title, SoftwareApplication
    // description) carried a stale "140 Artifacts" for weeks with no guard (R1.1).
    { name: "apps/web/index.html", text: indexHtmlText() },
    // GitHub-visible, linked directly from the production ExamplesPage -- carried
    // "86 artifacts across 18 programs" (README.json) and a mutually-inconsistent
    // "102 artifacts across 18 programs" (README.md) for weeks, both wrong (R1.6).
    { name: "examples/README.md", text: readFileSync(join(ROOT, "examples", "README.md"), "utf8") },
    { name: "examples/README.json", text: readFileSync(join(ROOT, "examples", "README.json"), "utf8") },
  ];
  const webSrc = join(ROOT, "apps", "web", "src");
  for (const rel of readdirSync(webSrc, { recursive: true }) as unknown as string[]) {
    if (typeof rel === "string" && rel.endsWith(".tsx")) {
      out.push({ name: `apps/web/src/${rel.replace(/\\/g, "/")}`, text: readFileSync(join(webSrc, rel), "utf8") });
    }
  }
  docsCache = out;
  return out;
}

// est_02 (2026-08-22): the derived non-estate count — what apps/web/src/config.ts's
// TOOL_COUNT (and every web-copy "{TOOL_COUNT} MCP Tools" rendering of it) is
// SUPPOSED to equal now that estate-flagged tools exist as a concept, per
// docs/ESTATE_FEDERATION_STRATEGY.md §4.4/§5.3's "derived non-estate count"
// resolution. Zero MCP_TOOLS entries carry `_meta.estate` yet, so this equals
// MCP_TOOL_COUNT today — the guards below are correct now AND once a real
// estate tool exists, not just now.
function nonEstateToolCount(): number {
  return deriveMcpToolCatalog().filter((t) => !t.estate).length;
}

describe("count honesty — docs/UI match the code (A4)", () => {
  it("every advertised MCP/public tool count equals the non-estate tool count (what web copy actually renders)", () => {
    const expected = nonEstateToolCount();
    const bad: string[] = [];
    for (const { name, text } of docs()) {
      for (const n of toolClaims(visible(text))) if (n !== expected) bad.push(`${name}: ${n} (expected ${expected})`);
    }
    expect(bad).toEqual([]);
  });

  it("every advertised endpoint count equals ENDPOINT_COUNT", () => {
    const bad: string[] = [];
    for (const { name, text } of docs()) {
      for (const n of endpointClaims(visible(text))) if (n !== ENDPOINT_COUNT) bad.push(`${name}: ${n} (expected ${ENDPOINT_COUNT})`);
    }
    expect(bad).toEqual([]);
  });

  // The data layer migrated SQLite → Neon Postgres (see NEON_MIGRATION_PLAN.md); the
  // better-sqlite3 dep was removed in A7. Any SQLite/better-sqlite3/FTS5 in user-facing
  // docs is now a falsehood about the architecture. Guard README + the web UI against it.
  it("no stale SQLite/better-sqlite3/FTS5 data-layer claims (the store is Neon Postgres)", () => {
    const bad: string[] = [];
    for (const { name, text } of docs()) {
      for (const m of text.matchAll(/\b(?:SQLite|better-sqlite3|FTS5)\b/gi)) bad.push(`${name}: "${m[0]}"`);
    }
    expect(bad).toEqual([]);
  });

  // H-Phase-A cycle 15 fixed WebResearchPage.tsx's pricing badge/error strings, which
  // wrongly claimed a "100 free pages/month" pool for the single-page SCRAPE tool —
  // that pool only exists for the separate multi-page CRAWL tool (iliad_web_research_crawl).
  // Cycle 17 found the exact same false claim survived in the page's own signed-out
  // banner, three lines the cycle-15 sweep didn't reach — this page had zero test
  // coverage at the time, which is exactly how a sibling string like this slips through.
  it("WebResearchPage.tsx makes no free-page-pool claim (that pool belongs only to the crawl tool)", () => {
    const page = docs().find((d) => d.name === "apps/web/src/pages/tools/WebResearchPage.tsx")!.text;
    expect(page).not.toMatch(/\d+\s+(?:free\s+)?pages?\s+(?:per|\/)\s+(?:month|account)/i);
    expect(page).not.toMatch(/free per account/i);
  });

  it("every GLOBAL generator/artifact/output total equals TOTAL_GENERATORS (split-markup, reversed, table)", () => {
    const bad: string[] = [];
    for (const { name, text } of docs()) {
      for (const n of generatorClaims(visible(text))) if (n !== TOTAL_GENERATORS) bad.push(`${name}: ${n} (expected ${TOTAL_GENERATORS})`);
    }
    expect(bad).toEqual([]);
  });

  it("every GLOBAL program total equals TOTAL_PROGRAMS (split-markup, reversed, table)", () => {
    const bad: string[] = [];
    for (const { name, text } of docs()) {
      for (const n of programClaims(visible(text))) if (n !== TOTAL_PROGRAMS) bad.push(`${name}: ${n} (expected ${TOTAL_PROGRAMS})`);
    }
    expect(bad).toEqual([]);
  });

  // H-Phase-A cycle 12: a numeric count matching MCP_TOOL_COUNT (the check above)
  // doesn't catch a hand-typed NAME list quietly drifting from the real catalog —
  // this exact "correct total, incomplete enumeration" shape hit README.md's
  // "Free MCP tools" line (wrong on 2 tools' auth requirement, missing 2 others)
  // and ForAgentsPage.tsx's "Your 37 MCP Tools" list (36 names for a 37 header) in
  // the same cycle. Both now checked directly against deriveMcpToolCatalog(), the
  // same real source cycles 8/10/11 already made every other tool-list surface
  // derive from — so a 38th tool or a changed auth/pricing flag fails CI here
  // instead of waiting for the next audit cycle to notice.
  it("README.md's free-tools line names every tool that is actually free AND no-auth", () => {
    const readme = docs().find((d) => d.name === "README.md")!.text;
    const trulyFreeNoAuth = deriveMcpToolCatalog().filter((t) => t.pricing === "free" && !t.auth_required);
    const missing = trulyFreeNoAuth.filter((t) => !readme.includes(t.name)).map((t) => t.name);
    expect(missing, `README.md's free-tools line is missing: ${missing.join(", ")}`).toEqual([]);
  });

  it("ForAgentsPage.tsx's tool list names every one of the real NON-ESTATE MCP tools", () => {
    // est_02: this page is the human webapp's tool list — the owner directive
    // excludes estate tools from it specifically, so completeness is judged
    // against the non-estate subset, not the full catalog. An estate tool
    // being ABSENT here is correct, not a gap.
    const page = docs().find((d) => d.name === "apps/web/src/pages/ForAgentsPage.tsx")!.text;
    const nonEstate = deriveMcpToolCatalog().filter((t) => !t.estate);
    const missing = nonEstate.filter((t) => !page.includes(t.name)).map((t) => t.name);
    expect(missing, `ForAgentsPage.tsx's tool list is missing: ${missing.join(", ")}`).toEqual([]);
  });

  it("ForAgentsPage.tsx's tool list names NO estate-flagged tool — the split pinned in the other direction (STRATEGY.md §4: 'both directions')", () => {
    const page = docs().find((d) => d.name === "apps/web/src/pages/ForAgentsPage.tsx")!.text;
    const estateTools = deriveMcpToolCatalog().filter((t) => t.estate);
    const leaked = estateTools.filter((t) => page.includes(t.name)).map((t) => t.name);
    expect(leaked, `ForAgentsPage.tsx's tool list wrongly names estate tool(s): ${leaked.join(", ")}`).toEqual([]);
  });
});

// H-Phase-A cycle 13: server.json (repo root) is the LIVE MCP registry publish
// manifest read by `mcp-publisher publish` (see LAUNCH_RUNBOOK.md's Step 6),
// and is crawled directly by Smithery/Glama — an 8th hand-typed-catalog-drift
// surface, this one externally visible on the real registry, not just an
// internal doc. Its "programs"/"generators"/"tools" counts and "free_tools"
// array are all hand-maintained; guard them the same way README.md and
// ForAgentsPage.tsx were locked down in cycle 12.
describe("server.json (MCP registry manifest) matches the live code", () => {
  function serverJsonMeta(): { programs: number; generators: number; tools: number; free_tools: string[] } {
    const raw = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8")) as {
      _meta: Record<string, { programs: number; generators: number; tools: number; free_tools: string[] }>;
    };
    return raw._meta["io.github.lastmanupinc-hub/axis-iliad"];
  }

  it("programs/generators/tools counts match TOTAL_PROGRAMS/TOTAL_GENERATORS/MCP_TOOL_COUNT", () => {
    const meta = serverJsonMeta();
    expect(meta.programs).toBe(TOTAL_PROGRAMS);
    expect(meta.generators).toBe(TOTAL_GENERATORS);
    expect(meta.tools).toBe(MCP_TOOL_COUNT);
  });

  it("free_tools names every tool that is actually free", () => {
    const meta = serverJsonMeta();
    const realFree = deriveMcpToolCatalog().filter((t) => t.pricing === "free").map((t) => t.name);
    const missing = realFree.filter((name) => !meta.free_tools.includes(name));
    expect(missing, `server.json's free_tools is missing: ${missing.join(", ")}`).toEqual([]);
  });
});

// H-Phase-A cycle 14: ExamplesPage.tsx hand-duplicates analyze_repo's
// engineer-tier price (AXIS_PKG_COST = 25) with no cross-check — currently
// correct, but the same unguarded-duplicate-source-of-truth shape fixed for
// pricing-constants.test.ts's 6 web pages in cycle 13, on a 7th page that
// mirrors @axis/mpp's PRICING_TIERS instead of MARKETED_TIERS.
describe("ExamplesPage.tsx drift guard vs @axis/mpp PRICING_TIERS", () => {
  it("AXIS_PKG_COST matches analyze_repo's real engineer-tier price", () => {
    const page = readFileSync(join(ROOT, "apps", "web", "src", "pages", "ExamplesPage.tsx"), "utf8");
    const m = /AXIS_PKG_COST = (\d+)/.exec(page);
    expect(m, "ExamplesPage.tsx: AXIS_PKG_COST constant not found").not.toBeNull();
    const engineerCents = PRICING_TIERS.analyze_repo.engineer_cents;
    expect(engineerCents, "PRICING_TIERS.analyze_repo.engineer_cents is not set").toBeDefined();
    expect(Number(m![1])).toBe(engineerCents! / 100);
  });
});

// H-Phase-A cycle 18: DocsPage.tsx's hand-maintained PROGRAM_DOCS table had
// drifted from the real manifest across 5 of 20 programs (search/skills/
// superpowers/mcp/artifacts all understated their real generatorCount, one
// — skills — additionally naming output files that don't exist at all). The
// page's own OutputsSection separately claims "all {ARTIFACT_COUNT}
// generators", which the table's own counts summed to 129, not 142 —
// self-contradicting on the live page. Guarded here (not in a web-side test)
// since @axis/generator-core can't be imported from the web bundle.
describe("DocsPage.tsx PROGRAM_DOCS drift guard vs @axis/generator-core", () => {
  function realOutputCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const program of Object.values(GENERATOR_PROGRAMS)) counts[program] = (counts[program] ?? 0) + 1;
    return counts;
  }

  it("every program's generatorCount matches its real output-file count", () => {
    const page = readFileSync(join(ROOT, "apps", "web", "src", "pages", "DocsPage.tsx"), "utf8");
    const realCounts = realOutputCounts();
    const entryPattern = /name: "([a-z-]+)",[\s\S]{0,1000}?generatorCount: (\d+),/g;
    const found: Record<string, number> = {};
    let m: RegExpExecArray | null;
    while ((m = entryPattern.exec(page)) !== null) found[m[1]] = Number(m[2]);

    expect(Object.keys(found).length, "DocsPage.tsx: no PROGRAM_DOCS entries matched").toBeGreaterThan(0);
    expect(Object.keys(found).length, "DocsPage.tsx: PROGRAM_DOCS entry count doesn't match the real program count").toBe(Object.keys(realCounts).length);
    for (const [program, count] of Object.entries(found)) {
      expect(realCounts[program], `DocsPage.tsx: "${program}" is not a real program in GENERATOR_PROGRAMS`).toBeDefined();
      expect(count, `DocsPage.tsx: "${program}" generatorCount is ${count}, real count is ${realCounts[program]}`).toBe(realCounts[program]);
    }
  });

  it("PROGRAM_DOCS's generatorCount values sum to TOTAL_GENERATORS", () => {
    const page = readFileSync(join(ROOT, "apps", "web", "src", "pages", "DocsPage.tsx"), "utf8");
    const entryPattern = /generatorCount: (\d+),/g;
    let sum = 0;
    let m: RegExpExecArray | null;
    while ((m = entryPattern.exec(page)) !== null) sum += Number(m[1]);
    expect(sum).toBe(TOTAL_GENERATORS);
  });
});

// ─── WO-F5: web single-source config + pinned package copy ──────────────────
// apps/web/src/config.ts is the ONE module web pages may take catalog counts
// and API origins from. Its counts are pinned (importing the API package would
// drag the generator registry into the browser bundle), so this suite reads the
// file and fails CI when a pin drifts from the live value — the same
// pin-plus-guard pattern counts.ts uses for MCP_TOOL_COUNT/ENDPOINT_COUNT.
// It also guards the pinned program totals in leaf packages that cannot import
// @axis/generator-core (@axis/snapshots plan copy, @axis/mpp lite copy).

const WEB_SRC = join(ROOT, "apps", "web", "src");

function webFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  for (const rel of readdirSync(WEB_SRC, { recursive: true }) as unknown as string[]) {
    if (typeof rel !== "string") continue;
    const abs = join(WEB_SRC, rel);
    if (!statSync(abs).isFile()) continue;
    out.push({ rel: rel.replace(/\\/g, "/"), text: readFileSync(abs, "utf8") });
  }
  return out;
}

function webConfigConst(name: string): number {
  const src = readFileSync(join(WEB_SRC, "config.ts"), "utf8");
  const m = src.match(new RegExp(`export const ${name} = (\\d+);`));
  if (!m) throw new Error(`apps/web/src/config.ts: missing pinned const ${name}`);
  return Number(m[1]);
}

describe("web config.ts is the single source and matches the code (WO-F5)", () => {
  it("web PROGRAM_COUNT equals TOTAL_PROGRAMS", () => {
    expect(webConfigConst("PROGRAM_COUNT")).toBe(TOTAL_PROGRAMS);
  });

  it("web ARTIFACT_COUNT equals TOTAL_GENERATORS", () => {
    expect(webConfigConst("ARTIFACT_COUNT")).toBe(TOTAL_GENERATORS);
  });

  it("web TOOL_COUNT equals the non-estate tool count (est_02 — derived-non-estate-count semantics, STRATEGY.md §5.3)", () => {
    expect(webConfigConst("TOOL_COUNT")).toBe(nonEstateToolCount());
  });

  it("web ENDPOINT_COUNT equals ENDPOINT_COUNT", () => {
    expect(webConfigConst("ENDPOINT_COUNT")).toBe(ENDPOINT_COUNT);
  });

  // Free tier is ARTIFACT-level: every program ships free artifacts, so this
  // is now "programs that have a free tier" (all of them) rather than a count
  // of wholly-free programs. Derived from FREE_GENERATORS, not from
  // TIER_LIMITS.free.programs — that list is the ENTITLEMENT catalog and is a
  // deliberately separate axis now.
  it("web FREE_PROGRAM_COUNT equals the number of programs with a free artifact", () => {
    const programsWithFree = new Set(
      Object.entries(GENERATOR_PROGRAMS).filter(([path]) => isFreeGenerator(path)).map(([, program]) => program),
    );
    expect(webConfigConst("FREE_PROGRAM_COUNT")).toBe(programsWithFree.size);
  });

  // H-Phase-A cycle 16: ExamplesPage.tsx hand-typed "12 files" for the free tier (real:
  // 16) and "89 files" for Pro (real: 126, off both the free-file miscount AND its own
  // separate 16-vs-17-program error) — plus named a file, copilot-instructions.md, that
  // doesn't exist in GENERATOR_PROGRAMS at all. FREE_FILE_COUNT is now pinned here
  // against the real manifest so neither side of that split can drift again.
  it("web FREE_FILE_COUNT equals the real free artifact count", () => {
    const realFreeFileCount = Object.keys(GENERATOR_PROGRAMS).filter((path) => isFreeGenerator(path)).length;
    expect(webConfigConst("FREE_FILE_COUNT")).toBe(realFreeFileCount);
  });

  it("the legacy onrender API host appears nowhere in apps/web/src", () => {
    const bad = webFiles()
      .filter((f) => f.text.includes("axis-api-6c7z.onrender.com"))
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });

  it("the legacy onrender API host appears nowhere in the published @axis/sdk (R2.1)", () => {
    // @axis/sdk defaulted to the legacy Render hostname until R2.1 -- caught while
    // preparing it for a real npm publish, where a stale default would ship to
    // every consumer who doesn't pass an explicit baseUrl.
    const sdkSrc = join(ROOT, "packages", "sdk", "src");
    const bad = (readdirSync(sdkSrc) as string[])
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => ({ f, text: readFileSync(join(sdkSrc, f), "utf8") }))
      .filter(({ text }) => text.includes("axis-api-6c7z.onrender.com"))
      .map(({ f }) => f);
    expect(bad).toEqual([]);
  });

  it("the canonical API origin is hardcoded only in config.ts", () => {
    const bad = webFiles()
      .filter((f) => f.rel !== "config.ts" && f.text.includes("api.iliad.trustfabric.ai"))
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });
});

describe("pinned program totals in leaf packages match TOTAL_PROGRAMS (WO-F5)", () => {
  it("@axis/snapshots plan copy (\"All N programs\" / \"All N\") is current", () => {
    const src = readFileSync(join(ROOT, "packages", "snapshots", "src", "funnel-types.ts"), "utf8");
    const ns = [...src.matchAll(/\bAll (\d+)\b/g)].map((m) => Number(m[1]));
    expect(ns.length).toBeGreaterThan(0);
    for (const n of ns) expect(n).toBe(TOTAL_PROGRAMS);
  });

  // Lite mode is retired (2026-08-25), so the "(N of M programs)" scope claim
  // no longer appears in analyze_repo/analyze_files' lite copy — zero rows is
  // now the expected state, not a broken scan. Any row that DOES survive is
  // still checked, so a reintroduced scope claim can't go stale silently.
  it("@axis/mpp lite copy (\"N of M programs\"), where it still exists, is current", () => {
    const src = readFileSync(join(ROOT, "packages", "mpp", "src", "index.ts"), "utf8");
    for (const m of src.matchAll(/\((\d+) of (\d+) programs\)/g)) {
      expect(Number(m[1])).toBe(TIER_LIMITS.free.programs.length);
      expect(Number(m[2])).toBe(TOTAL_PROGRAMS);
    }
  });

  // The free-artifact count is a published number (LAUNCH_CLAIMS.yaml
  // free_tier_generators) that no extractor guards — count-extractors.ts's
  // GENERATOR_FLOOR of 95 makes a "47 artifacts free" claim invisible to every
  // corpus scan. This pins it directly so 47 cannot drift the way 16 did.
  it("FREE_GENERATOR_COUNT equals the real free artifact count", () => {
    const real = Object.keys(GENERATOR_PROGRAMS).filter((path) => isFreeGenerator(path)).length;
    expect(FREE_GENERATOR_COUNT).toBe(real);
  });

  it("every program has at least one free artifact (the free tier's core promise)", () => {
    const withFree = new Set(
      Object.entries(GENERATOR_PROGRAMS).filter(([path]) => isFreeGenerator(path)).map(([, program]) => program),
    );
    const missing = [...new Set(Object.values(GENERATOR_PROGRAMS))].filter((p) => !withFree.has(p));
    expect(missing, `programs with no free artifact: ${missing.join(", ")}`).toEqual([]);
  });

  // H-Phase-A cycle 14: this "enumerate all N programs" phrasing is a
  // SEPARATE literal from the "(N of M programs)" pattern above, in the
  // universal 402 negotiation body returned for every metered tool call
  // (build402NegotiationBody's free_alternatives) — it drifted to 18 (stale)
  // while the check above, matching a different regex, never saw it.
  it("@axis/mpp's 402-body program count (\"enumerate all N programs\") is current", () => {
    const src = readFileSync(join(ROOT, "packages", "mpp", "src", "index.ts"), "utf8");
    const rows = [...src.matchAll(/enumerate all (\d+) programs/g)];
    expect(rows.length).toBeGreaterThan(0);
    for (const m of rows) expect(Number(m[1])).toBe(TOTAL_PROGRAMS);
  });
});

// ─── Programs-page output lists (Phase T finding, 2026-07-27) ────
//
// The guards above pin scalar COUNTS. Nothing pinned the per-program filename
// LISTS, and ProgramsPage.tsx hand-typed them — so they drifted until 37 of
// the 97 advertised filenames had no generator behind them at all. The free
// `skills` program was the worst case: all five advertised names were
// fictional (`copilot-instructions.md`, `cursor-rules.md`, `windsurf-rules.md`,
// `aider-conventions.md`, `ai-onboarding.md`) while the generator actually
// emits AGENTS.md / CLAUDE.md / .cursorrules / workflow-pack.md /
// policy-pack.md / model-cascade.md — zero overlap, on the tier a new customer
// sees first.
//
// `outputs` is a product claim ("this is what you get"), unlike the sibling
// `keywords` field which is marketing copy and is deliberately NOT checked
// here. This suite makes the claim un-driftable.

describe("ProgramsPage output lists match the generator manifest", () => {
  /** Filenames each program really emits, grouped from the single source of truth. */
  function realOutputsByProgram(): Record<string, string[]> {
    const byProgram: Record<string, string[]> = {};
    for (const [file, program] of Object.entries(GENERATOR_PROGRAMS)) {
      (byProgram[program] ||= []).push(file);
    }
    return byProgram;
  }

  /** Parse `id: "x", … outputs: [...]` pairs straight out of the page source. */
  function pageOutputsByProgram(): Record<string, string[]> {
    const src = readFileSync(join(ROOT, "apps", "web", "src", "programs.ts"), "utf8");
    const out: Record<string, string[]> = {};
    // Non-greedy across the block so each id binds to its OWN outputs array.
    for (const m of src.matchAll(/id:\s*"([a-z-]+)",[\s\S]*?outputs:\s*\[([^\]]*)\]/g)) {
      const [, id, body] = m;
      out[id] = [...body.matchAll(/"([^"]+)"/g)].map((f) => f[1]);
    }
    return out;
  }

  it("advertises every program that exists, and no program that doesn't", () => {
    const real = realOutputsByProgram();
    const page = pageOutputsByProgram();
    expect(Object.keys(page).sort()).toEqual(Object.keys(real).sort());
  });

  it("advertises no filename that no generator produces", () => {
    const real = realOutputsByProgram();
    const page = pageOutputsByProgram();
    const fictional: string[] = [];
    for (const [program, files] of Object.entries(page)) {
      for (const f of files) {
        if (!real[program]?.includes(f)) fictional.push(`${program}: ${f}`);
      }
    }
    expect(fictional, `Programs page advertises filenames no generator emits:\n${fictional.join("\n")}`).toEqual([]);
  });

  it("lists each program's outputs exactly, in manifest order", () => {
    const real = realOutputsByProgram();
    const page = pageOutputsByProgram();
    for (const [program, files] of Object.entries(real)) {
      expect(page[program], `program "${program}"`).toEqual(files);
    }
  });

  it("every advertised filename is a real generator key (cross-check against the flat registry)", () => {
    const allRealFiles = new Set(Object.keys(GENERATOR_PROGRAMS));
    const page = pageOutputsByProgram();
    for (const files of Object.values(page)) {
      for (const f of files) expect(allRealFiles.has(f), `unknown generator output "${f}"`).toBe(true);
    }
  });
});

// Bug check F10: README's lite price, the root package.json's artifact count
// and the hand-typed per-tool prices in handlers.ts disagreed with
// PRICING_TIERS / counts. Held here so they cannot drift again.
describe("prices and counts outside the guarded docs (F10)", () => {
  const tiers = (Array.isArray(PRICING_TIERS) ? PRICING_TIERS : Object.values(PRICING_TIERS)) as Array<{ tool: string; standard_cents: number; lite_cents: number }>;
  const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

  it("the root package.json description states ARTIFACT_COUNT", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { description: string };
    expect(pkg.description).toContain(`into ${TOTAL_GENERATORS} deterministic`);
  });

  it("README's lite row states the real range of non-zero lite prices", () => {
    const lite = tiers.map((t) => t.lite_cents).filter((c) => c > 0);
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const row = readme.split("\n").find((l) => l.startsWith("| **Lite mode**"))!;
    expect(row).toContain(`${usd(Math.min(...lite))}–${usd(Math.max(...lite))}`);
  });

  it("handlers.ts carries no hand-typed '$x.xx/call standard' tool prices", () => {
    const src = readFileSync(join(ROOT, "apps", "api", "src", "handlers.ts"), "utf8");
    expect(src).not.toMatch(/pricing: "\$\d+\.\d\d\/call standard/);
    expect(src).not.toMatch(/Lite mode from \$\d/);
  });
});
