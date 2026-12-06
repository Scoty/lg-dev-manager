import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { AppsErrorCodes, MAX_UPLOAD_BYTES, RepoErrorCodes } from '@lgdm/protocol';
import { RpcError } from '../rpc/errors.js';
import type { UploadBudget } from '../rpc/uploads.js';

/**
 * The bridge's guarded web requests, for URLs that come from outside — app entries, custom repositories, release
 * lists: http(s) only (or https only), redirects followed by hand, every hop on a public address (never this computer,
 * the LAN or link-local, checked on the connection itself), and bodies read up to a limit.
 */

/** Logs a network step in the client's console (kind `http`). */
export type HttpTrace = <T>(target: string, command: string, fn: () => Promise<T>) => Promise<T>;
export const untraced: HttpTrace = (_t, _c, fn) => fn();

const MAX_REDIRECTS = 5;

/** Where GitHub keeps release files: its release addresses redirect here with a signature valid for minutes. */
const GITHUB_RELEASE_FILE_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);

/**
 * A GitHub release file's own address: `github.com/<owner>/<repo>/releases/download/<tag>/<file>` or
 * `…/releases/latest/download/<file>`. It never changes, unlike the signed address it redirects to. `anyHost`: the
 * test rig, whose fake GitHub is on 127.0.0.1.
 */
export function isGithubReleaseFile(u: URL, anyHost = false): boolean {
  return (
    (anyHost || (u.protocol === 'https:' && u.host === 'github.com')) &&
    /^\/[^/]+\/[^/]+\/releases\/(?:latest\/download|download\/[^/]+)\/[^/]+$/.test(u.pathname)
  );
}

/** A redirect from a GitHub release file to GitHub's file host: the same file, not another site. */
export function isGithubReleaseHop(from: URL, to: URL): boolean {
  return isGithubReleaseFile(from) && to.protocol === 'https:' && GITHUB_RELEASE_FILE_HOSTS.has(to.host);
}

export type Progress = (p: { stage: 'upload'; percent?: number; text: string }) => void;

/** Loopback, private, link-local and other non-public ranges: never fetched for URLs that came from app entries. */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
  // Documentation ranges (RFC 5737): never real servers.
  ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24],
] as const) NON_PUBLIC.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  // Unspecified, loopback and IPv4-compatible (::a.b.c.d), unique-local, link-local, site-local (old), multicast.
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  // Forms that carry an IPv4 address inside, which may be a private one: NAT64 (well-known and local-use), 6to4,
  // Teredo. Repositories and their downloads are on ordinary addresses, so these are refused outright.
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001::', 32],
  // Documentation (RFC 3849): never real servers.
  ['2001:db8::', 32],
] as const) NON_PUBLIC.addSubnet(net, prefix, 'ipv6');

export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return NON_PUBLIC.check(mapped[1]!, 'ipv4');
  // IPv4-mapped in any other spelling (::ffff:7f00:1, 0:0:0:0:0:ffff:…): the URL parser writes it one way.
  if (isIP(address) === 6) {
    let canonical: string;
    try {
      canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    } catch {
      return true;
    }
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical);
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16);
      const lo = Number.parseInt(hex[2]!, 16);
      return NON_PUBLIC.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
  }
  const family = isIP(address);
  return family === 4 ? NON_PUBLIC.check(address, 'ipv4') : family === 6 ? NON_PUBLIC.check(address, 'ipv6') : true;
}

/**
 * GET a URL that came from an app entry or a release list (icons, screenshots, IPKs): http(s) only, redirects followed
 * by hand, and every hop outside `trustedOrigin` (the configured source itself) must be a public address — no
 * loopback, LAN or link-local.
 */
export async function safeGet(
  href: string,
  timeoutMs: number,
  trustedOrigin?: string,
  stayOn?: string,
  httpsOnly = false,
  /** Only the first bytes of the file (an HTTP Range request; a server may still send all of it). */
  firstBytes?: number,
): Promise<Response> {
  return (await getFollowing(href, timeoutMs, { trustedOrigin, stayOn, httpsOnly, firstBytes })).res;
}

/**
 * The address to keep for `href`: where it ends up after its redirects (a short link like tinyurl.com/…, a GitHub
 * Pages address that moved), or the first GitHub release file on the way (`www.github.com/…` and short links to one
 * included), because the signed address a release file redirects to stops working after a few minutes. Every hop must
 * be https on a public address, like a custom repository itself; `testRig` (LGDM_TEST_ALLOW_LOCAL_REPOS) allows http
 * and local addresses. The answer's body is not read.
 */
export async function finalUrl(href: string, timeoutMs: number, testRig = false): Promise<string> {
  const { res, url, releaseFile } = await getFollowing(href, timeoutMs, { httpsOnly: !testRig, anyHost: testRig });
  await res.body?.cancel().catch(() => {});
  return (releaseFile ?? url).href;
}

/**
 * GET `href`, following its redirects by hand (exported for tests). `releaseFile`: the first hop that was a GitHub
 * release file. `anyHost` (the test rig) skips the public-address checks.
 */
export async function getFollowing(
  href: string,
  timeoutMs: number,
  o: { trustedOrigin?: string; stayOn?: string; httpsOnly?: boolean; anyHost?: boolean; firstBytes?: number },
): Promise<{ res: Response; url: URL; releaseFile?: URL }> {
  const headers: Record<string, string> = { accept: '*/*', ...(o.firstBytes ? { range: `bytes=0-${o.firstBytes - 1}` } : {}) };
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(href);
  let from: URL | undefined;
  let releaseFile: URL | undefined;
  for (let hop = 0; ; hop++) {
    // `stayOn`: a repository's own files — a redirect to another site is refused, not followed (GitHub's release
    // files, which redirect to GitHub's file host, are the one exception).
    if (o.stayOn && url.origin !== o.stayOn && !(from && isGithubReleaseHop(from, url))) {
      throw new RpcError(RepoErrorCodes.BadResponse, 'The repository redirected to another site.', url.href);
    }
    if (url.protocol !== 'https:' && (o.httpsOnly || url.protocol !== 'http:')) {
      throw new RpcError(RepoErrorCodes.BadResponse, o.httpsOnly ? 'Only https links can be followed.' : 'Only http(s) links can be fetched.', url.href);
    }
    const trusted = o.anyHost || url.origin === o.trustedOrigin;
    if (!trusted) await assertPublicHost(url);
    // Outside the trusted source the connection checks the address it actually uses (pinnedGet), so a host that
    // answers DNS with a public address for the check and 127.0.0.1 a moment later still can't reach this computer.
    const res = trusted ? await fetch(url, { redirect: 'manual', signal, headers }) : await pinnedGet(url, signal, headers);
    if (!releaseFile && isGithubReleaseFile(url, o.anyHost)) releaseFile = url;
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return { res, url, ...(releaseFile ? { releaseFile } : {}) };
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new RpcError(RepoErrorCodes.BadResponse, 'Too many redirects.', href);
    from = url;
    url = new URL(location, url);
  }
}

/**
 * Download an IPK into memory (counted against the bridge's upload budget), checking its size and, when known, its
 * sha256. Returns the data and a function that releases the budget.
 */
export async function downloadIpk(
  o: { url: string; id: string; size?: number; sha256?: string; budget: UploadBudget; trustedOrigin?: string; httpsOnly?: boolean; checksumFrom: string },
  progress?: Progress,
  trace: HttpTrace = untraced,
): Promise<{ data: Buffer; sha256: string; done: () => void }> {
  const url = new URL(o.url);
  const expected = o.sha256?.toLowerCase();
  // The budget grows with the bytes actually received, so a missing or wrong content-length can't dodge it.
  const frees: (() => void)[] = [];
  const done = () => frees.splice(0).forEach((f) => f());
  const data = await trace(url.host, `GET ${url.href}`, async () => {
    try {
      const res = await safeGet(url.href, 300_000, o.trustedOrigin, undefined, o.httpsOnly).catch((e: Error) => {
        if (e instanceof RpcError) throw e;
        throw new RpcError(RepoErrorCodes.DownloadFailed, `Couldn't download ${o.id}.`, e.message);
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new RpcError(RepoErrorCodes.DownloadFailed, `Couldn't download ${o.id} (HTTP ${res.status}).`, url.href);
      }
      // content-length is the compressed size when the response is encoded: only trust it for plain bodies.
      const encoded = !!res.headers.get('content-encoding') && res.headers.get('content-encoding') !== 'identity';
      const length = (!encoded && Number(res.headers.get('content-length'))) || o.size || 0;
      if (length > MAX_UPLOAD_BYTES) {
        await res.body.cancel().catch(() => {});
        throw tooBig(o.id);
      }
      return await readBody(res, MAX_UPLOAD_BYTES, (got, chunk) => {
        frees.push(o.budget.reserve(chunk));
        progress?.({
          stage: 'upload',
          percent: length ? Math.min(100, Math.floor((got / length) * 100)) : undefined,
          text: 'Downloading the IPK…',
        });
      }).catch((e: Error) => {
        if (e instanceof RpcError) throw e;
        throw new RpcError(RepoErrorCodes.DownloadFailed, `Couldn't download ${o.id}.`, e.message);
      });
    } catch (e) {
      done();
      throw e;
    }
  });
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (expected && sha256 !== expected) {
    done();
    throw new RpcError(
      AppsErrorCodes.ChecksumMismatch,
      `The downloaded IPK for ${o.id} doesn't match ${o.checksumFrom} checksum.`,
      `expected ${expected}, got ${sha256}`,
    );
  }
  return { data, sha256, done };
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** How long a host's addresses are reused — a repository load asks for the same few hosts many times. */
const DNS_TTL_MS = 60_000;
const DNS_CACHE_MAX = 256;
const dnsCache = new Map<string, { at: number; result: Promise<LookupAddress[]> }>();

/**
 * A host's addresses, IPv4 first, shared by the public-address check and the connection itself (so both see the same
 * answer, and a page of manifests on one host costs one lookup instead of two per request). Concurrent asks for one host
 * share a lookup: the system resolver runs on a small thread pool, and a burst of lookups queued on it is what made
 * manifests time out on some NAS (issue #8).
 */
export function resolveHost(host: string): Promise<LookupAddress[]> {
  const family = isIP(host);
  if (family) return Promise.resolve([{ address: host, family }]);
  const now = Date.now();
  const hit = dnsCache.get(host);
  if (hit && now - hit.at < DNS_TTL_MS) return hit.result;
  // A failed lookup isn't kept (only shared while it runs): the next try asks again.
  const result = lookup(host, { all: true }).then(
    (list) => [...list].sort((a, b) => a.family - b.family),
    (e: unknown) => {
      if (dnsCache.get(host)?.result === result) dnsCache.delete(host);
      throw e;
    },
  );
  result.catch(() => {});
  if (dnsCache.size >= DNS_CACHE_MAX) dnsCache.delete(dnsCache.keys().next().value!);
  dnsCache.set(host, { at: now, result });
  return result;
}

/** Tests: forget cached lookups. */
export function clearDnsCache() {
  dnsCache.clear();
}

/** dns.lookup for outgoing connections that refuses loopback, LAN and link-local answers. */
export function publicLookup(hostname: string, options: LookupOptions, callback: LookupCallback) {
  resolveHost(hostname).then(
    (all) => {
      const list = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
      if (!list.length || all.some((a) => isNonPublicAddress(a.address))) {
        return callback(Object.assign(new Error(`Refusing to connect to a local or private network address for ${hostname}.`), { code: 'EPRIVATE' }), '');
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    },
    (err: NodeJS.ErrnoException) => callback(err, ''),
  );
}

/**
 * Connections kept open for a few seconds after a request, so a repository's manifests and icons on one host (often
 * github.com and its download host) reuse them instead of a new TCP + TLS handshake each. Only ever on a public
 * address: the agents connect through publicLookup.
 */
const agentOptions = { keepAlive: true, maxSockets: 8, maxFreeSockets: 8, timeout: 5_000, lookup: publicLookup as never };
const httpAgent = new HttpAgent(agentOptions);
const httpsAgent = new HttpsAgent(agentOptions);

/** A GET whose connection may only go to a public address. Answers like fetch (no redirects followed). */
function pinnedGet(url: URL, signal: AbortSignal, extra: Record<string, string> = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const https = url.protocol === 'https:';
    const req = (https ? httpsRequest : httpRequest)(
      url,
      {
        method: 'GET',
        headers: { accept: '*/*', ...extra, 'user-agent': 'lg-dev-manager-bridge' },
        agent: https ? httpsAgent : httpAgent,
        lookup: publicLookup as never,
        signal,
      },
      (msg) => {
        const status = msg.statusCode ?? 0;
        const headers = new Headers();
        for (const [k, v] of Object.entries(msg.headers)) for (const x of [v ?? []].flat()) headers.append(k, x);
        const empty = status === 204 || status === 304;
        if (empty) msg.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(msg) as ReadableStream<Uint8Array>), { status, headers }));
      },
    );
    req.on('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EPRIVATE' ? new RpcError(RepoErrorCodes.BadResponse, 'Refusing to fetch from a local or private network address.', url.href) : e),
    );
    req.end();
  });
}

async function assertPublicHost(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = (await resolveHost(host).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw new RpcError(RepoErrorCodes.Unreachable, `Couldn’t find ${host}.`, url.href);
  if (addresses.some(isNonPublicAddress)) {
    throw new RpcError(RepoErrorCodes.BadResponse, 'Refusing to fetch from a local or private network address.', url.href);
  }
}

const tooBig = (id: string) => new RpcError(AppsErrorCodes.UploadTooLarge, `${id} is larger than the bridge can download (${MAX_UPLOAD_BYTES / 1024 / 1024} MB).`);

/** Read a body up to `maxBytes`. `onChunk` may throw (e.g. the budget is full); the download is then cancelled. */
/** The first `n` bytes of an answer (or all of it, if shorter); the rest isn't downloaded. */
export async function readStart(res: Response, n: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let got = 0;
  try {
    while (got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      got += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).subarray(0, n);
}

export async function readBody(res: Response, maxBytes: number, onChunk?: (got: number, chunk: number) => void): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.byteLength;
    if (got > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RpcError(AppsErrorCodes.UploadTooLarge, `The download is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    }
    try {
      onChunk?.(got, value.byteLength);
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

