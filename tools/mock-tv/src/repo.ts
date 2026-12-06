import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fakeIpk } from './ipk.js';
import { makeIconPng } from './state.js';

/**
 * A fake webOS Homebrew repository (repo.webosbrew.org) for tests and UI development. Serves the same paths and
 * shapes as the real one: `/api/apps.json` (+ `/api/apps/<page>.json`), `/api/apps/<id>/full_description.html`,
 * icons, and the IPKs themselves (real, tiny IPKs from fakeIpk).
 */
export interface MockRepoApp {
  id: string;
  title: string;
  version: string;
  short?: string;
  rootRequired?: boolean | 'optional';
  webosRelease?: string;
  deviceSoC?: string[];
  beta?: string;
  /** Serve an IPK whose sha256 doesn't match the manifest. */
  badHash?: boolean;
  /** Serve a 404 for the IPK. */
  missingIpk?: boolean;
  description?: string;
  screenshots?: number;
  featured?: boolean;
  padBytes?: number;
  /** The id inside the IPK's control file, when it differs from the entry's (an IPK that installs another app). */
  ipkPackageId?: string;
  /** Other apps the IPK also carries (an IPK that installs more than the entry says). */
  ipkAlsoApps?: string[];
  /** Icon URL served as a redirect to http://localhost:<port>/… (a different, local origin). */
  iconRedirect?: boolean;
  /** Icon URL on http://localhost:<port> instead of the repository's own host. */
  iconOnLocalhost?: boolean;
  /** Serve this instead of a PNG for the icon (e.g. HTML). */
  iconBody?: string;
  /**
   * Like many third-party repositories (e.g. Aurora's repo.json): no embedded manifest, only a relative `manifestUrl`
   * whose `ipkUrl` is relative to the manifest itself; a relative icon; HTML in shortDescription.
   */
  manifestByUrl?: boolean;
  /** The manifest's app type (default web). */
  appType?: string;
  /** With manifestByUrl: HTTP statuses the manifest answers with first, one per request (then it works) — a flaky host. */
  manifestErrors?: number[];
}

/** The default catalogue: covers the states the UI has to show. Ids that the mock TV has installed are noted. */
export const MOCK_REPO_APPS: MockRepoApp[] = [
  {
    id: 'org.webosbrew.hbchannel',
    title: 'Homebrew Channel',
    version: '0.7.3',
    short: 'webOS Homebrew installer',
    featured: true,
    description: '<h2>Homebrew Channel</h2><p>Install apps from the <a href="https://www.webosbrew.org/">webOS Homebrew</a> repository.</p>',
  },
  {
    id: 'com.example.repoapp',
    title: 'Repo Example',
    version: '1.2.0',
    short: 'An app from the mock repository',
    featured: true,
    screenshots: 2,
    padBytes: 150_000,
    description:
      '<h2>About</h2><p>A <strong>sample</strong> app. See <a href="https://example.com/repoapp">the project</a>.</p>' +
      '<ul><li>One</li><li>Two with <code>code</code></li></ul>' +
      '<script>window.__pwned = true</script><img src="x" onerror="window.__pwned = true">' +
      '<p><a href="javascript:window.__pwned=true">bad link</a></p>',
  },
  // Installed at 0.4.6 on the mock TV → update available.
  { id: 'youtube.leanback.v4', title: 'YouTube AdFree', version: '0.5.0', short: 'YouTube TV without ads' },
  // Installed at the same version → nothing to update.
  { id: 'com.limelight.webos', title: 'Moonlight', version: '1.2.1', short: 'Game streaming client', appType: 'native' },
  { id: 'com.example.rootonly', title: 'Root Only Tool', version: '2.0.0', short: 'Needs a rooted TV', rootRequired: true },
  { id: 'com.example.future', title: 'Future App', version: '1.0.0', short: 'Needs a newer webOS', webosRelease: '>=99.0' },
  // Installed from the "LG Content Store" on the mock TV → conflict.
  { id: 'com.example.storeapp', title: 'Store App', version: '3.0.0', short: 'Also sold in the LG store' },
  { id: 'com.example.badhash', title: 'Broken Download', version: '1.0.0', short: 'Its IPK fails the checksum', badHash: true },
  { id: 'com.example.beta', title: 'Beta Channel App', version: '1.0.0', short: 'Has a beta', beta: '1.1.0-beta.1' },
  // Homebrew Channel's install step fails for it; the dev install works.
  { id: 'com.example.hbfail', title: 'Picky Installer App', version: '1.0.0', short: 'Homebrew Channel can’t install it' },
  { id: 'com.example.page2', title: 'Second Page App', version: '0.1.0', short: 'Listed on page 2' },
];

/** A small catalogue for a second repository, added in tests as a custom (unofficial) one. */
export const MOCK_CUSTOM_REPO_APPS: MockRepoApp[] = [
  {
    id: 'org.example.custom.player',
    title: 'Custom Player',
    version: '3.1.0',
    short: 'A player from a custom repository',
    description: '<p>From an <strong>unofficial</strong> repository.</p>',
  },
  { id: 'org.example.custom.tool', title: 'Custom Tool', version: '0.9.2', short: 'A tool from a custom repository' },
  { id: 'org.example.custom.stream', title: 'Stream Client', version: '1.3.0', short: 'Game streaming, <b>4K</b> &amp; HDR', manifestByUrl: true },
  // One package with two apps of the same publisher (like com.cleanyourtv.manager): installed only once the user agrees.
  { id: 'org.example.custom.suite', title: 'Custom Suite', version: '1.0.0', short: 'Comes with a helper app', ipkAlsoApps: ['org.example.custom.helper'] },
  // Its manifest's host never answers properly (like a slow GitHub download for a NAS): shown, but not checked.
  { id: 'org.example.custom.flaky', title: 'Flaky Host App', version: '1.0.0', short: 'Its manifest host is down', manifestByUrl: true, manifestErrors: Array<number>(10_000).fill(503) },
];

export interface MockRepo {
  /** The API base, like https://repo.webosbrew.org/api */
  url: string;
  port: number;
  apps: MockRepoApp[];
  /** Paths requested, newest last. */
  requests: string[];
  close(): Promise<void>;
}

export async function startMockRepo(
  opts: {
    port?: number;
    host?: string;
    apps?: MockRepoApp[];
    pageSize?: number;
    /** Serve the index only as repo.json (no apps.json), like webosappclub.github.io/repo.json. */
    repoJsonOnly?: boolean;
  } = {},
): Promise<MockRepo> {
  const apps = opts.apps ?? MOCK_REPO_APPS;
  const pageSize = opts.pageSize ?? 9;
  const host = opts.host ?? '127.0.0.1';
  const requests: string[] = [];
  const manifestTries = new Map<string, number>();
  const ipks = new Map<string, Buffer>();
  const ipkFor = (app: MockRepoApp, version: string) => {
    const key = `${app.id}@${version}`;
    let data = ipks.get(key);
    if (!data) {
      data = fakeIpk(app.ipkPackageId ?? app.id, version, app.title, app.padBytes ?? 0, { alsoApps: app.ipkAlsoApps });
      ipks.set(key, data);
    }
    return data;
  };
  let base = '';
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

  const manifest = (app: MockRepoApp, version: string, channel: 'stable' | 'beta') => {
    const data = ipkFor(app, version);
    return {
      id: app.id,
      version,
      type: app.appType ?? 'web',
      title: app.title,
      appDescription: app.short ?? app.title,
      iconUri: `${base.replace(/\/api$/, '')}/apps/icons/${app.id}.png`,
      sourceUrl: `https://example.com/${app.id}`,
      ...(app.rootRequired !== undefined ? { rootRequired: app.rootRequired } : {}),
      ipkUrl: `${base.replace(/\/api$/, '')}/apps/${app.id}/releases/${channel}-${version}.ipk`,
      ipkHash: { sha256: app.badHash ? '0'.repeat(64) : sha(data) },
      ipkSize: data.length,
    };
  };

  const item = (app: MockRepoApp) => {
    const root = base.replace(/\/api$/, '');
    const iconUri = app.iconRedirect
      ? `${root}/apps/icons/redirect/${app.id}.png`
      : app.iconOnLocalhost
        ? `${root.replace('127.0.0.1', 'localhost')}/apps/icons/${app.id}.png`
        : `${root}/apps/icons/${app.id}.png`;
    if (app.manifestByUrl) {
      return {
        id: app.id,
        title: app.title,
        // Relative to the index (/api/…json): /apps/icons/<id>.png and /api/apps/<id>/manifest.json.
        iconUri: `../apps/icons/${app.id}.png`,
        shortDescription: `<p>${app.short ?? app.title}</p>`,
        manifestUrl: `apps/${app.id}/manifest.json`,
      };
    }
    return {
      id: app.id,
      title: app.title,
      iconUri,
      manifestUrl: `https://example.com/${app.id}/manifest.json`,
      manifest: manifest(app, app.version, 'stable'),
      ...(app.beta ? { manifestBeta: manifest(app, app.beta, 'beta') } : {}),
      pool: 'main',
      shortDescription: app.short,
      ...(app.featured ? { featured: true } : {}),
      fullDescriptionUrl: `apps/${app.id}/full_description.html`,
      ...(app.webosRelease || app.deviceSoC
        ? { requirements: { ...(app.webosRelease ? { webosRelease: app.webosRelease } : {}), ...(app.deviceSoC ? { deviceSoC: app.deviceSoC } : {}) } }
        : {}),
      ...(app.screenshots
        ? {
            screenshots: Array.from({ length: app.screenshots }, (_, i) => ({
              url: `${root}/apps/${app.id}/screenshot-${i + 1}.png`,
              caption: `Screenshot ${i + 1}`,
              width: 1280,
              height: 720,
            })),
          }
        : {}),
    };
  };

  const maxPage = Math.max(1, Math.ceil(apps.length / pageSize));
  const page = (n: number) => ({
    paging: {
      page: n,
      count: Math.min(pageSize, apps.length - (n - 1) * pageSize),
      maxPage,
      itemsTotal: apps.length,
      prevUrl: n > 1 ? (n === 2 ? '/api/apps.json' : `/api/apps/${n - 1}.json`) : null,
      nextUrl: n < maxPage ? `/api/apps/${n + 1}.json` : null,
    },
    packages: apps.slice((n - 1) * pageSize, n * pageSize).map(item),
  });

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    requests.push(path);
    const json = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const notFound = () => res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
    let m: RegExpMatchArray | null;
    // Third-party repositories often name their index repo.json (Homebrew Channel takes any address).
    if ((path === '/api/apps.json' && !opts.repoJsonOnly) || path === '/api/repo.json') return json(page(1));
    // Other ways repositories get published: GitHub Pages also answers with a trailing slash (syspoke.github.io/backup.json/);
    // a pastebin "raw" page is text/plain, sometimes with a byte-order mark; a short link redirects to another site.
    if (path === '/api/repo.json/') return json(page(1));
    if (path === '/raw/repo') return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(`﻿${JSON.stringify(page(1))}`);
    if (path === '/s/repo') return res.writeHead(302, { location: `http://localhost:${port}/raw/repo` }).end();
    // A short link to a GitHub release file on another site (the release address is what to keep).
    if (path === '/s/release') return res.writeHead(302, { location: `http://localhost:${port}/o/r/releases/latest/download/repo.json` }).end();
    // A file of a GitHub release (/<owner>/<repo>/releases/download/<tag>/repo.json, or …/latest/download/…): its
    // address never changes, and it redirects to a signed address that works for a few minutes.
    if ((m = path.match(/^\/[\w.-]+\/[\w.-]+\/releases\/(?:latest\/download|download\/[\w.-]+)\/(repo|apps)\.json$/))) {
      return res.writeHead(302, { location: `/release-assets/${m[1]}.json?se=${Date.now() + 300_000}&sig=mock-signature` }).end();
    }
    if (path === '/release-assets/repo.json' || path === '/release-assets/apps.json') return json(page(1));
    if ((m = path.match(/^\/api\/apps\/([\w.-]+)\/manifest\.json$/))) {
      const app = apps.find((a) => a.id === m![1] && a.manifestByUrl);
      if (!app) return notFound();
      const tries = (manifestTries.get(app.id) ?? 0) + 1;
      manifestTries.set(app.id, tries);
      const status = app.manifestErrors?.[tries - 1];
      if (status) return res.writeHead(status, { 'content-type': 'text/plain' }).end(`HTTP ${status}`);
      // The IPK address relative to this manifest, as in a GitHub release (…/download/<name>.ipk).
      return json({ ...manifest(app, app.version, 'stable'), ipkUrl: `../../../apps/${app.id}/releases/stable-${app.version}.ipk` });
    }
    if ((m = path.match(/^\/api\/apps\/(\d+)\.json$/))) {
      const n = Number(m[1]);
      return n >= 1 && n <= maxPage ? json(page(n)) : notFound();
    }
    if ((m = path.match(/^\/api\/apps\/([\w.-]+)\/full_description\.html$/))) {
      const app = apps.find((a) => a.id === m![1]);
      if (!app) return notFound();
      return res.writeHead(200, { 'content-type': 'text/html' }).end(app.description ?? `<p>${app.short ?? app.title}</p>`);
    }
    if ((m = path.match(/^\/apps\/icons\/redirect\/([\w.-]+)\.png$/))) {
      return res.writeHead(302, { location: `http://localhost:${port}/apps/icons/${m[1]}.png` }).end();
    }
    if ((m = path.match(/^\/apps\/icons\/([\w.-]+)\.png$/)) || (m = path.match(/^\/apps\/([\w.-]+)\/screenshot-\d+\.png$/))) {
      const i = apps.findIndex((a) => a.id === m![1]);
      if (i < 0) return notFound();
      const body = apps[i]!.iconBody;
      if (body !== undefined) return res.writeHead(200, { 'content-type': 'image/png' }).end(body);
      const rgb: [number, number, number] = [[220, 60, 90], [60, 130, 220], [40, 170, 120], [230, 150, 40]][i % 4] as [number, number, number];
      return res.writeHead(200, { 'content-type': 'image/png' }).end(makeIconPng(rgb, 96));
    }
    if ((m = path.match(/^\/apps\/([\w.-]+)\/releases\/(stable|beta)-(.+)\.ipk$/))) {
      const app = apps.find((a) => a.id === m![1]);
      if (!app || app.missingIpk) return notFound();
      const data = ipkFor(app, m[3]!);
      return res.writeHead(200, { 'content-type': 'application/vnd.debian.binary-package', 'content-length': data.length }).end(data);
    }
    notFound();
  });
  let port = 0;
  await new Promise<void>((r) => server.listen(opts.port ?? 0, host, () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://${host}:${port}/api`;
  return {
    url: base,
    port,
    apps,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
