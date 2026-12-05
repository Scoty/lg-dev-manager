import {
  SPLENDID_APP_ID,
  SPLENDID_DEV_BUILD_COUNT,
  SPLENDID_RELEASE_COUNT,
  SplendidErrorCodes,
  type SplendidChannel,
  type SplendidInstalled,
  type SplendidRelease,
} from '@lgdm/protocol';
import { RpcError } from '../rpc/errors.js';
import { bridgeUploadBudget, type UploadBudget } from '../rpc/uploads.js';
import { downloadIpk, type HttpTrace, type Progress } from '../net/fetch.js';
import { fetchGithubReleases, githubRepo } from '../net/github.js';
import type { SshRunner } from '../ssh/pool.js';

/**
 * Splendid's GitHub releases (2.2.0). One repository holds both lists: releases are the `v<major>.<minor>.<patch>`
 * tags (0.x ones are GitHub pre-releases, and still releases here), dev builds are `dev-b<run>-<commit>` — one per
 * change to Splendid's main branch, all on the version being worked on, with the commit message in the notes. Every
 * one has a single package, `uk.scoty.splendid_<version>_arm.ipk`; the bridge only ever downloads it from the release's
 * own download path. Splendid Player and the web player (other tags, other ids) are left out: Splendid installs them.
 */

const DEFAULT_SPLENDID_API = 'https://api.github.com/repos/Scoty/Splendid';
const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;
const DEV_TAG = /^dev-b(\d{1,9})-([0-9a-f]{7,40})$/;
/** The commit message line in a dev build's notes (Splendid's CI writes `**Commit Message:** <subject>`). */
const DEV_MESSAGE = /\*\*Commit Message:\*\*[ \t]*([^\r\n]*)/;
const IPK_NAME = /^uk\.scoty\.splendid_(\d+\.\d+\.\d+)_arm\.ipk$/;
const CACHE_MS = 10 * 60_000;
/** An install of something not in the list fetches it again at most this often (GitHub allows 60 calls an hour). */
const MISS_REFRESH_MS = 60_000;
/** Splendid's package says which build it is. */
const INSTALLED_BUILD = `/media/developer/apps/usr/palm/applications/${SPLENDID_APP_ID}/build.json`;

const untraced: HttpTrace = (_t, _c, fn) => fn();
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

interface GhAsset {
  name?: unknown;
  size?: unknown;
  digest?: unknown;
  browser_download_url?: unknown;
}
interface GhRelease {
  tag_name?: unknown;
  name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  assets?: unknown;
  body?: unknown;
}

interface Entry {
  channel: SplendidChannel;
  release: SplendidRelease;
  url: string;
}

export class SplendidClient {
  readonly api: string;
  /** Files may only come from `<downloadPrefix><tag>/<file>` (GitHub then redirects to its file host). */
  readonly downloadPrefix: string;
  private readonly apiOrigin: string;
  private cache?: { at: number; entries: Entry[] };
  private loading?: Promise<{ at: number; entries: Entry[] }>;

  constructor(
    api?: string,
    private readonly budget: UploadBudget = bridgeUploadBudget,
  ) {
    ({ api: this.api, apiOrigin: this.apiOrigin, downloadPrefix: this.downloadPrefix } = githubRepo(api ?? process.env.LGDM_SPLENDID_URL ?? DEFAULT_SPLENDID_API));
  }

  async list(channel: SplendidChannel = 'stable', opts: { refresh?: boolean; trace?: HttpTrace } = {}) {
    const pick = (c: { at: number; entries: Entry[] }) => c.entries.filter((e) => e.channel === channel).map((e) => e.release);
    try {
      const c = await this.load(opts.refresh ?? false, opts.trace ?? untraced);
      return { releases: pick(c), fetchedAt: c.at };
    } catch (e) {
      // Offline or rate-limited: the list fetched earlier is still useful (its files may still download).
      if (!this.cache) throw e;
      return { releases: pick(this.cache), fetchedAt: this.cache.at, stale: (e as Error).message };
    }
  }

  /** Download a listed release or dev build. */
  async download(tag: string, channel: SplendidChannel = 'stable', progress?: Progress, trace: HttpTrace = untraced) {
    const { release, url } = await this.find(tag, channel, trace);
    const { asset } = release;
    return {
      release,
      url,
      fetch: () =>
        downloadIpk(
          { url, id: asset.name, size: asset.size, sha256: asset.sha256, budget: this.budget, trustedOrigin: this.apiOrigin, checksumFrom: 'GitHub’s' },
          progress,
          trace,
        ),
    };
  }

  /** A listed build, from a list no older than the cache time (fetched again once if it isn't there). */
  async find(tag: string, channel: SplendidChannel = 'stable', trace: HttpTrace = untraced): Promise<{ release: SplendidRelease; url: string }> {
    const lookup = (c: { entries: Entry[] }) => c.entries.find((e) => e.channel === channel && e.release.tag === tag);
    let c = await this.load(false, trace);
    let hit = lookup(c);
    if (!hit && Date.now() - c.at > MISS_REFRESH_MS) {
      c = await this.load(true, trace);
      hit = lookup(c);
    }
    if (!hit) {
      const name = channel === 'dev' ? `Splendid dev build ${tag}` : `Splendid ${tag}`;
      throw new RpcError(SplendidErrorCodes.NotFound, `${name} isn’t among the latest ${channel === 'dev' ? 'dev builds' : 'releases'} any more. Refresh the list.`);
    }
    return { release: hit.release, url: hit.url };
  }

  private load(refresh: boolean, trace: HttpTrace) {
    if (!refresh && this.cache && Date.now() - this.cache.at < CACHE_MS) return Promise.resolve(this.cache);
    this.loading ??= fetchGithubReleases(this.api, trace, { codes: SplendidErrorCodes, name: 'Splendid' })
      .then((list) => (this.cache = { at: Date.now(), entries: this.parse(list as GhRelease[]) }))
      .finally(() => (this.loading = undefined));
    return this.loading;
  }

  /**
   * The newest SPLENDID_RELEASE_COUNT releases and SPLENDID_DEV_BUILD_COUNT dev builds whose package is there (a
   * build's release appears before its files are uploaded), newest first.
   */
  parse(list: GhRelease[]): Entry[] {
    const out: Entry[] = [];
    for (const r of list) {
      const tag = str(r.tag_name);
      const publishedAt = str(r.published_at);
      if (!tag || !publishedAt || r.draft === true) continue;
      const rel = RELEASE_TAG.exec(tag);
      const dev = DEV_TAG.exec(tag);
      if (!rel && !dev) continue; // Splendid Player (player-v*), the server (server-v*), anything else
      for (const a of Array.isArray(r.assets) ? (r.assets as GhAsset[]) : []) {
        const name = str(a.name);
        const m = name ? IPK_NAME.exec(name) : null;
        const dl = str(a.browser_download_url);
        if (!name || !m || !dl) continue;
        // Only this release's own file, at the place GitHub puts it; a release's package has its tag's version.
        if (dl !== `${this.downloadPrefix}${encodeURIComponent(tag)}/${encodeURIComponent(name)}` && dl !== `${this.downloadPrefix}${tag}/${name}`) continue;
        if (rel && m[1] !== rel[1]) continue;
        const digest = str(a.digest);
        const sha = digest && /^sha256:[0-9a-f]{64}$/i.test(digest) ? digest.slice(7).toLowerCase() : undefined;
        const message = dev ? DEV_MESSAGE.exec(str(r.body) ?? '')?.[1]?.trim().slice(0, 200) : undefined;
        out.push({
          channel: dev ? 'dev' : 'stable',
          url: dl,
          release: {
            tag,
            version: m[1]!,
            title: str(r.name)?.trim().slice(0, 200) || tag,
            publishedAt,
            prerelease: r.prerelease === true,
            asset: { name, size: typeof a.size === 'number' ? a.size : 0, ...(sha ? { sha256: sha } : {}) },
            ...(dev ? { build: { number: Number(dev[1]), commit: dev[2]!, ...(message ? { message } : {}) } } : {}),
          },
        });
        break;
      }
    }
    const releases = out
      .filter((e) => e.channel === 'stable')
      .sort((a, b) => Date.parse(b.release.publishedAt) - Date.parse(a.release.publishedAt))
      .slice(0, SPLENDID_RELEASE_COUNT);
    // Dev builds by build number (a rerun keeps its number).
    const devBuilds = out
      .filter((e) => e.channel === 'dev')
      .sort((a, b) => b.release.build!.number - a.release.build!.number)
      .slice(0, SPLENDID_DEV_BUILD_COUNT);
    return [...releases, ...devBuilds];
  }
}

/** Which Splendid build is on the TV, from the build.json in its package; empty when there's none to read. */
export async function installedSplendid(pool: SshRunner, device: Parameters<SshRunner['exec']>[0]): Promise<SplendidInstalled> {
  const res = await pool.exec(device, `cat ${INSTALLED_BUILD}`, { timeoutMs: 20_000 });
  if (res.exitCode !== 0 || res.stdout.length > 4096) return {};
  let info: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (!parsed || typeof parsed !== 'object') return {};
    info = parsed as Record<string, unknown>;
  } catch {
    return {};
  }
  // Only the fields we know, in the shapes we expect: the file is the TV's, not ours.
  const channel = info.channel === 'release' || info.channel === 'dev' || info.channel === 'local' ? info.channel : undefined;
  const text = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : undefined);
  const tag = text(info.tag, /^(v\d+\.\d+\.\d+|dev-b\d{1,9}-[0-9a-f]{7,40})$/);
  const version = text(info.version, /^\d+\.\d+\.\d+$/);
  const commit = text(info.commit, /^[0-9a-f]{7,40}$/);
  const build = typeof info.build === 'number' && Number.isInteger(info.build) && info.build >= 0 ? info.build : undefined;
  return {
    ...(channel ? { channel } : {}),
    ...(tag ? { tag } : {}),
    ...(version ? { version } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(commit ? { commit } : {}),
  };
}

export { SPLENDID_APP_ID };
