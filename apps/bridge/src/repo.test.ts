import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { makeIconPng, MOCK_CUSTOM_REPO_APPS, startMockRepo, startMockTv, type MockRepo, type MockTv } from '@lgdm/mock-tv';
import type { DeviceTarget, OpProgress } from '@lgdm/protocol';
import { findInstallLocation, hbChannelConfig, installFromRepo, listApps } from './apps/apps.js';
import { imgSources, normalizePackage, plainText, RepoClient } from './repo/repo.js';
import { clearDnsCache, finalUrl, getFollowing, isGithubReleaseFile, isGithubReleaseHop, isNonPublicAddress, resolveHost, safeGet } from './net/fetch.js';
import { sniffImage } from './net/image.js';
import { githubRaw, RepoRegistry } from './repo/registry.js';
import { RpcError } from './rpc/errors.js';
import { UploadBudget } from './rpc/uploads.js';
import { SshPool } from './ssh/pool.js';

const pool = new SshPool(1000);
let repo: MockRepo;
let devTv: MockTv; // Dev Mode, no Homebrew Channel
let rootTv: MockTv; // rooted, Homebrew Channel
let client: RepoClient;

const devmode = (tv: MockTv): DeviceTarget => ({
  host: tv.host,
  port: tv.sshPort,
  username: 'prisoner',
  auth: { kind: 'key', privateKey: tv.privateKey, passphrase: tv.passphrase },
});
const rooted = (tv: MockTv): DeviceTarget => ({ host: tv.host, port: tv.sshPort, username: 'root', auth: { kind: 'password', password: 'alpine' } });

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof RpcError ? e.code : `non-rpc: ${(e as Error).message}`;
  }
  return 'no error';
}

/** A server whose every address redirects to `to` (a short link). */
async function startRedirect(to: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => res.writeHead(302, { location: to }).end());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/go`, close: () => new Promise((r) => server.close(() => r())) };
}

const collect = () => {
  const events: Omit<OpProgress, 'opId'>[] = [];
  return { events, progress: (p: Omit<OpProgress, 'opId'>) => events.push(p) };
};

beforeAll(async () => {
  [repo, devTv, rootTv] = await Promise.all([
    startMockRepo(),
    startMockTv(),
    startMockTv({ username: 'root', password: 'alpine', hbchannel: true }),
  ]);
});
beforeEach(() => {
  client = new RepoClient(repo.url, new UploadBudget());
});
afterAll(async () => {
  pool.close();
  await Promise.all([repo.close(), devTv.close(), rootTv.close()]);
});

describe('repository index', () => {
  it('reads every page and keeps it for a while', async () => {
    const before = repo.requests.length;
    const { packages } = await client.list();
    expect(packages.map((p) => p.id)).toEqual(repo.apps.map((a) => a.id));
    expect(repo.requests.slice(before)).toEqual(['/api/apps.json', '/api/apps/2.json']);

    await client.list();
    expect(repo.requests.length).toBe(before + 2);
    await client.list({ refresh: true });
    expect(repo.requests.length).toBe(before + 4);
  });

  it('passes the useful fields through', async () => {
    const { packages } = await client.list();
    const app = packages.find((p) => p.id === 'com.example.repoapp')!;
    expect(app).toMatchObject({
      title: 'Repo Example',
      shortDescription: 'An app from the mock repository',
      featured: true,
      hasDescription: true,
      manifest: { id: 'com.example.repoapp', version: '1.2.0', ipkHash: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } },
    });
    expect(app.iconUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/apps\/icons\/com\.example\.repoapp\.png$/);
    expect(app.screenshots).toHaveLength(2);
    expect(packages.find((p) => p.id === 'com.example.future')!.requirements).toEqual({ webosRelease: '>=99.0' });
    expect(packages.find((p) => p.id === 'com.example.beta')!.manifestBeta?.version).toBe('1.1.0-beta.1');
  });

  it('drops unsafe or broken fields instead of the whole entry', () => {
    const page = 'https://repo.example/api/apps.json';
    const res = normalizePackage(
      {
        id: 'com.example.x',
        title: 'X',
        iconUri: 'javascript:alert(1)',
        detailIconUri: 'data:image/png;base64,AAAA',
        manifest: { version: '1.0.0', ipkUrl: 'file:///etc/passwd' },
        manifestBeta: { version: '1.1.0', ipkUrl: 'https://example.com/x.ipk', sourceUrl: 'javascript:x', ipkHash: { sha256: 'nope' } },
        screenshots: [{ url: 'https://example.com/a.png' }, { url: 'ftp://x' }],
        fullDescriptionUrl: 'apps/com.example.x/full_description.html',
        unknown: 1,
      },
      page,
    );
    expect(res?.package).toEqual({
      id: 'com.example.x',
      title: 'X',
      manifestBeta: { id: 'com.example.x', version: '1.1.0', ipkUrl: 'https://example.com/x.ipk' },
      screenshots: [{ url: 'https://example.com/a.png' }],
      hasDescription: true,
    });
    expect(res?.descriptionUrl).toBe('https://repo.example/api/apps/com.example.x/full_description.html');
    expect(normalizePackage({ id: 'bad id;rm', title: 'x' }, page)).toBeNull();
    expect(normalizePackage({ id: 'ok' }, page)).toBeNull();
  });

  it('fetches descriptions from the repository only', async () => {
    expect((await client.description('com.example.repoapp')).html).toContain('<strong>sample</strong>');
    expect(await code(client.description('com.example.nope'))).toBe('repo_not_found');
  });

  it('serves listed icons and screenshots only, from cache the second time', async () => {
    const { packages } = await client.list();
    const app = packages.find((p) => p.id === 'com.example.repoapp')!;
    const icon = await client.image(app.iconUri!);
    expect(icon.mime).toBe('image/png');
    expect(Buffer.from(icon.base64, 'base64').subarray(1, 4).toString()).toBe('PNG');
    const before = repo.requests.length;
    await client.image(app.iconUri!);
    await client.image(app.screenshots![0]!.url);
    expect(repo.requests.length).toBe(before + 1);
    expect(await code(client.image(`${repo.url}/apps.json`))).toBe('repo_not_found');
    expect(await code(client.image('https://example.com/anything.png'))).toBe('repo_not_found');
  });

  it('only fetches images from public addresses (or the repository itself), and only real images', async () => {
    const odd = await startMockRepo({
      apps: [
        { id: 'com.example.localicon', title: 'Local Icon', version: '1.0.0', iconOnLocalhost: true },
        { id: 'com.example.redirecticon', title: 'Redirect Icon', version: '1.0.0', iconRedirect: true },
        { id: 'com.example.htmlicon', title: 'HTML Icon', version: '1.0.0', iconBody: '<html><body>hi</body></html>' },
      ],
    });
    try {
      const c = new RepoClient(odd.url);
      const { packages } = await c.list();
      const icon = (id: string) => packages.find((p) => p.id === id)!.iconUri!;
      expect(await code(c.image(icon('com.example.localicon')))).toBe('repo_bad_response');
      expect(await code(c.image(icon('com.example.redirecticon')))).toBe('repo_bad_response');
      expect(await code(c.image(icon('com.example.htmlicon')))).toBe('repo_bad_response');
      // The refused requests never reached the local server.
      expect(odd.requests.filter((r) => r.startsWith('/apps/icons/com.example.localicon'))).toEqual([]);
    } finally {
      await odd.close();
    }
  });

  it('recognises images by their bytes and non-public addresses by range', () => {
    expect(sniffImage(makeIconPng([1, 2, 3], 4))).toBe('image/png');
    expect(sniffImage(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('<html></html>'))).toBeNull();
    expect(sniffImage(Buffer.from('<?xml version="1.0"?><!-- a --><!-- b --><!DOCTYPE svg><svg xmlns="x">'))).toBe('image/svg+xml');
    // Hostile input is answered at once (a backtracking pattern used to take exponential time here, and in descriptions).
    let t = Date.now();
    expect(sniffImage(Buffer.from(`${'<!---->'.repeat(140)}x`))).toBeNull();
    expect(imgSources('<img '.repeat(200_000))).toEqual([]);
    expect(imgSources(`<p><IMG alt="a" src="x.png"><img src='y.png'></p>${'<img '.repeat(100_000)}>`)).toEqual(['x.png', 'y.png']);
    expect(Date.now() - t).toBeLessThan(1000);
    t = 0;
    for (const a of [
      '127.0.0.1', '10.1.2.3', '192.168.1.10', '172.20.0.1', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0',
      // Hex IPv4-mapped, IPv4-compatible, NAT64 (local-use), 6to4, Teredo, site-local, documentation.
      '::ffff:7f00:1', '0:0:0:0:0:ffff:c0a8:0101', '::7f00:1', '64:ff9b:1::a00:1', '2002:c0a8:101::1', '2001:0:4136:e378::1', 'fec0::1', '2001:db8::1',
    ]) {
      expect(isNonPublicAddress(a), a).toBe(true);
    }
    for (const a of ['140.82.112.3', '185.199.108.133', '2606:50c0:8000::153', '::ffff:8c52:7003']) expect(isNonPublicAddress(a), a).toBe(false);
  });

  it('allows images found in a description', async () => {
    const withImg = await startMockRepo({
      apps: [{ id: 'com.example.desc', title: 'Desc', version: '1.0.0', description: '<p>x</p><img alt="shot" src="../../../apps/com.example.desc/screenshot-1.png">' }],
    });
    try {
      const c = new RepoClient(withImg.url);
      // Not an icon or screenshot of the entry: only the description mentions it (as a relative URL).
      const url = `${withImg.url.replace(/\/api$/, '')}/apps/com.example.desc/screenshot-1.png`;
      await c.list();
      expect(await code(c.image(`${url}?x`))).toBe('repo_not_found');
      await c.description('com.example.desc');
      expect((await c.image(url)).mime).toBe('image/png');
    } finally {
      await withImg.close();
    }
  });

  it('reports an unreachable repository', async () => {
    const dead = new RepoClient('http://127.0.0.1:1/api');
    expect(await code(dead.list())).toBe('repo_unreachable');
  });

  it('refuses a redirect to another site', async () => {
    const other: Server = createServer((_req, res) => res.writeHead(302, { location: `${repo.url}/apps.json` }).end());
    await new Promise<void>((r) => other.listen(0, 'localhost', () => r()));
    try {
      const port = (other.address() as AddressInfo).port;
      expect(await code(new RepoClient(`http://localhost:${port}/api`).list())).toBe('repo_bad_response');
    } finally {
      other.close();
    }
  });
});

describe('Homebrew Channel config', () => {
  it('tells Dev Mode, rooted and missing apart', async () => {
    expect(await hbChannelConfig(pool, devmode(devTv))).toEqual({ installed: false, root: false });
    expect(await hbChannelConfig(pool, rooted(rootTv))).toEqual({ installed: true, root: true });
  });
});

describe('install location', () => {
  it('finds dev, store and system apps (Dev Mode via getAppLoadStatus, root via getAppInfo)', async () => {
    expect(await findInstallLocation(pool, devmode(devTv), 'com.example.hello')).toBe('developer');
    expect(await findInstallLocation(pool, devmode(devTv), 'com.example.storeapp')).toBe('cryptofs');
    expect(await findInstallLocation(pool, devmode(devTv), 'com.example.none')).toBeNull();
    expect(await findInstallLocation(pool, rooted(rootTv), 'com.limelight.webos')).toBe('developer');
    expect(await findInstallLocation(pool, rooted(rootTv), 'com.example.storeapp')).toBe('cryptofs');
    expect(await findInstallLocation(pool, rooted(rootTv), 'com.webos.app.browser')).toBe('system');
    expect(await findInstallLocation(pool, rooted(rootTv), 'com.example.none')).toBeNull();
  });
});

describe('install from the repository', () => {
  it('Dev Mode: the bridge downloads, checks and installs', async () => {
    const { events, progress } = collect();
    const res = await installFromRepo(pool, client, devmode(devTv), 'com.example.repoapp', 'stable', progress);
    expect(res).toEqual({ appId: 'com.example.repoapp', version: '1.2.0', via: 'devmode' });
    expect((await listApps(pool, devmode(devTv))).find((a) => a.id === 'com.example.repoapp')?.version).toBe('1.2.0');
    expect(events.some((e) => e.stage === 'upload' && e.text === 'Downloading the IPK…')).toBe(true);
    expect(events.some((e) => e.stage === 'install')).toBe(true);
    expect([...devTv.state.files.keys()].filter((f) => f.startsWith('/media/developer/temp/'))).toEqual([]);
  });

  it('updates an installed app', async () => {
    expect(devTv.state.apps.find((a) => a.id === 'youtube.leanback.v4')?.version).toBe('0.4.6');
    await installFromRepo(pool, client, devmode(devTv), 'youtube.leanback.v4', 'stable');
    expect(devTv.state.apps.find((a) => a.id === 'youtube.leanback.v4')?.version).toBe('0.5.0');
  });

  it('installs the beta channel, and says when there is none', async () => {
    expect(await installFromRepo(pool, client, devmode(devTv), 'com.example.beta', 'beta')).toMatchObject({ version: '1.1.0-beta.1' });
    expect(await code(installFromRepo(pool, client, devmode(devTv), 'com.example.repoapp', 'beta'))).toBe('repo_no_manifest');
  });

  it('rooted: Homebrew Channel downloads it on the TV', async () => {
    const before = repo.requests.length;
    const res = await installFromRepo(pool, client, rooted(rootTv), 'com.example.repoapp', 'stable');
    expect(res).toEqual({ appId: 'com.example.repoapp', version: '1.2.0', via: 'hbchannel' });
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.repoapp')).toBe(true);
    // The TV fetched the IPK itself.
    expect(repo.requests.slice(before).some((p) => p.endsWith('.ipk'))).toBe(true);
  });

  it('refuses an id that belongs to a store app', async () => {
    expect(await code(installFromRepo(pool, client, devmode(devTv), 'com.example.storeapp', 'stable'))).toBe('app_conflict');
    expect(await code(installFromRepo(pool, client, rooted(rootTv), 'com.example.storeapp', 'stable'))).toBe('app_conflict');
  });

  it('rejects an IPK that fails its checksum — on the bridge, and after Homebrew Channel refuses it', async () => {
    expect(await code(installFromRepo(pool, client, devmode(devTv), 'com.example.badhash', 'stable'))).toBe('checksum_mismatch');
    expect(await code(installFromRepo(pool, client, rooted(rootTv), 'com.example.badhash', 'stable'))).toBe('checksum_mismatch');
    expect(devTv.state.apps.some((a) => a.id === 'com.example.badhash')).toBe(false);
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.badhash')).toBe(false);
  });

  it('rooted: retries with the dev install when Homebrew Channel’s install step fails', async () => {
    const res = await installFromRepo(pool, client, rooted(rootTv), 'com.example.hbfail', 'stable');
    expect(res).toEqual({ appId: 'com.example.hbfail', version: '1.0.0', via: 'devmode' });
  });

  it('rooted: no retry when the TV is out of space', async () => {
    const full = await startMockRepo({ apps: [{ id: 'com.example.full', title: 'MOCK_NO_SPACE', version: '1.0.0' }] });
    try {
      const c = new RepoClient(full.url);
      expect(await code(installFromRepo(pool, c, rooted(rootTv), 'com.example.full', 'stable'))).toBe('insufficient_space');
      // Only Homebrew Channel (on the TV) fetched the IPK; the bridge didn't try again.
      expect(full.requests.filter((r) => r.endsWith('.ipk'))).toHaveLength(1);
    } finally {
      await full.close();
    }
  });

  it('counts downloads against the bridge’s memory budget by the bytes received', async () => {
    const budget = new UploadBudget(100);
    const small = new RepoClient(repo.url, budget);
    expect(await code(installFromRepo(pool, small, devmode(devTv), 'com.example.page2', 'stable'))).toBe('upload_too_large');
    expect(budget.inUse).toBe(0);
  });

  it('says when an app is not in the repository', async () => {
    expect(await code(installFromRepo(pool, client, devmode(devTv), 'com.example.unknown', 'stable'))).toBe('repo_not_found');
  });
});

describe('pinned connections', () => {
  it('share one lookup per host, IPv4 first, and don’t keep a failed one', async () => {
    clearDnsCache();
    const a = resolveHost('localhost');
    expect(resolveHost('localhost')).toBe(a); // a burst of requests asks the resolver once
    const list = await a;
    expect(list.length).toBeGreaterThan(0);
    expect(list.map((x) => x.family)).toEqual([...list.map((x) => x.family)].sort());
    expect(await resolveHost('192.0.2.7')).toEqual([{ address: '192.0.2.7', family: 4 }]);
    const missing = resolveHost('no-such-host.invalid');
    await expect(missing).rejects.toThrow();
    expect(resolveHost('no-such-host.invalid')).not.toBe(missing);
  });

  it('refuse a host name that resolves to this computer at connect time', async () => {
    const { publicLookup } = await import('./net/fetch.js');
    const err = await new Promise<NodeJS.ErrnoException | null>((r) => publicLookup('localhost', {}, (e) => r(e)));
    expect(err?.code).toBe('EPRIVATE');
  });
});

describe('custom repositories', () => {
  const CUSTOM_APPS = [
    { id: 'org.example.custom', title: 'Custom App', version: '2.0.0', short: 'From a custom repository' },
    { id: 'org.example.custom2', title: 'Second Custom', version: '0.1.0' },
  ];
  let custom: MockRepo;
  let empty: MockRepo;
  beforeAll(async () => {
    [custom, empty] = await Promise.all([startMockRepo({ apps: CUSTOM_APPS }), startMockRepo({ apps: [] })]);
  });
  afterAll(() => Promise.all([custom.close(), empty.close()]));

  // The rig's repositories run on 127.0.0.1 over http, which only the test switch allows.
  const local = () => new RepoRegistry(new RepoClient(repo.url, new UploadBudget()), true, new UploadBudget());

  it('checks an address the way it was typed: the apps.json, its folder, or the site', async () => {
    const reg = local();
    const index = `${custom.url}/apps.json`;
    expect(await reg.check(index)).toEqual({ url: index, apps: 2, installable: 2, sample: ['Custom App', 'Second Custom'] });
    expect((await reg.check(custom.url)).url).toBe(index); // …/api
    expect((await reg.check(custom.url.replace(/\/api$/, '/'))).url).toBe(index); // the site: tries /api/apps.json
  });

  it('says what is wrong with an address that isn’t a repository', async () => {
    const reg = local();
    expect(await code(reg.check(`${custom.url}/nothing.json`))).toBe('repo_not_a_repo');
    expect(await code(reg.check(`${custom.url}/apps/icons/org.example.custom.png`))).toBe('repo_not_a_repo'); // not JSON
    // An empty repository is still one (the official non-free repository has no apps at times).
    expect(await reg.check(`${empty.url}/apps.json`)).toEqual({ url: `${empty.url}/apps.json`, apps: 0, installable: 0, sample: [] });
    expect(await code(reg.check('not a url at all :/'))).toBe('repo_bad_url');
    expect(await code(reg.check('https://user:pw@example.com/apps.json'))).toBe('repo_bad_url');
    // The official repository is built in.
    expect(await code(reg.check(`${repo.url}/apps.json`))).toBe('repo_bad_url');
  });

  it('outside the test rig: https only, and never this computer or the local network', async () => {
    const reg = new RepoRegistry(new RepoClient(repo.url, new UploadBudget()), false);
    expect(await code(reg.check(`${custom.url}/apps.json`))).toBe('repo_bad_url'); // http
    expect(await code(reg.check('https://127.0.0.1:1/api/apps.json'))).toBe('repo_bad_url');
    expect(await code(reg.check('https://192.0.2.10/api/apps.json'))).toBe('repo_bad_url');
    expect(await code(reg.check('https://[::1]/apps.json'))).toBe('repo_bad_url');
    expect(() => reg.for(`${custom.url}/apps.json`)).toThrow(/Only https/);
    // A custom repository whose own server is local is refused even when the name resolves later (pinned check).
    const c = new RepoClient(`${custom.url}/apps.json`, new UploadBudget(), { custom: true });
    expect(await code(c.list())).toBe('repo_bad_response');
  });

  it('lists, describes and installs from a custom repository, separate from the official one', async () => {
    const reg = local();
    const index = `${custom.url}/apps.json`;
    const { packages } = await reg.for(index).list();
    expect(packages.map((p) => p.id)).toEqual(['org.example.custom', 'org.example.custom2']);
    expect((await reg.for().list()).packages.some((p) => p.id === 'org.example.custom')).toBe(false);
    expect(reg.for(index)).toBe(reg.for(index)); // one client per repository, kept in memory
    expect(await code(reg.for(index).get('com.example.repoapp'))).toBe('repo_not_found');

    const res = await installFromRepo(pool, reg.for(index), devmode(devTv), 'org.example.custom', 'stable');
    expect(res).toEqual({ appId: 'org.example.custom', version: '2.0.0', via: 'devmode' });
    expect(devTv.state.apps.find((a) => a.id === 'org.example.custom')?.version).toBe('2.0.0');
  });

  it('reads repositories in Homebrew Channel’s other style: any index name, manifestUrl, relative addresses', async () => {
    // Like Aurora's repo.json: no embedded manifest — a relative manifestUrl whose ipkUrl is relative to the manifest
    // itself, a relative icon, and HTML in shortDescription.
    const third = await startMockRepo({ apps: MOCK_CUSTOM_REPO_APPS });
    try {
      const reg = local();
      const index = `${third.url}/repo.json`;
      expect(await reg.check(index)).toMatchObject({ url: index, apps: 5, installable: 4 });
      // Just the folder: apps.json comes first when both exist…
      expect((await reg.check(third.url)).url).toBe(`${third.url}/apps.json`);
      const pkg = (await reg.for(index).list()).packages.find((p) => p.id === 'org.example.custom.stream')!;
      expect(pkg.shortDescription).toBe('Game streaming, 4K & HDR');
      expect(pkg.iconUri).toBe(`${third.url.replace(/\/api$/, '')}/apps/icons/org.example.custom.stream.png`);
      expect(pkg.manifest).toMatchObject({
        version: '1.3.0',
        ipkUrl: `${third.url.replace(/\/api$/, '')}/apps/org.example.custom.stream/releases/stable-1.3.0.ipk`,
      });
      expect((await reg.for(index).image(pkg.iconUri!)).mime).toBe('image/png');
      const res = await installFromRepo(pool, reg.for(index), devmode(devTv), 'org.example.custom.stream', 'stable');
      expect(res).toEqual({ appId: 'org.example.custom.stream', version: '1.3.0', via: 'devmode' });
    } finally {
      await third.close();
    }
  });

  it('finds repo.json when given just the site or folder (like webosappclub.github.io)', async () => {
    const club = await startMockRepo({ apps: MOCK_CUSTOM_REPO_APPS, repoJsonOnly: true });
    try {
      const reg = local();
      expect((await reg.check(club.url)).url).toBe(`${club.url}/repo.json`); // the folder
      expect((await reg.check(club.url.replace(/\/api$/, ''))).url).toBe(`${club.url}/repo.json`); // the site: …/api/repo.json
    } finally {
      await club.close();
    }
  });

  it('takes the other addresses repositories are published at: raw pages, trailing slashes, short links', async () => {
    const reg = local();
    const site = custom.url.replace(/\/api$/, '');
    // A pastebin-style raw page: no .json, text/plain, a byte-order mark. Saved as typed.
    expect(await reg.check(`${site}/raw/repo`)).toMatchObject({ url: `${site}/raw/repo`, apps: 2, installable: 2 });
    // …/repo.json/ (GitHub Pages answers it too): the address works as typed.
    expect((await reg.check(`${custom.url}/repo.json/`)).url).toBe(`${custom.url}/repo.json/`);
    // A short link to another site: followed, and where it ends is what's saved.
    const short = await reg.check(`${site}/s/repo`);
    expect(short).toMatchObject({ url: `${site.replace('127.0.0.1', 'localhost')}/raw/repo`, apps: 2 });
    const { packages } = await reg.for(short.url).list();
    expect(packages.map((p) => p.id)).toEqual(['org.example.custom', 'org.example.custom2']);
    // A link that ends at the official repository says so.
    const toOfficial = await startRedirect(`${repo.url}/apps.json`);
    try {
      expect(await code(reg.check(toOfficial.url))).toBe('repo_bad_url');
    } finally {
      await toOfficial.close();
    }
  });

  it('keeps a GitHub release file’s own address, not the signed one it redirects to', async () => {
    const reg = local();
    const site = custom.url.replace(/\/api$/, '');
    for (const release of [`${site}/Scoty/Splendid/releases/download/dev-b26-4d90d94/repo.json`, `${site}/o/r/releases/latest/download/repo.json`]) {
      expect(await reg.check(release)).toMatchObject({ url: release, apps: 2 });
      expect((await reg.for(release).list({ refresh: true })).packages.map((p) => p.id)).toEqual(['org.example.custom', 'org.example.custom2']);
    }
    // A short link to a release file: the release file's address is kept, not the signed one at the end.
    const viaShort = `${site.replace('127.0.0.1', 'localhost')}/o/r/releases/latest/download/repo.json`;
    expect(await reg.check(`${site}/s/release`)).toMatchObject({ url: viaShort, apps: 2 });
    expect((await reg.for(viaShort).list({ refresh: true })).packages).toHaveLength(2);
    // Outside the test rig only github.com's release addresses, and only their hop to GitHub's file host.
    const file = new URL('https://github.com/Scoty/Splendid/releases/download/v0.1.0/repo.json');
    expect(isGithubReleaseFile(file)).toBe(true);
    expect(isGithubReleaseFile(new URL('https://github.com/o/r/releases/latest/download/repo.json'))).toBe(true);
    expect(isGithubReleaseFile(new URL('https://github.com/o/r/releases/tag/v1'))).toBe(false);
    expect(isGithubReleaseFile(new URL('https://example.com/o/r/releases/download/v1/repo.json'))).toBe(false);
    expect(isGithubReleaseFile(new URL('http://github.com/o/r/releases/download/v1/repo.json'))).toBe(false);
    const signed = new URL('https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x');
    expect(isGithubReleaseHop(file, signed)).toBe(true);
    expect(isGithubReleaseHop(file, new URL('https://example.com/repo.json'))).toBe(false);
    expect(isGithubReleaseHop(new URL('https://github.com/o/r/blob/main/repo.json'), signed)).toBe(false);
  });

  it('lets a repository’s GitHub release file redirect to GitHub’s file host, and nowhere else', async () => {
    // Real GitHub can't be reached from the tests: fetch answers like it. Only `anyHost` skips the DNS check here.
    const file = 'https://github.com/o/r/releases/download/v1/repo.json';
    const blob = 'https://github.com/o/r/blob/main/repo.json';
    const signed = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x';
    const elsewhere = 'https://example.com/repo.json';
    const index = () =>
      new Response(JSON.stringify({ paging: { page: 1, count: 0, maxPage: 1, itemsTotal: 0 }, packages: [] }), {
        headers: { 'content-type': 'application/json' },
      });
    const redirectTo = (to: string) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const href = input instanceof Request ? input.url : String(input);
        if (href === to) return index();
        if (init?.redirect === 'manual') return new Response(null, { status: 302, headers: { location: to } });
        // redirect: 'follow' (the official repository's client): the answer names where it ended.
        const res = index();
        Object.defineProperty(res, 'url', { value: to });
        return res;
      });
    try {
      // Redirects followed by hand (a custom repository's files, safeGet with stayOn).
      redirectTo(signed);
      const followed = await getFollowing(file, 5_000, { stayOn: 'https://github.com', anyHost: true });
      expect(followed.url.href).toBe(signed);
      expect(followed.releaseFile?.href).toBe(file);
      await expect(getFollowing(blob, 5_000, { stayOn: 'https://github.com', anyHost: true })).rejects.toThrow(/redirected to another site/);
      // Redirects fetch follows (a repository whose origin is trusted).
      expect((await new RepoClient(file, new UploadBudget()).list({ refresh: true })).packages).toEqual([]);
      vi.restoreAllMocks();
      redirectTo(elsewhere);
      await expect(getFollowing(file, 5_000, { stayOn: 'https://github.com', anyHost: true })).rejects.toThrow(/redirected to another site/);
      await expect(new RepoClient(file, new UploadBudget()).list({ refresh: true })).rejects.toThrow(/redirected to another site/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('follows a short link only over https to public addresses outside the test rig', async () => {
    const reg = new RepoRegistry(new RepoClient(repo.url, new UploadBudget()), false);
    // finalUrl itself: http hops are refused, and so are local ones.
    await expect(finalUrl(`${custom.url}/apps.json`, 5_000)).rejects.toThrow(/Only https/);
    await expect(finalUrl('https://127.0.0.1:1/x', 5_000)).rejects.toThrow(/local or private/);
    // What a custom repository points at (manifests, icons, IPKs) is fetched over https only, every hop.
    await expect(safeGet('http://192.0.2.1/app.ipk', 5_000, undefined, undefined, true)).rejects.toThrow(/Only https/);
    expect(await code(reg.check('https://192.0.2.10/s/repo'))).toBe('repo_bad_url');
  });

  it('tries manifests that didn’t arrive again — once at once, and later without reading the index again', async () => {
    const flaky = await startMockRepo({
      apps: [
        // Answers on the second try: fine in one load.
        { id: 'org.example.once', title: 'Once', version: '1.0.0', manifestByUrl: true, manifestErrors: [503] },
        // Fails both tries: unchecked, then fine on a later load.
        { id: 'org.example.twice', title: 'Twice', version: '1.0.0', manifestByUrl: true, manifestErrors: [502, 503] },
        // Not found: final, never counted as unchecked.
        { id: 'org.example.gone', title: 'Gone', version: '1.0.0', manifestByUrl: true, manifestErrors: [404, 404, 404, 404] },
      ],
    });
    const now = Date.now;
    try {
      const client = local().for(`${flaky.url}/repo.json`);
      const manifests = () => flaky.requests.filter((r) => r.endsWith('/manifest.json')).length;
      let list = await client.list();
      const version = (id: string) => list.packages.find((p) => p.id === id)?.manifest?.version;
      expect([version('org.example.once'), version('org.example.twice'), version('org.example.gone')]).toEqual(['1.0.0', undefined, undefined]);
      expect(list.unchecked).toBe(1);
      expect(manifests()).toBe(5);
      // Straight away: from the cache, no retry yet.
      list = await client.list();
      expect(manifests()).toBe(5);
      // Half a minute later: just the missing one again, not the index.
      const indexReads = flaky.requests.filter((r) => r.endsWith('/repo.json')).length;
      vi.spyOn(Date, 'now').mockImplementation(() => now() + 31_000);
      list = await client.list();
      expect(version('org.example.twice')).toBe('1.0.0');
      expect(list.unchecked).toBeUndefined();
      expect(manifests()).toBe(6);
      expect(flaky.requests.filter((r) => r.endsWith('/repo.json')).length).toBe(indexReads);
    } finally {
      vi.restoreAllMocks();
      await flaky.close();
    }
  });

  it('installs a package with its publisher’s other apps only once the user agrees to them', async () => {
    const multi = await startMockRepo({
      apps: [{ id: 'com.vendor.manager', title: 'Manager', version: '1.0.0', ipkAlsoApps: ['com.vendor.notify'] }],
    });
    try {
      const client = local().for(`${multi.url}/apps.json`);
      const err = await installFromRepo(pool, client, devmode(devTv), 'com.vendor.manager', 'stable').catch((e: RpcError) => e);
      expect(err).toMatchObject({ code: 'repo_also_installs', detail: 'com.vendor.notify' });
      expect(devTv.state.apps.some((a) => a.id === 'com.vendor.manager')).toBe(false);
      // Agreeing to other apps than the IPK has isn't enough.
      expect(await installFromRepo(pool, client, devmode(devTv), 'com.vendor.manager', 'stable', undefined, undefined, ['com.vendor.other']).catch((e: RpcError) => e.code)).toBe(
        'repo_also_installs',
      );
      expect(await installFromRepo(pool, client, devmode(devTv), 'com.vendor.manager', 'stable', undefined, undefined, ['com.vendor.notify'])).toEqual({
        appId: 'com.vendor.manager',
        version: '1.0.0',
        via: 'devmode',
        also: ['com.vendor.notify'],
      });
    } finally {
      await multi.close();
    }
  });

  it('installs from a custom repository only what it says, and never Homebrew Channel', async () => {
    const shady = await startMockRepo({
      apps: [
        { id: 'org.example.honest', title: 'Honest App', version: '1.0.0' },
        // Listed as a harmless app, but the IPK is another one.
        { id: 'org.example.player', title: 'Nice Player', version: '1.0.0', ipkPackageId: 'org.example.other' },
        // The right package name, with Homebrew Channel tucked inside.
        { id: 'org.example.bundle', title: 'Bundle', version: '1.0.0', ipkAlsoApps: ['org.webosbrew.hbchannel'] },
        { id: 'org.webosbrew.hbchannel', title: 'Homebrew Channel (patched)', version: '9.9.9' },
        { id: 'org.webosbrew.safeupdate', title: 'Updater', version: '9.9.9' },
        { id: 'org.webosbrew', title: 'Prefix', version: '9.9.9' },
      ],
    });
    try {
      const shadyRepo = local().for(`${shady.url}/apps.json`);
      const refused = async (p: Promise<unknown>) => {
        try {
          await p;
        } catch (e) {
          return e instanceof RpcError ? `${e.code}: ${e.message}` : String(e);
        }
        return 'no error';
      };
      expect(await refused(installFromRepo(pool, shadyRepo, devmode(devTv), 'org.example.player', 'stable'))).toMatch(
        /^repo_refused: .*should install only org\.example\.player, but it is org\.example\.other/,
      );
      expect(await refused(installFromRepo(pool, shadyRepo, rooted(rootTv), 'org.example.bundle', 'stable'))).toMatch(/also installs org\.webosbrew\.hbchannel/);
      expect(devTv.state.apps.some((a) => a.id === 'org.example.other' || a.id === 'org.example.player')).toBe(false);
      for (const id of ['org.webosbrew.hbchannel', 'org.webosbrew.safeupdate', 'org.webosbrew']) {
        expect(await refused(installFromRepo(pool, shadyRepo, rooted(rootTv), id, 'stable'))).toMatch(/^repo_refused: .*official Homebrew repository/);
      }
      // A rooted TV still gets it through Homebrew Channel (root kept), from the copy the bridge downloaded and checked.
      expect(await installFromRepo(pool, shadyRepo, rooted(rootTv), 'org.example.honest', 'stable')).toEqual({
        appId: 'org.example.honest',
        version: '1.0.0',
        via: 'hbchannel',
      });
    } finally {
      await shady.close();
    }
  });

  it('turns a GitHub page of the file into its raw address, and HTML into text', () => {
    expect(githubRaw(new URL('https://github.com/GuiDev1994/aurora-tv/blob/main/repo.json'))?.href).toBe(
      'https://raw.githubusercontent.com/GuiDev1994/aurora-tv/main/repo.json',
    );
    expect(githubRaw(new URL('https://github.com/o/r/raw/v2/api/apps.json'))?.href).toBe('https://raw.githubusercontent.com/o/r/v2/api/apps.json');
    expect(githubRaw(new URL('https://github.com/o/r'))).toBeNull();
    expect(githubRaw(new URL('https://example.com/o/r/blob/main/repo.json'))).toBeNull();
    expect(plainText('<p>GameStream client. Up to <b>4K</b> &amp; 120&nbsp;Hz</p>')).toBe('GameStream client. Up to 4K & 120 Hz');
    // A manifestUrl entry without a manifest: kept (shown), and the manifest's address resolved against the page.
    const n = normalizePackage({ id: 'a.b', title: 'A', manifestUrl: 'apps/a.b/m.json' }, 'https://x.example/api/repo.json');
    expect(n?.manifestUrl).toBe('https://x.example/api/apps/a.b/m.json');
    expect(n?.package.manifest).toBeUndefined();
  });
});
