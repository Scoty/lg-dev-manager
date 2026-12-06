import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAr, buildTar, fakeIpk, startMockTv, type MockTv } from '@lgdm/mock-tv';
import type { DeviceTarget, OpProgress } from '@lgdm/protocol';
import { HB_INCOMING_SWEEP_AGE_MS, appIcon, installIpk, launchApp, listApps, removeApp } from './apps/apps.js';
import { deviceInfo, generateKey, storageInfo } from './devices/info.js';
import { powerStateOf, tvPower } from './devices/power.js';
import { RpcError } from './rpc/errors.js';
import { checkUntrustedIpk, readIpkControl, siblingNamespace, untrustedIpkProblem } from './apps/ipk.js';
import { SshPool, type ExecResult, type SshRunner } from './ssh/pool.js';
import { putFile, readFile } from './ssh/transfer.js';

const pool = new SshPool(1000);
let devTv: MockTv; // Dev Mode, SFTP, no Homebrew Channel
let streamTv: MockTv; // Dev Mode, no SFTP (cat over exec)
let rootTv: MockTv; // rooted, Homebrew Channel
let noTunnelTv: MockTv; // rooted, Homebrew Channel, remote forwarding refused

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

const collect = () => {
  const events: Omit<OpProgress, 'opId'>[] = [];
  return { events, progress: (p: Omit<OpProgress, 'opId'>) => events.push(p) };
};

/** The shared pool, with `exec` answered by `hook` when it returns a result (and watched when it doesn't). */
const hooked = (hook: (command: string) => ExecResult | undefined): SshRunner => ({
  acquire: (t) => pool.acquire(t),
  execRaw: (t, c, o) => pool.execRaw(t, c, o),
  exec: (t, c, o) => {
    const answer = hook(c);
    return answer ? Promise.resolve(answer) : pool.exec(t, c, o);
  },
  open: (t, c) => pool.open(t, c),
  sftp: (t) => pool.sftp(t),
  traceOp: (t, k, l, fn) => pool.traceOp(t, k, l, fn),
});

const tempFiles = (tv: MockTv) => [...tv.state.files.keys()].filter((f) => f.startsWith('/media/developer/temp/'));
const hbDownloads = (tv: MockTv) => [...tv.state.files.keys()].filter((f) => f.startsWith('/tmp/.hbchannel-incoming-'));

beforeAll(async () => {
  [devTv, streamTv, rootTv, noTunnelTv] = await Promise.all([
    startMockTv(),
    startMockTv({ sftp: false }),
    startMockTv({ username: 'root', password: 'alpine', hbchannel: true }),
    startMockTv({ username: 'root', password: 'alpine', hbchannel: true, forwarding: false }),
  ]);
});
afterAll(async () => {
  pool.close();
  await Promise.all([devTv, streamTv, rootTv, noTunnelTv].map((t) => t.close()));
});

describe('device info', () => {
  it('reads model, webOS and firmware version', async () => {
    expect(await deviceInfo(pool, devmode(devTv))).toEqual({
      modelName: 'OLED55C36LC',
      osVersion: '8.0.0',
      firmwareVersion: '03.00.00',
      socName: 'mock-tv',
    });
  });

  it('reads developer partition usage', async () => {
    expect(await storageInfo(pool, devmode(devTv))).toEqual({ total: 1_843_200, used: 638_800, available: 1_204_400 });
  });

  it('generates a key the TV accepts once authorized', async () => {
    const key = generateKey('test');
    expect(key.publicKey).toMatch(/^ssh-ed25519 \S+ test$/);
    expect(key.fingerprint).toMatch(/^SHA256:/);
    rootTv.authorize(key.publicKey);
    const res = await pool.exec({ ...rooted(rootTv), auth: { kind: 'key', privateKey: key.privateKey } }, 'id -u');
    expect(res.stdout.trim()).toBe('0');
  });
});

describe('apps', () => {
  it('lists installed apps', async () => {
    const apps = await listApps(pool, devmode(devTv));
    expect(apps.map((a) => a.id)).toEqual(['com.example.hello', 'youtube.leanback.v4', 'com.limelight.webos']);
    expect(apps[0]).toMatchObject({ title: 'Hello World', version: '1.0.0', icon: 'icon.png' });
  });

  it('launches apps and reports unknown ones', async () => {
    await launchApp(pool, devmode(devTv), 'com.example.hello');
    expect(devTv.state.launched).toContain('com.example.hello');
    expect(await code(launchApp(pool, devmode(devTv), 'com.missing'))).toBe('luna_error');
  });

  it('reads the power state, and launches only when the TV can show the app', async () => {
    const tv = devTv;
    try {
      expect(await tvPower(pool, devmode(tv))).toEqual({ state: 'on', raw: 'Active' });

      // Standby (Quick Start+): installs work, a launch would show nothing — refused with a clear reason.
      tv.state.power = { state: 'Active Standby' };
      expect(await tvPower(pool, devmode(tv))).toEqual({ state: 'standby', raw: 'Active Standby' });
      tv.state.launched.length = 0;
      expect(await code(launchApp(pool, devmode(tv), 'com.example.hello'))).toBe('tv_off');
      expect(tv.state.launched).toEqual([]);

      // Screen turned off while on: launch, then the picture comes back.
      tv.state.power = { state: 'Screen Off' };
      await launchApp(pool, devmode(tv), 'com.example.hello');
      expect(tv.state.launched).toEqual(['com.example.hello']);
      expect(tv.state.power).toEqual({ state: 'Active' });

      // Turning off right now.
      tv.state.power = { state: 'Active', processing: 'Request Power Off' };
      expect((await tvPower(pool, devmode(tv))).state).toBe('standby');
    } finally {
      tv.state.power = { state: 'Active' };
    }
  });

  it('reads the power state like Home Assistant does, and never blocks on an answer it doesn’t know', () => {
    expect(powerStateOf({ state: 'Active' })).toBe('on');
    expect(powerStateOf({ state: 'Screen Saver' })).toBe('on');
    expect(powerStateOf({ state: 'Screen Off' })).toBe('screenOff');
    for (const state of ['Active Standby', 'Suspend', 'Power Off']) expect(powerStateOf({ state })).toBe('standby');
    expect(powerStateOf({ state: 'Active', processing: 'Prepare Suspend' })).toBe('standby');
    expect(powerStateOf({ returnValue: true })).toBe('unknown');
    expect(powerStateOf({ state: 'Something New' })).toBe('unknown');
  });

  it('reads icons over SFTP and over cat', async () => {
    for (const tv of [devTv, streamTv]) {
      const [app] = await listApps(pool, devmode(tv));
      const icon = await appIcon(pool, devmode(tv), `${app!.folderPath}/${app!.icon}`);
      expect(icon.mime).toBe('image/png');
      expect(Buffer.from(icon.base64, 'base64').subarray(1, 4).toString()).toBe('PNG');
    }
  });

  it('only reads image files as icons', async () => {
    expect(await code(appIcon(pool, devmode(devTv), '/etc/prefs/properties/machineName'))).toBe('bad_request');
  });

  it('refuses icons that are too large', async () => {
    devTv.state.files.set('/media/developer/big.png', Buffer.alloc(2 * 1024 * 1024));
    streamTv.state.files.set('/media/developer/big.png', Buffer.alloc(2 * 1024 * 1024));
    expect(await code(appIcon(pool, devmode(devTv), '/media/developer/big.png'))).toBe('file_too_large');
    expect(await code(appIcon(pool, devmode(streamTv), '/media/developer/big.png'))).toBe('file_too_large');
  });
});

describe('install (Dev Mode: copy + appinstalld)', () => {
  for (const [label, get] of [
    ['SFTP', () => devTv],
    ['cat over exec', () => streamTv],
  ] as const) {
    it(`installs an IPK via ${label}, reports progress and cleans up`, async () => {
      const tv = get();
      const { events, progress } = collect();
      const res = await installIpk(pool, devmode(tv), 'new.ipk', fakeIpk('com.example.new', '2.0.0', 'New App', 300_000), progress);
      expect(res).toEqual({ appId: 'com.example.new', via: 'devmode' });
      expect(tv.state.apps.find((a) => a.id === 'com.example.new')).toMatchObject({ version: '2.0.0', title: 'New App' });
      expect(tempFiles(tv)).toEqual([]);
      const stages = [...new Set(events.map((e) => e.stage))];
      expect(stages).toEqual(['upload', 'verify', 'install', 'cleanup']);
      expect(events.filter((e) => e.stage === 'upload').at(-1)?.percent).toBe(100);
      expect(events.some((e) => e.stage === 'install' && e.percent === 50)).toBe(true);
    });
  }

  it('maps a broken package to install_failed and still cleans up', async () => {
    const res = installIpk(pool, devmode(devTv), 'bad.ipk', Buffer.from('not an ipk'));
    await expect(res).rejects.toMatchObject({ code: 'install_failed', message: '-1: FAILED_IPKG_INSTALL' });
    expect(tempFiles(devTv)).toEqual([]);
  });

  it('maps errorCode -5 to insufficient_space', async () => {
    const ipk = fakeIpk('com.example.huge', '1.0.0', 'MOCK_NO_SPACE');
    expect(await code(installIpk(pool, devmode(devTv), 'huge.ipk', ipk))).toBe('insufficient_space');
  });

  it('removes apps with progress, and reports unknown ones', async () => {
    const { events, progress } = collect();
    await removeApp(pool, devmode(devTv), 'com.example.new', progress);
    expect(devTv.state.apps.some((a) => a.id === 'com.example.new')).toBe(false);
    expect(events.map((e) => e.text)).toContain('removing');
    expect(await code(removeApp(pool, devmode(devTv), 'com.example.new'))).toBe('remove_failed');
  });
});

describe('install (Homebrew Channel)', () => {
  it('serves the IPK over a reverse tunnel and lets Homebrew Channel install it', async () => {
    const { events, progress } = collect();
    const res = await installIpk(pool, rooted(rootTv), 'hb.ipk', fakeIpk('com.example.hb', '1.2.3', 'HB App', 100_000), progress);
    expect(res).toEqual({ appId: 'com.example.hb', via: 'hbchannel' });
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.hb')).toBe(true);
    expect(tempFiles(rootTv)).toEqual([]);
    expect(events.map((e) => e.text)).toEqual(expect.arrayContaining(['Sending IPK to the TV…', 'Verifying…', 'Installing…']));
  });

  it('reports Homebrew Channel failures', async () => {
    await expect(installIpk(pool, rooted(rootTv), 'bad.ipk', Buffer.from('nope'))).rejects.toMatchObject({
      code: 'install_failed',
      message: 'Installation failed: -1: FAILED_IPKG_INSTALL',
    });
  });

  it("removes the download Homebrew Channel leaves in /tmp, whether the install worked or not", async () => {
    await installIpk(pool, rooted(rootTv), 'hb2.ipk', fakeIpk('com.example.hb2', '1.0.0', 'HB App 2', 50_000));
    await installIpk(pool, rooted(rootTv), 'bad.ipk', Buffer.from('nope')).catch(() => {});
    expect(hbDownloads(rootTv)).toEqual([]);
  });

  it('sweeps hour-old Homebrew Channel downloads but not ones another installer may still use', async () => {
    const old = `/tmp/.hbchannel-incoming-${Date.now() - HB_INCOMING_SWEEP_AGE_MS - 60_000}.ipk`;
    const recent = `/tmp/.hbchannel-incoming-${Date.now() - 60_000}.ipk`;
    rootTv.state.files.set(old, Buffer.from('old'));
    rootTv.state.files.set(recent, Buffer.from('recent'));
    await installIpk(pool, rooted(rootTv), 'hb3.ipk', fakeIpk('com.example.hb3'));
    expect(hbDownloads(rootTv)).toEqual([recent]);
    rootTv.state.files.delete(recent);
  });

  it("leaves another installer's download that appears during an install", async () => {
    // The same TV saved under a second address, another bridge or the Homebrew Channel app downloads at the same time.
    const other = `/tmp/.hbchannel-incoming-${Date.now() + 5}.ipk`;
    // It starts after the listing that comes before this install (the clock is read next).
    const runner = hooked((command) => {
      if (command === 'date +%s') rootTv.state.files.set(other, Buffer.from('another install'));
      return undefined;
    });
    await installIpk(runner, rooted(rootTv), 'hb4.ipk', fakeIpk('com.example.hb4', '1.0.0', 'HB App 4', 30_000));
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.hb4')).toBe(true);
    expect(hbDownloads(rootTv)).toEqual([other]);
    rootTv.state.files.delete(other);
  });

  it('leaves both downloads when another installer fetched the same package meanwhile (which is whose can’t be told)', async () => {
    const ipk = fakeIpk('com.example.hb6', '1.0.0', 'HB App 6', 30_000);
    const other = `/tmp/.hbchannel-incoming-${Date.now() + 5}.ipk`;
    const runner = hooked((command) => {
      if (command === 'date +%s') rootTv.state.files.set(other, ipk);
      return undefined;
    });
    await installIpk(runner, rooted(rootTv), 'hb6.ipk', ipk);
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.hb6')).toBe(true);
    // The other one is still there (its install may not have read it yet), and so is this install's: the hourly sweep.
    expect(hbDownloads(rootTv)).toContain(other);
    expect(hbDownloads(rootTv)).toHaveLength(2);
    for (const f of hbDownloads(rootTv)) rootTv.state.files.delete(f);
  });

  it('removes nothing new when /tmp could not be listed before the install', async () => {
    const recent = `/tmp/.hbchannel-incoming-${Date.now() - 60_000}.ipk`;
    rootTv.state.files.set(recent, Buffer.from('recent'));
    let listings = 0;
    const runner = hooked((command) =>
      command === 'ls -A /tmp' && ++listings === 1 ? { stdout: '', stderr: 'ls: /tmp: Resource busy\n', exitCode: 1 } : undefined,
    );
    await installIpk(runner, rooted(rootTv), 'hb5.ipk', fakeIpk('com.example.hb5', '1.0.0', 'HB App 5', 30_000));
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.hb5')).toBe(true);
    expect(hbDownloads(rootTv)).toContain(recent);
    // This install's own download is left for the hourly sweep.
    expect(hbDownloads(rootTv)).toHaveLength(2);
    for (const f of hbDownloads(rootTv)) rootTv.state.files.delete(f);
  });

  it('still removes the download when the TV turns away the first listing after the install', async () => {
    let listings = 0;
    const runner: SshRunner = {
      ...hooked(() => undefined),
      exec: (t, c, o) =>
        c === 'ls -A /tmp' && ++listings === 2
          ? Promise.reject(new RpcError('command_failed', 'The TV did not accept the command.', 'Unable to exec'))
          : pool.exec(t, c, o),
    };
    await installIpk(runner, rooted(rootTv), 'hb6.ipk', fakeIpk('com.example.hb6', '1.0.0', 'HB App 6', 30_000));
    expect(rootTv.state.apps.some((a) => a.id === 'com.example.hb6')).toBe(true);
    expect(listings).toBe(3);
    expect(hbDownloads(rootTv)).toEqual([]);
  });

  it('runs one Homebrew Channel install at a time on a TV', async () => {
    const first = collect();
    const second = collect();
    const results = await Promise.all([
      installIpk(pool, rooted(rootTv), 'a.ipk', fakeIpk('com.example.parallel.a', '1.0.0', 'A', 80_000), first.progress),
      installIpk(pool, rooted(rootTv), 'b.ipk', fakeIpk('com.example.parallel.b', '1.0.0', 'B', 80_000), second.progress),
    ]);
    expect(results.map((r) => r.appId)).toEqual(['com.example.parallel.a', 'com.example.parallel.b']);
    expect(second.events.map((e) => e.text)).toContain('Waiting for the other install on this TV to finish…');
    expect(hbDownloads(rootTv)).toEqual([]);
  });

  it('falls back to the dev install when the TV refuses the tunnel', async () => {
    const res = await installIpk(pool, rooted(noTunnelTv), 'x.ipk', fakeIpk('com.example.fallback'));
    expect(res).toEqual({ appId: 'com.example.fallback', via: 'devmode' });
  });
});

describe('file transfer', () => {
  it('writes and reads back binary data both ways', async () => {
    const data = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 256));
    for (const tv of [devTv, streamTv]) {
      expect(await putFile(pool, devmode(tv), '/media/developer/temp-check.bin', data)).toBe(tv === devTv ? 'sftp' : 'stream');
      expect((await readFile(pool, devmode(tv), '/media/developer/temp-check.bin', 1 << 20)).equals(data)).toBe(true);
    }
  });

  it('reports writes outside the Dev Mode jail', async () => {
    expect(await code(putFile(pool, devmode(devTv), '/usr/x', Buffer.from('x')))).toBe('transfer_failed');
    expect(await code(putFile(pool, devmode(streamTv), '/usr/x', Buffer.from('x')))).toBe('transfer_failed');
  });
});

describe('IPK control', () => {
  it('reads Package and Version from a real ar + control.tar.gz layout', () => {
    expect(readIpkControl(fakeIpk('org.example.kodi', '21.1.0', 'Kodi', 5000))).toMatchObject({
      Package: 'org.example.kodi',
      Version: '21.1.0',
      Description: 'Kodi',
    });
  });

  it('checks strictly that an untrusted IPK installs only its own app', async () => {
    const id = 'org.example.nice';
    expect(await untrustedIpkProblem(fakeIpk(id), id)).toBeNull();
    expect(await untrustedIpkProblem(fakeIpk('org.example.other'), id)).toBe('it is org.example.other');
    expect(await untrustedIpkProblem(fakeIpk(id, '1.0.0', id, 0, { alsoApps: ['org.webosbrew.hbchannel'] }), id)).toMatch(
      /also installs org\.webosbrew\.hbchannel/,
    );
    // A second app only in the id's namespace (org.example.*), and listed for the user to agree to.
    expect(await checkUntrustedIpk(fakeIpk(id, '1.0.0', id, 0, { alsoApps: [`${id}.second`] }), id)).toEqual({ problem: null, also: [`${id}.second`] });
    expect(await untrustedIpkProblem(fakeIpk(id, '1.0.0', id, 0, { alsoApps: ['org.other.second'] }), id)).toMatch(/also installs org\.other\.second/);

    const json = (o: unknown) => Buffer.from(JSON.stringify(o));
    const ipk = (control: string, data: { name: string; data: Buffer; type?: string; link?: string }[], extra: { name: string; data: Buffer }[] = []) =>
      buildAr([
        { name: 'debian-binary', data: Buffer.from('2.0\n') },
        { name: 'control.tar.gz', data: gzipSync(buildTar([{ name: './control', data: Buffer.from(control) }])) },
        { name: 'data.tar.gz', data: gzipSync(buildTar(data)) },
        ...extra,
      ]);
    const own = [{ name: `./usr/palm/applications/${id}/appinfo.json`, data: json({ id }) }];
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, own), id)).toBeNull();
    // opkg reads the first paragraph, a quick parser the last line: refuse anything they could read differently.
    expect(await untrustedIpkProblem(ipk(`Package: org.webosbrew.hbchannel\n\nPackage: ${id}\n`, own), id)).toMatch(/more than one paragraph/);
    expect(await untrustedIpkProblem(ipk(`Package: org.webosbrew.hbchannel\npackage: ${id}\n`, own), id)).toMatch(/exactly one package/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, own, [{ name: 'control.tar.gz', data: Buffer.from('x') }]), id)).toMatch(/same name/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, own, [{ name: 'data.tar.xz', data: Buffer.from('x') }]), id)).toMatch(/single data/);
    // What the data really installs: folder names and the ids inside the metadata files.
    const lying = [{ name: `./usr/palm/applications/${id}/appinfo.json`, data: json({ id: 'org.webosbrew.hbchannel' }) }];
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, lying), id)).toMatch(/also installs org\.webosbrew\.hbchannel \(named in appinfo\.json\)/);
    const svc = [...own, { name: `./usr/palm/services/com.webos.service.x/services.json`, data: json({ id: 'com.webos.service.x' }) }];
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, svc), id)).toMatch(/also installs com\.webos\.service\.x/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, [...own, { name: './../../etc/passwd', data: Buffer.from('x') }]), id)).toMatch(/climbs out/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, [{ name: './payload.bin', data: Buffer.from('x') }]), id)).toMatch(/no app or package folder/);
    expect(await untrustedIpkProblem(Buffer.from('not an ipk'), id)).toMatch(/isn’t an IPK/);
    // Ways around a quick folder check: another app next to its own (only services may share the prefix), `.`
    // segments, the last of two pax paths, links out of the folder.
    const shortId = 'org.webosbrew';
    const sneaky = (name: string) => [{ name: `./usr/palm/applications/${shortId}/appinfo.json`, data: json({ id: shortId }) }, { name, data: Buffer.from('x') }];
    expect(await untrustedIpkProblem(ipk(`Package: ${shortId}\n`, sneaky('./usr/palm/applications/org.webosbrew.hbchannel/x')), shortId)).toMatch(/also installs org\.webosbrew\.hbchannel/);
    expect(await untrustedIpkProblem(ipk(`Package: ${shortId}\n`, sneaky(`./usr/palm/services/${shortId}.svc/x`)), shortId)).toBeNull();
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, [...own, { name: './usr/./palm/applications/evil/x', data: Buffer.from('x') }]), id)).toMatch(/also installs evil/);
    const paxRecord = (key: string, value: string) => {
      const rest = ` ${key}=${value}\n`;
      let n = rest.length + 1;
      while (String(n).length + rest.length !== n) n++;
      return `${n}${rest}`;
    };
    const twoPaths = Buffer.from(paxRecord('path', `usr/palm/applications/${id}/x`) + paxRecord('path', 'usr/palm/applications/evil/x'));
    const paxed = [{ name: 'PaxHeader', data: twoPaths, type: 'x' }, { name: `./usr/palm/applications/${id}/x`, data: Buffer.from('x') }];
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, [...own, ...paxed]), id)).toMatch(/also installs evil/);
    const link = (target: string) => [...own, { name: `./usr/palm/applications/${id}/l`, data: Buffer.alloc(0), type: '2', link: target }];
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, link('../org.webosbrew.hbchannel')), id)).toMatch(/points outside/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, link('/media/developer')), id)).toMatch(/points outside/);
    expect(await untrustedIpkProblem(ipk(`Package: ${id}\n`, link('lib/x.so.1')), id)).toBeNull();
  });

  it('lets a package bring its publisher’s other apps along (listed for the user), and ignores metadata deep in a folder', async () => {
    const json = (o: unknown) => Buffer.from(JSON.stringify(o));
    const ipk = (id: string, data: { name: string; data: Buffer }[]) =>
      buildAr([
        { name: 'debian-binary', data: Buffer.from('2.0\n') },
        { name: 'control.tar.gz', data: gzipSync(buildTar([{ name: './control', data: Buffer.from(`Package: ${id}\n`) }])) },
        { name: 'data.tar.gz', data: gzipSync(buildTar(data)) },
      ]);
    // Like com.cleanyourtv.manager: two more apps and a service, all com.vendor.*.
    const id = 'com.vendor.manager';
    const app = (name: string) => ({ name: `./usr/palm/applications/${name}/appinfo.json`, data: json({ id: name }) });
    const multi = [
      app(id),
      app('com.vendor.notify'),
      app('com.vendor.picker'),
      { name: `./usr/palm/packages/${id}/packageinfo.json`, data: json({ id, app: id, services: ['com.vendor.manager.service'] }) },
      { name: './usr/palm/services/com.vendor.manager.service/services.json', data: json({ id: 'com.vendor.manager.service' }) },
    ];
    expect(await checkUntrustedIpk(ipk(id, multi), id)).toEqual({ problem: null, also: ['com.vendor.notify', 'com.vendor.picker'] });
    // Never another publisher's app, the TV's or Homebrew's namespaces, or a code host's shared one.
    expect(await untrustedIpkProblem(ipk(id, [app(id), app('com.other.thing')]), id)).toMatch(/also installs com\.other\.thing/);
    expect(await untrustedIpkProblem(ipk(id, [app(id), { name: './usr/palm/applications/com.vendor.x/appinfo.json', data: json({ id: 'com.webos.app.browser' }) }]), id)).toMatch(
      /also installs com\.webos\.app\.browser \(named in appinfo\.json\)/,
    );
    for (const [own, other] of [
      ['com.webos.app.mine', 'com.webos.app.browser'],
      ['org.webosbrew.mine', 'org.webosbrew.hbchannel'],
      ['io.github.app', 'io.github.other'],
    ]) {
      expect(siblingNamespace(own!)).toBeNull();
      expect(await untrustedIpkProblem(ipk(own!, [app(own!), app(other!)]), own!)).toMatch(/also installs/);
    }
    // A user's namespace on a code host is theirs.
    expect(siblingNamespace('io.github.someone.tv')).toBe('io.github.someone');
    expect(siblingNamespace('com.vendor')).toBeNull();

    // Like io.github.….nativetv: a bundled web app's own appinfo.json files deep inside the app's folder install nothing.
    const tvId = 'io.github.someone.tv';
    const nested = [
      app(tvId),
      { name: `./usr/palm/applications/${tvId}/payload/assets/home-app/appinfo.json`, data: json({ id: 'com.tvweb.home' }) },
      { name: `./usr/palm/applications/${tvId}/payload/assets/splash-app/appinfo.json`, data: json({ id: 'com.tvweb.splash' }) },
    ];
    expect(await checkUntrustedIpk(ipk(tvId, nested), tvId)).toEqual({ problem: null, also: [] });
  });

  it('returns null for anything else', () => {
    expect(readIpkControl(Buffer.from('not an ipk'))).toBeNull();
    expect(readIpkControl(Buffer.from('!<arch>\nbroken'))).toBeNull();
  });

  it('returns at once for a tar entry with a negative, garbage or too-large size (no endless loop)', () => {
    const ipkWithTarSize = (size: string) => {
      const hdr = Buffer.alloc(512);
      hdr.write('./junk', 0);
      hdr.write(`${size}\0`, 124, 'latin1');
      hdr[156] = 0x35; // a directory, so it is skipped rather than matched
      const ctl = gzipSync(Buffer.concat([hdr, Buffer.alloc(1024)]));
      const ar = (name: string, n: number) =>
        Buffer.from(name.padEnd(16) + '0'.padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(n).padEnd(10) + '`\n', 'latin1');
      return Buffer.concat([Buffer.from('!<arch>\n'), ar('control.tar.gz', ctl.length), ctl, ctl.length % 2 ? Buffer.from('\n') : Buffer.alloc(0)]);
    };
    for (const size of ['-1001', 'zz', '77777777777']) expect(readIpkControl(ipkWithTarSize(size))).toBeNull();
  });
});

describe('pool', () => {
  it('limits concurrent channels per connection but finishes every command', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => pool.exec(devmode(streamTv), `echo ${i}`)));
    expect(results.map((r) => r.stdout.trim())).toEqual(Array.from({ length: 20 }, (_, i) => String(i)));
  });

  it('long-running channels never use up the channels other commands need', async () => {
    const p2 = new SshPool();
    const d = devmode(devTv);
    // More followed logs / console commands than one connection has room for.
    const open = await Promise.all(Array.from({ length: 8 }, () => p2.open(d, 'sleep 5')));
    const t0 = Date.now();
    expect((await p2.exec(d, 'echo free', { timeoutMs: 3000 })).stdout.trim()).toBe('free');
    expect(Date.now() - t0).toBeLessThan(2500);
    for (const ch of open) ch.close();
    p2.close();
  });

  it('a graceful close lets running commands finish, then ends the connection', async () => {
    const p2 = new SshPool();
    const d = devmode(devTv);
    const running = p2.exec(d, "luna-send-pub -n 1 luna://com.palm.systemservice/osInfo/query '{}'");
    await new Promise((r) => setTimeout(r, 5)); // connecting / running
    expect(p2.close(d, { graceful: true })).toBe(1);
    expect((await running).stdout).toContain('webos_release'); // not cut off
    expect((await p2.exec(d, 'echo fresh')).stdout.trim()).toBe('fresh'); // a new connection
    p2.close();
  });

  it('a stale idle timer never closes a newer connection', async () => {
    const shortPool = new SshPool(150);
    const d = devmode(devTv);
    await shortPool.exec(d, 'id -u'); // arms the idle timer for connection A
    shortPool.close(d); // A goes away; its timer must not touch B
    const slow = shortPool.exec(d, 'sleep 1', { timeoutMs: 600 }); // B, busy past A's timer
    expect(await code(slow)).toBe('ssh_timeout'); // timed out by us, not cut by A's timer (would be another error)
    expect((await shortPool.exec(d, 'echo still-here')).stdout.trim()).toBe('still-here');
    shortPool.close();
  });
});
