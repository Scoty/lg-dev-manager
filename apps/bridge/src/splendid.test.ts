import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startMockGithub, startMockTv, type MockGithub, type MockTv } from '@lgdm/mock-tv';
import { startServer } from './server.js';
import { connect, type TestClient } from './testing/rpcClient.js';
import { SshPool } from './ssh/pool.js';
import { RepoClient } from './repo/repo.js';
import { LitefinClient } from './litefin/litefin.js';
import { SplendidClient } from './splendid/splendid.js';

const TOKEN = 'splendid-test-token';
const ORIGIN = 'http://localhost:5173';
let server: Server;
let gh: MockGithub;
let devTv: MockTv;
let hbTv: MockTv;
let ws: WebSocket;
let client: TestClient;
let frames: any[] = [];

const call = (method: string, params?: unknown): Promise<any> => client.call(method, params);

beforeAll(async () => {
  [gh, devTv, hbTv] = await Promise.all([startMockGithub(), startMockTv(), startMockTv({ username: 'root', password: 'alpine', hbchannel: true })]);
  server = await startServer(
    { host: '127.0.0.1', port: 0, allowedOrigins: [ORIGIN], token: TOKEN, dev: true, splendidUrl: gh.splendidUrl },
    new SshPool(),
    new RepoClient('http://127.0.0.1:1/api'),
    new LitefinClient(gh.url),
  );
  client = await connect(server, { origin: ORIGIN, token: TOKEN });
  ws = client.ws;
  frames = client.messages;
});
afterAll(async () => {
  ws.close();
  await new Promise<void>((r) => server.close(() => r()));
  await Promise.all([gh.close(), devTv.close(), hbTv.close()]);
});

const devmode = () => ({ host: devTv.host, port: devTv.sshPort, username: 'prisoner', auth: { kind: 'key', privateKey: devTv.privateKey, passphrase: devTv.passphrase } });
const rooted = () => ({ host: hbTv.host, port: hbTv.sshPort, username: 'root', auth: { kind: 'password', password: 'alpine' } });

describe('splendid.list', () => {
  it('says the bridge has the Splendid page', async () => {
    const other = await connect(server, { origin: ORIGIN, token: TOKEN });
    try {
      expect(other.hello.result.features).toContain('splendid');
    } finally {
      other.ws.close();
    }
  });

  it('lists the launcher’s releases (pre-releases too), newest first, and nothing else from the repository', async () => {
    const res = (await call('splendid.list')).result;
    // The draft, Splendid Player's and the server's releases and the dev builds are left out.
    expect(res.releases.map((r: any) => r.tag)).toEqual(['v0.1.1', 'v0.1.0']);
    expect(res.releases[0]).toMatchObject({
      version: '0.1.1',
      prerelease: true,
      asset: { name: 'uk.scoty.splendid_0.1.1_arm.ipk', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(res.releases[0].build).toBeUndefined();
  });

  it('lists the dev builds with their number, commit and message — not one still building', async () => {
    const res = (await call('splendid.list', { channel: 'dev' })).result;
    expect(res.releases.map((r: any) => r.tag)).toEqual(['dev-b47-0ac5e76', 'dev-b46-0adcb34']);
    expect(res.releases[0]).toMatchObject({
      version: '0.2.0',
      title: 'Splendid dev build #47',
      // Plain text, as written (the page never renders it as HTML).
      build: { number: 47, commit: '0ac5e76', message: 'feat(smart-home): heating <b>panels</b>' },
    });
  });

  it('keeps the list for a while, and refreshes on request (one request for both lists)', async () => {
    const n = () => gh.requests.filter((r) => r.startsWith('/repos/Scoty/')).length;
    const before = n();
    await call('splendid.list');
    await call('splendid.list', { channel: 'dev' });
    expect(n()).toBe(before);
    await call('splendid.list', { refresh: true });
    expect(n()).toBe(before + 1);
  });
});

describe('splendid.install', () => {
  it('installs a release with the Dev Mode installer', async () => {
    const res = await call('splendid.install', { device: devmode(), tag: 'v0.1.0', opId: 's1' });
    expect(res.result).toEqual({ appId: 'uk.scoty.splendid', version: '0.1.0', via: 'devmode' });
    expect(devTv.state.apps.find((a) => a.id === 'uk.scoty.splendid')?.version).toBe('0.1.0');
    expect(frames.some((f) => f.event === 'op.progress' && f.data.opId === 's1')).toBe(true);
    expect(frames.some((f) => f.event === 'cmd.log' && /GET .*Scoty\/Splendid\/releases\/download\/v0\.1\.0\/uk\.scoty\.splendid_0\.1\.0_arm\.ipk/.test(f.data.command))).toBe(true);
  });

  it('installs a dev build on a rooted TV through Homebrew Channel', async () => {
    const res = await call('splendid.install', { device: rooted(), tag: 'dev-b46-0adcb34', opId: 's2', channel: 'dev' });
    expect(res.result).toEqual({ appId: 'uk.scoty.splendid', version: '0.2.0', via: 'hbchannel' });
    expect(hbTv.state.apps.find((a) => a.id === 'uk.scoty.splendid')?.version).toBe('0.2.0');
  });

  it('only installs what the lists name, from the list it was asked about', async () => {
    const notFound = async (params: Record<string, unknown>) => (await call('splendid.install', { device: devmode(), opId: 'sx', ...params })).error;
    expect(await notFound({ tag: 'dev-b46-0adcb34' })).toMatchObject({ code: 'splendid_not_found' });
    expect(await notFound({ tag: 'v0.1.0', channel: 'dev' })).toMatchObject({ code: 'splendid_not_found' });
    expect(await notFound({ tag: 'player-v0.12.0' })).toMatchObject({ code: 'splendid_not_found' });
    expect(await notFound({ tag: 'v0.3.0' })).toMatchObject({ code: 'splendid_not_found', message: expect.stringMatching(/isn’t among the latest releases/) });
    expect(await notFound({ tag: 'dev-b48-cafe123', channel: 'dev' })).toMatchObject({ code: 'splendid_not_found' });
  });
});

describe('splendid.installed', () => {
  it('names the build on the TV from its build.json', async () => {
    expect((await call('splendid.installed', { device: devmode() })).result).toEqual({ channel: 'release', tag: 'v0.1.0', version: '0.1.0', commit: '1234abc' });
    expect((await call('splendid.installed', { device: rooted() })).result).toEqual({
      channel: 'dev',
      tag: 'dev-b46-0adcb34',
      version: '0.2.0',
      build: 46,
      commit: '0adcb34',
    });
    // Without Splendid (or a package without build.json): nothing to say.
    const apps = devTv.state.apps;
    devTv.state.apps = apps.filter((a) => a.id !== 'uk.scoty.splendid');
    try {
      expect((await call('splendid.installed', { device: devmode() })).result).toEqual({});
    } finally {
      devTv.state.apps = apps;
    }
    // Only known fields, in the shapes expected.
    const app = devTv.state.apps.find((a) => a.id === 'uk.scoty.splendid')!;
    const real = app.buildJson;
    app.buildJson = JSON.stringify({ channel: 'nightly', tag: '../../etc', version: '0.1.0', build: -1, commit: 'zz' });
    try {
      expect((await call('splendid.installed', { device: devmode() })).result).toEqual({ version: '0.1.0' });
    } finally {
      app.buildJson = real;
    }
  });
});

describe('SplendidClient', () => {
  it('keeps only the launcher’s own files from this repository, matching the release’s version', () => {
    const c = new SplendidClient('https://api.github.com/repos/Scoty/Splendid');
    expect(c.downloadPrefix).toBe('https://github.com/Scoty/Splendid/releases/download/');
    const dl = (tag: string, name: string, repo = 'Scoty/Splendid') => `https://github.com/${repo}/releases/download/${tag}/${name}`;
    const entries = c.parse([
      { tag_name: 'v1.0.0', published_at: '2026-01-01T00:00:00Z', assets: [{ name: 'uk.scoty.splendid_1.0.0_arm.ipk', size: 1, browser_download_url: dl('v1.0.0', 'uk.scoty.splendid_1.0.0_arm.ipk', 'someone/else') }] },
      { tag_name: 'v1.1.0', published_at: '2026-01-02T00:00:00Z', assets: [{ name: 'uk.scoty.splendid_1.0.9_arm.ipk', size: 1, browser_download_url: dl('v1.1.0', 'uk.scoty.splendid_1.0.9_arm.ipk') }] },
      { tag_name: 'v1.2.0', published_at: '2026-01-03T00:00:00Z', assets: [{ name: 'uk.scoty.splendid_1.2.0_arm.ipk', size: 9, browser_download_url: dl('v1.2.0', 'uk.scoty.splendid_1.2.0_arm.ipk') }] },
      { tag_name: 'dev-b3-abcdef1', published_at: '2026-01-04T00:00:00Z', assets: [{ name: 'uk.scoty.splendid_1.3.0_arm.ipk', size: 9, browser_download_url: dl('dev-b3-abcdef1', 'uk.scoty.splendid_1.3.0_arm.ipk') }] },
      { tag_name: 'dev-b4-nothex!', published_at: '2026-01-05T00:00:00Z', assets: [] },
    ]);
    expect(entries.map((e) => [e.channel, e.release.tag])).toEqual([
      ['stable', 'v1.2.0'],
      ['dev', 'dev-b3-abcdef1'],
    ]);
  });
});
