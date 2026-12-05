import { RpcError } from '../rpc/errors.js';
import { readBody, type HttpTrace } from './fetch.js';

/** How much of GitHub's release list is read at most. */
const LIST_MAX_BYTES = 8 * 1024 * 1024;

/** The error codes a release list reports with (Litefin's, Splendid's). */
export interface ReleaseErrorCodes {
  Unreachable: string;
  BadResponse: string;
  RateLimited: string;
}

/**
 * One page of a GitHub repository's releases (`<api>/releases?per_page=100`), parsed but not checked: the caller keeps
 * only what it recognises. `name` is the project, for messages ("the Litefin repository has moved").
 */
export async function fetchGithubReleases(api: string, trace: HttpTrace, o: { codes: ReleaseErrorCodes; name: string }): Promise<unknown[]> {
  const url = `${api}/releases?per_page=100`;
  const body = await trace(new URL(url).host, `GET ${url}`, async () => {
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'lg-dev-manager-bridge' },
      });
    } catch (e) {
      throw new RpcError(o.codes.Unreachable, 'Couldn’t reach GitHub. Is this computer online?', `${url}: ${(e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new RpcError(o.codes.BadResponse, `GitHub says the ${o.name} repository has moved; the bridge needs an update.`, `${url} → ${res.headers.get('location') ?? '?'}`);
    }
    // Primary limit (x-ratelimit-remaining: 0) and secondary limits (retry-after, or 429).
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));
    if (limited) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const after = Number(res.headers.get('retry-after'));
      const at = reset ? new Date(reset * 1000) : after ? new Date(Date.now() + after * 1000) : null;
      const when = at ? ` Try again after ${at.toLocaleTimeString()}.` : ' Try again in a while.';
      await res.body?.cancel().catch(() => {});
      throw new RpcError(o.codes.RateLimited, `GitHub’s limit for this network was reached (60 requests an hour).${when}`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new RpcError(o.codes.BadResponse, `GitHub answered HTTP ${res.status}.`, url);
    }
    const data = await readBody(res, LIST_MAX_BYTES).catch(() => {
      throw new RpcError(o.codes.BadResponse, 'GitHub’s answer is unexpectedly large.', url);
    });
    return data.toString('utf8');
  });
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new RpcError(o.codes.BadResponse, 'GitHub’s answer isn’t valid JSON.', url);
  }
  if (!Array.isArray(json)) throw new RpcError(o.codes.BadResponse, 'GitHub’s answer isn’t a list of releases.', url);
  return json;
}

/** The repository's file download prefix for a GitHub API base (`https://api.github.com/repos/<owner>/<repo>`). */
export function githubRepo(api: string): { api: string; apiOrigin: string; downloadPrefix: string } {
  const clean = api.replace(/\/+$/, '');
  const u = new URL(clean);
  const m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(u.pathname);
  if (!m) throw new Error(`Not a GitHub repository API URL: ${api}`);
  // api.github.com/repos/<owner>/<repo> → github.com/<owner>/<repo>/releases/download/ (a test server serves both).
  const site = u.hostname === 'api.github.com' ? 'https://github.com' : u.origin;
  return { api: clean, apiOrigin: u.origin, downloadPrefix: `${site}/${m[1]}/${m[2]}/releases/download/` };
}
