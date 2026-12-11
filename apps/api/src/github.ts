// Re-export from shared package
export { parseGitHubUrl, fetchGitHubRepo } from "@axis/snapshots";
export type { GitHubFetchResult, ParsedGitHubUrl } from "@axis/snapshots";
import { parseGitHubUrl } from "@axis/snapshots";

/**
 * The server's own GITHUB_TOKEN, for a request-driven fetch, ONLY when the
 * repository is public (bug check F6). The token may see private repos (its
 * owner's, an org's); handing it to any caller's fetch would let that caller
 * read them. GitHub is asked about the repo with the token itself (so the
 * check does not spend the server's small unauthenticated quota) and the
 * token is returned only for `private: false` (and, where GitHub reports it,
 * `visibility: "public"`). Anything else — private, internal, not found, an
 * error, no token configured — returns undefined, and the fetch then runs
 * without it (a private repo then answers 404, as it would for anyone).
 */
export async function serverGitHubTokenForPublicRepo(
  githubUrl: string,
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const token = env.GITHUB_TOKEN;
  if (!token) return undefined;
  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = parseGitHubUrl(githubUrl));
  } catch {
    return undefined;
  }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "axis-iliad" },
    });
    if (!res.ok) return undefined;
    const meta = (await res.json()) as { private?: unknown; visibility?: unknown };
    if (meta.private !== false) return undefined;
    if (meta.visibility !== undefined && meta.visibility !== "public") return undefined;
    return token;
  } catch {
    return undefined;
  }
}
