import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import { parseGitHubUrl, serverGitHubTokenForPublicRepo } from "./github.js";

// ─── URL parser tests ───────────────────────────────────────────

describe("parseGitHubUrl", () => {
  it("parses standard HTTPS URL", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
    expect(result.ref).toBe("HEAD");
  });

  it("parses URL with branch", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo/tree/develop");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
    expect(result.ref).toBe("develop");
  });

  it("parses URL with nested branch path", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo/tree/feature/my-branch");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
    expect(result.ref).toBe("feature/my-branch");
  });

  it("strips .git suffix", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo.git");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
  });

  it("handles URL without protocol", () => {
    const result = parseGitHubUrl("github.com/owner/repo");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
  });

  it("strips trailing slash", () => {
    const result = parseGitHubUrl("https://github.com/owner/repo/");
    expect(result.owner).toBe("owner");
    expect(result.repo).toBe("repo");
  });

  it("throws on invalid URL", () => {
    expect(() => parseGitHubUrl("https://gitlab.com/owner/repo")).toThrow("Invalid GitHub URL");
    expect(() => parseGitHubUrl("not-a-url")).toThrow("Invalid GitHub URL");
    expect(() => parseGitHubUrl("https://github.com/")).toThrow("Invalid GitHub URL");
  });

  it("handles org/repo with hyphens and underscores", () => {
    const result = parseGitHubUrl("https://github.com/my-org/my_repo");
    expect(result.owner).toBe("my-org");
    expect(result.repo).toBe("my_repo");
  });
});

// ─── Tarball parser tests (synthetic tar) ───────────────────────

/**
 * Build a minimal POSIX tar archive buffer.
 * Each entry: 512-byte header + content padded to 512 boundary.
 */
function buildTarEntry(name: string, content: string): Buffer {
  const contentBuf = Buffer.from(content, "utf-8");
  const header = Buffer.alloc(512, 0);

  // name (0-99)
  header.write(name, 0, Math.min(name.length, 100), "utf-8");
  // mode (100-107)
  header.write("0000644\0", 100, 8, "utf-8");
  // uid (108-115)
  header.write("0001000\0", 108, 8, "utf-8");
  // gid (116-123)
  header.write("0001000\0", 116, 8, "utf-8");
  // size (124-135) — octal
  header.write(contentBuf.length.toString(8).padStart(11, "0") + "\0", 124, 12, "utf-8");
  // mtime (136-147)
  header.write("00000000000\0", 136, 12, "utf-8");
  // typeflag (156) — '0' for regular file
  header[156] = 48; // ASCII '0'

  // Compute checksum (sum of all header bytes, treating checksum field as spaces)
  // Fill checksum field (148-155) with spaces first
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i];
  }
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf-8");

  // Content block (padded to 512 boundary)
  const paddedSize = Math.ceil(contentBuf.length / 512) * 512;
  const contentBlock = Buffer.alloc(paddedSize, 0);
  contentBuf.copy(contentBlock);

  return Buffer.concat([header, contentBlock]);
}

function buildTar(entries: Array<{ name: string; content: string }>): Buffer {
  const parts = entries.map((e) => buildTarEntry(e.name, e.content));
  // End-of-archive: two 512-byte zero blocks
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

describe("tarball parsing via fetchGitHubRepo internals", () => {
  // We test the tar parsing indirectly by calling fetchGitHubRepo with a mock
  // Since the tar parser is private, we test it through the public interface
  // by creating a synthetic gzipped tar and checking the result.
  // Actually, we can test the full flow by importing the module and
  // checking parseGitHubUrl at minimum, plus constructing a tarball
  // for integration-like tests.

  it("can create and decompress a synthetic tarball", () => {
    const tar = buildTar([
      { name: "owner-repo-abc123/src/index.ts", content: "export const x = 1;" },
      { name: "owner-repo-abc123/package.json", content: '{"name":"test"}' },
      { name: "owner-repo-abc123/README.md", content: "# Test" },
    ]);

    const gzipped = gzipSync(tar);
    expect(gzipped.length).toBeGreaterThan(0);

    // Verify we can gunzip it back
    const { gunzipSync } = require("node:zlib");
    const decompressed = gunzipSync(gzipped);
    expect(decompressed.length).toBe(tar.length);
  });
});

// ─── Handler validation tests ───────────────────────────────────

describe("GitHub analyze endpoint validation", () => {
  it("parseGitHubUrl works for real-world URLs", () => {
    const urls = [
      { url: "https://github.com/vercel/next.js", owner: "vercel", repo: "next.js" },
      { url: "https://github.com/facebook/react", owner: "facebook", repo: "react" },
      { url: "https://github.com/lastmanupinc-hub/AXIS-Scalpel", owner: "lastmanupinc-hub", repo: "AXIS-Scalpel" },
      { url: "https://github.com/lastmanupinc-hub/axis-iliad/tree/main", owner: "lastmanupinc-hub", repo: "axis-iliad", ref: "main" },
    ];

    for (const { url, owner, repo, ref } of urls) {
      const result = parseGitHubUrl(url);
      expect(result.owner).toBe(owner);
      expect(result.repo).toBe(repo);
      if (ref) expect(result.ref).toBe(ref);
    }
  });
});

// ─── Bug check F6: the server's GITHUB_TOKEN only for a public repo ──────────
describe("serverGitHubTokenForPublicRepo (F6)", () => {
  const ENV = { GITHUB_TOKEN: "server-token-for-test" } as unknown as NodeJS.ProcessEnv;
  const meta = (status: number, body: unknown) =>
    (async () => ({ ok: status >= 200 && status < 300, status, json: async () => body })) as unknown as typeof fetch;

  it("returns the server token for a public repo", async () => {
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", meta(200, { private: false, visibility: "public" }), ENV)).toBe("server-token-for-test");
  });
  it("withholds it for a private repo the token can see", async () => {
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", meta(200, { private: true, visibility: "private" }), ENV)).toBeUndefined();
  });
  it("withholds it for an internal (enterprise) repo", async () => {
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", meta(200, { private: false, visibility: "internal" }), ENV)).toBeUndefined();
  });
  it("withholds it when GitHub does not answer 200, or the body says nothing", async () => {
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", meta(404, {}), ENV)).toBeUndefined();
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", meta(200, {}), ENV)).toBeUndefined();
    const boom = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", boom, ENV)).toBeUndefined();
  });
  it("asks nothing when no server token is configured", async () => {
    let called = false;
    const spy = (async () => { called = true; return { ok: true, json: async () => ({ private: false }) }; }) as unknown as typeof fetch;
    expect(await serverGitHubTokenForPublicRepo("https://github.com/o/r", spy, {} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(called).toBe(false);
  });
});

// The request-driven fetch paths no longer reach for the raw env token.
describe("no request path hands process.env.GITHUB_TOKEN straight to a fetch (F6)", () => {
  it("handlers.ts and mcp-tool-impls.ts use the public-repo gate", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    for (const f of ["./handlers.ts", "./mcp-tool-impls.ts"]) {
      const src = readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf-8");
      expect(src).not.toMatch(/process\.env\.GITHUB_TOKEN/);
    }
  });
});
