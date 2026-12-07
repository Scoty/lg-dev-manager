import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  APP_ID_HBCHANNEL,
  AppInfo,
  AppsErrorCodes,
  LunaErrorCodes,
  RepoErrorCodes,
  TEMP_IPK_DIR,
  type DeviceTarget,
  type OpProgress,
} from '@lgdm/protocol';
import { RpcError } from '../rpc/errors.js';
import { lunaCall, lunaSubscribe, type SubscriptionStep } from '../ssh/luna.js';
import type { SshRunner } from '../ssh/pool.js';
import { serveToDevice } from '../ssh/serve.js';
import { mkdirp, putFile, readFile, rmFile, sha256sum } from '../ssh/transfer.js';
import { checkUntrustedIpk, readIpkControl } from './ipk.js';
import { turnOnScreen, tvPower } from '../devices/power.js';
import type { RepoClient } from '../repo/repo.js';
import type { HttpTrace } from '../net/fetch.js';

/**
 * App management. Port of AppManagerService (dev-manager-desktop src/app/core/services/app-manager.service.ts)
 * and ares-install (ares-cli-rs ares-install/src/install.rs).
 */

export type Progress = (p: Omit<OpProgress, 'opId'>) => void;

const ICON_MAX_BYTES = 1024 * 1024;
const ICON_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

export async function listApps(pool: SshRunner, device: DeviceTarget): Promise<AppInfo[]> {
  const resp = await lunaCall(pool, device, 'luna://com.webos.applicationManager/dev/listApps').catch((e: RpcError) => {
    if (e.code === LunaErrorCodes.UnknownMethod) {
      return lunaCall(pool, device, 'luna://com.webos.applicationManager/listApps', {}, false);
    }
    throw e;
  });
  const apps = Array.isArray(resp.apps) ? resp.apps : [];
  return apps.flatMap((a) => {
    const r = AppInfo.safeParse(a);
    return r.success ? [r.data] : [];
  });
}

/**
 * Launch an app (DeviceManagerService.launch in the original). Unlike the original it checks the power state first: in
 * standby the TV accepts the launch but has no screen to show it on, so the user would see nothing happen. With the
 * screen merely turned off, the app is launched and the picture turned back on.
 */
export async function launchApp(pool: SshRunner, device: DeviceTarget, id: string, params?: Record<string, unknown>) {
  const power = await tvPower(pool, device);
  if (power.state === 'standby') {
    throw new RpcError(
      AppsErrorCodes.TvOff,
      'The TV is off (in standby). Turn it on with the remote, then launch the app. Installing, updating and removing apps work while it’s off.',
      power.raw ? `getPowerState: ${power.raw}` : undefined,
    );
  }
  await lunaCall(pool, device, 'luna://com.webos.applicationManager/launch', { id, subscribe: false, params }, true);
  if (power.state === 'screenOff') await turnOnScreen(pool, device);
}

export async function appIcon(pool: SshRunner, device: DeviceTarget, path: string) {
  const mime = ICON_TYPES[posix.extname(path).toLowerCase()];
  if (!mime) throw new RpcError('bad_request', 'Only image files can be read as app icons.');
  const data = await readFile(pool, device, path, ICON_MAX_BYTES);
  return { mime, base64: data.toString('base64') };
}

/**
 * appinstalld subscription messages → done / keep going / error (mapAppinstalldResponse in app-manager.service.ts,
 * map_installer_message in ares-install).
 */
function appinstalldStep(
  msg: Record<string, unknown>,
  expect: RegExp,
  failCode: string,
  onState?: (state: string) => void,
): SubscriptionStep<string | undefined> {
  const details = (msg.details ?? {}) as Record<string, unknown>;
  const state = typeof details.state === 'string' ? details.state : '';
  if (/FAILED/i.test(state)) {
    const reason = typeof details.reason === 'string' ? details.reason : state;
    const errorCode = typeof details.errorCode === 'number' ? details.errorCode : undefined;
    if (reason === 'FAILED_IPKG_INSTALL' && errorCode === -5) {
      throw new RpcError(AppsErrorCodes.InsufficientSpace, "Can't install because there isn't enough free space on the TV.", JSON.stringify(details));
    }
    throw new RpcError(failCode, errorCode !== undefined ? `${errorCode}: ${reason}` : reason, JSON.stringify(details));
  }
  if (/^SUCCESS/i.test(state) || expect.test(state)) {
    return { done: typeof details.packageId === 'string' ? details.packageId : undefined };
  }
  if (state) onState?.(state);
  return undefined;
}

/** Percent from appinstalld states like "installing : 40%" or a numeric `progress`. */
function percentOf(msg: Record<string, unknown>, state: string): number | undefined {
  const details = (msg.details ?? {}) as Record<string, unknown>;
  if (typeof details.progress === 'number') return Math.max(0, Math.min(100, details.progress));
  const m = /(\d{1,3})\s*%/.exec(state);
  return m ? Math.min(100, Number(m[1])) : undefined;
}

export async function removeApp(pool: SshRunner, device: DeviceTarget, id: string, progress?: Progress) {
  progress?.({ stage: 'remove', text: 'Removing…' });
  await lunaSubscribe(pool, device, 'luna://com.webos.appInstallService/dev/remove', { id, subscribe: true }, (msg) =>
    appinstalldStep(msg, /removed/i, AppsErrorCodes.RemoveFailed, (state) => progress?.({ stage: 'remove', text: state })),
  ).catch((e: RpcError) => {
    if (e.code === LunaErrorCodes.Response) throw new RpcError(AppsErrorCodes.RemoveFailed, e.message, e.detail);
    throw e;
  });
}

/** Homebrew Channel's configuration (getHbChannelConfig in device-manager.service.ts); `installed: false` without it. */
export async function hbChannelConfig(pool: SshRunner, device: DeviceTarget): Promise<{ installed: boolean; root?: boolean }> {
  try {
    const conf = await lunaCall(pool, device, 'luna://org.webosbrew.hbchannel.service/getConfiguration', {});
    return { installed: true, ...(typeof conf.root === 'boolean' ? { root: conf.root } : {}) };
  } catch (e) {
    if (e instanceof RpcError && e.code === LunaErrorCodes.ServiceNotFound) return { installed: false, root: false };
    return { installed: false };
  }
}

async function hasHbChannel(pool: SshRunner, device: DeviceTarget): Promise<boolean> {
  return (await hbChannelConfig(pool, device)).installed;
}

/**
 * A failure Homebrew Channel reported. `installer` marks the one the original treats as final (InstallError in
 * app-manager.service.ts: "-5: FAILED_IPKG_INSTALL", out of space); any other failure may be retried with the
 * dev install.
 */
class HbInstallError extends RpcError {
  constructor(code: string, message: string, detail: string, readonly installer: boolean) {
    super(code, message, detail);
  }
}

/** Copy the IPK to the developer partition and run appinstalld's dev install (tempDownloadIpk + devInstall). */
async function devInstall(pool: SshRunner, device: DeviceTarget, data: Buffer, sha256: string, progress?: Progress) {
  await mkdirp(pool, device, TEMP_IPK_DIR, 0o777);
  const path = `${TEMP_IPK_DIR}/devman_dl_${Date.now()}_${sha256.slice(0, 8)}.ipk`;
  try {
    progress?.({ stage: 'upload', percent: 0, text: 'Sending IPK to the TV…' });
    let last = -1;
    await putFile(pool, device, path, data, (sent) => {
      const pct = Math.floor((sent / data.length) * 100);
      if (pct !== last) {
        last = pct;
        progress?.({ stage: 'upload', percent: pct, text: 'Sending IPK to the TV…' });
      }
    });
    progress?.({ stage: 'verify', text: 'Checking the upload…' });
    const remoteSum = await sha256sum(pool, device, path);
    if (remoteSum !== null && remoteSum !== sha256) {
      throw new RpcError(AppsErrorCodes.ChecksumMismatch, 'The IPK was damaged while copying it to the TV. Try again.', `expected ${sha256}, got ${remoteSum}`);
    }
    progress?.({ stage: 'install', text: 'Installing…' });
    return await lunaSubscribe(
      pool,
      device,
      'luna://com.webos.appInstallService/dev/install',
      { id: 'com.ares.defaultName', ipkUrl: path, subscribe: true },
      (msg) =>
        appinstalldStep(msg, /installed/i, AppsErrorCodes.InstallFailed, (state) =>
          progress?.({ stage: 'install', percent: percentOf(msg, state), text: state.replace(/^installing\s*:\s*/i, 'Installing ') }),
        ),
    ).catch((e: RpcError) => {
      if (e.code === LunaErrorCodes.Response) throw new RpcError(AppsErrorCodes.InstallFailed, e.message, e.detail);
      throw e;
    });
  } finally {
    progress?.({ stage: 'cleanup', text: 'Cleaning up…' });
    await rmFile(pool, device, path).catch(() => {});
  }
}

/** Homebrew Channel install from a URL served over a reverse tunnel (hbChannelInstall + serveLocal). */
async function hbInstall(pool: SshRunner, device: DeviceTarget, name: string, data: Buffer, sha256: string, progress?: Progress) {
  const served = await serveToDevice(pool, device, name, data);
  return pool.traceOp(device, 'tunnel', `serve ${name} to the TV at ${served.url} (SSH reverse tunnel)`, () =>
    hbInstallVia(pool, device, served, sha256, progress),
  );
}

async function hbInstallVia(
  pool: SshRunner,
  device: DeviceTarget,
  served: Awaited<ReturnType<typeof serveToDevice>>,
  sha256: string,
  progress?: Progress,
) {
  try {
    await hbInstallUrl(pool, device, served.url, sha256, 'Sending IPK to the TV…', progress);
  } finally {
    await served.close().catch(() => {});
  }
}

/**
 * Homebrew Channel downloads every IPK to `/tmp/.hbchannel-incoming-<ms>.ipk` and never deletes it, whether the
 * install worked or not (webos-homebrew-channel services/service.ts 'install'). /tmp is in RAM, so each install
 * kept the package's size of the TV's memory until it restarted. The bridge removes them.
 */
const HB_INCOMING = /^\.hbchannel-incoming-(\d+)\.ipk$/;
/** Leftovers this old are removed before an install too (from the Homebrew Channel app, or an earlier bridge). */
export const HB_INCOMING_SWEEP_AGE_MS = 60 * 60_000;
/**
 * One Homebrew Channel install at a time per TV address, so a bridge's own installs never race each other. Other
 * installers can't be serialised (the same TV saved under a second address, another bridge, the Homebrew Channel app),
 * so the cleanup after an install removes a new download only when it is the one new file with the package's sha256:
 * with two, another installer is fetching the same package and either could be its.
 */
const hbInstalls = new Map<string, Promise<unknown>>();
/** At most this many new downloads are checksummed after an install (each one is a sha256sum of an IPK on the TV). */
const HB_INCOMING_CHECKS = 8;

function oneAtATime<T>(device: DeviceTarget, waiting: () => void, fn: () => Promise<T>): Promise<T> {
  const key = `${device.host}:${device.port}`;
  const before = hbInstalls.get(key);
  if (before) waiting();
  const run = (before ?? Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => {});
  hbInstalls.set(key, settled);
  void settled.then(() => {
    if (hbInstalls.get(key) === settled) hbInstalls.delete(key);
  });
  return run;
}

/**
 * Names of Homebrew Channel's downloads in /tmp (dot files: `ls -A`) with when each was started, in TV time; null if
 * /tmp could not be listed.
 */
async function hbIncoming(pool: SshRunner, device: DeviceTarget): Promise<{ name: string; ms: number }[] | null> {
  const res = await pool.exec(device, 'ls -A /tmp', { timeoutMs: 20_000, maxOutput: 1024 * 1024 }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout
    .split('\n')
    .map((line) => HB_INCOMING.exec(line.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ name: m[0], ms: Number(m[1]) }));
}

async function removeIncoming(pool: SshRunner, device: DeviceTarget, names: string[]) {
  for (const name of names.slice(0, 200)) await rmFile(pool, device, `/tmp/${name}`).catch(() => {});
}

/** Pauses between the tries of a step of the cleanup after an install. */
export const CLEANUP_RETRY_MS = [1_000, 3_000];

/**
 * Runs a step of the cleanup after an install again while it gives null (the TV turned the command away, or the
 * connection dropped): a skipped cleanup leaves the package's size of the TV's RAM taken until the hourly sweep.
 */
async function retried<T>(step: () => Promise<T | null>): Promise<T | null> {
  for (const wait of [...CLEANUP_RETRY_MS, undefined]) {
    const result = await step();
    if (result !== null || wait === undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return null;
}

/**
 * Removes the download this install left: the one name that was not in /tmp before it started and whose sha256 is the
 * package's. Anything else, or two such files (another installer fetched the same package meanwhile, and which is
 * whose can't be told), may be another installer's download in progress: it is swept once it is an hour old.
 */
async function removeOwnIncoming(
  pool: SshRunner,
  device: DeviceTarget,
  before: Set<string>,
  sha256: string | undefined,
  progress?: Progress,
) {
  if (!sha256) return;
  const left = ((await retried(() => hbIncoming(pool, device))) ?? []).filter((f) => !before.has(f.name));
  if (!left.length) return;
  progress?.({ stage: 'cleanup', text: 'Cleaning up…' });
  const ours: string[] = [];
  for (const f of left.slice(0, HB_INCOMING_CHECKS)) {
    // '' when the TV has no sha256sum (nothing to retry); null when the command failed.
    const sum = await retried(() =>
      sha256sum(pool, device, `/tmp/${f.name}`)
        .then((s) => s ?? '')
        .catch(() => null),
    );
    if (sum === sha256.toLowerCase()) ours.push(f.name);
  }
  if (ours.length !== 1) return;
  for (const name of ours) {
    await retried(() =>
      rmFile(pool, device, `/tmp/${name}`)
        .then(() => true)
        .catch(() => null),
    );
  }
}

/** `hbchannel.service/install` from a URL the TV downloads itself (hbChannelInstall in app-manager.service.ts). */
function hbInstallUrl(
  pool: SshRunner,
  device: DeviceTarget,
  ipkUrl: string,
  sha256: string | undefined,
  downloadText: string,
  progress?: Progress,
) {
  return oneAtATime(
    device,
    () => progress?.({ stage: 'install', text: 'Waiting for the other install on this TV to finish…' }),
    async () => {
      // Downloads older than an hour are leftovers; newer ones may still be in use by another installer.
      const found = await hbIncoming(pool, device);
      if (found) {
        const now = await tvNowMs(pool, device);
        const stale = now === null ? [] : found.filter((f) => f.ms < now - HB_INCOMING_SWEEP_AGE_MS).map((f) => f.name);
        await removeIncoming(pool, device, stale);
      }
      let selfUpdate = false;
      try {
        await hbInstallUrlOnce(pool, device, ipkUrl, sha256, downloadText, progress, () => {
          selfUpdate = true;
        });
      } finally {
        // Homebrew Channel updating itself installs from its download after this returns: leave it for later. Without
        // the list from before the install, nothing tells this install's download from another's: leave them too.
        if (!selfUpdate && found) {
          await removeOwnIncoming(pool, device, new Set(found.map((f) => f.name)), sha256, progress).catch(() => {});
        }
      }
    },
  );
}

/** The TV's clock in ms (Homebrew Channel names its downloads by it), or null if it can't be read. */
async function tvNowMs(pool: SshRunner, device: DeviceTarget): Promise<number | null> {
  const res = await pool.exec(device, 'date +%s', { timeoutMs: 20_000 }).catch(() => null);
  const seconds = Number(res?.stdout.trim());
  return res?.exitCode === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

async function hbInstallUrlOnce(
  pool: SshRunner,
  device: DeviceTarget,
  ipkUrl: string,
  sha256: string | undefined,
  downloadText: string,
  progress: Progress | undefined,
  selfUpdating: () => void,
) {
  progress?.({ stage: 'install', text: 'Homebrew Channel is installing…' });
  await lunaSubscribe(
    pool,
    device,
    'luna://org.webosbrew.hbchannel.service/install',
    { ipkUrl, ...(sha256 ? { ipkHash: sha256 } : {}), subscribe: true },
    (msg): SubscriptionStep<true> => {
      if (msg.returnValue === false) {
        const text = typeof msg.errorText === 'string' ? msg.errorText : 'Homebrew Channel could not install the app.';
        const m = /(-?\d+): +(\w+)/.exec(text);
        if (m?.[2] === 'FAILED_IPKG_INSTALL' && m[1] === '-5') {
          throw new HbInstallError(AppsErrorCodes.InsufficientSpace, "Can't install because there isn't enough free space on the TV.", text, true);
        }
        throw new HbInstallError(AppsErrorCodes.InstallFailed, text, JSON.stringify(msg), false);
      }
      if (msg.finished) return { done: true };
      // Updating Homebrew Channel itself: the service forks the update and exits without `finished`.
      if (msg.statusText === 'Self-update' || msg.statusText === 'Self-update…') selfUpdating();
      if (msg.statusText === 'Self-update') return { done: true };
      if (msg.subscribed === false && msg.returnValue) return { done: true };
      const status = typeof msg.statusText === 'string' ? msg.statusText : undefined;
      const stage = status && /download/i.test(status) ? 'upload' : status && /verif/i.test(status) ? 'verify' : 'install';
      progress?.({
        stage,
        percent: typeof msg.progress === 'number' ? Math.max(0, Math.min(100, msg.progress)) : undefined,
        text: status === 'Downloading…' ? downloadText : status,
      });
      return undefined;
    },
  );
}

/**
 * Install an IPK held in memory. Like installByPath in app-manager.service.ts: Homebrew Channel's installer
 * when present (keeps root on rooted TVs), else appinstalld's dev install. If the TV refuses the tunnel the
 * Homebrew Channel path needs, falls back to the dev install.
 */
export async function installIpk(
  pool: SshRunner,
  device: DeviceTarget,
  name: string,
  data: Buffer,
  progress?: Progress,
): Promise<{ appId?: string; via: 'devmode' | 'hbchannel' }> {
  const sha256 = createHash('sha256').update(data).digest('hex');
  // Homebrew Channel doesn't say what it installed, so read the id from the package itself.
  const packageId = readIpkControl(data)?.Package;
  if (await hasHbChannel(pool, device)) {
    try {
      await hbInstall(pool, device, name, data, sha256, progress);
      return { appId: packageId, via: 'hbchannel' };
    } catch (e) {
      const tunnelRefused = e instanceof RpcError && e.code === AppsErrorCodes.TransferFailed && /tunnel/.test(e.message);
      if (!tunnelRefused) throw e;
    }
  }
  const appId = await devInstall(pool, device, data, sha256, progress);
  return { appId: appId || packageId, via: 'devmode' };
}

/**
 * Where an app with this id is installed, if anywhere (findInstallLocation in app-manager.service.ts):
 * the developer partition, cryptofs (LG Content Store) or the system image.
 */
export async function findInstallLocation(pool: SshRunner, device: DeviceTarget, id: string): Promise<'developer' | 'cryptofs' | 'system' | null> {
  if (device.username === 'root') {
    return lunaCall(pool, device, 'luna://com.webos.service.applicationManager/getAppInfo', { id }, false, true)
      .then((r) => {
        const info = (r.appInfo ?? {}) as { folderPath?: unknown; systemApp?: unknown };
        if (info.systemApp === true) return 'system' as const;
        // No folder path: unknown (the original fails here and treats it as not installed).
        if (typeof info.folderPath !== 'string') return null;
        return info.folderPath.startsWith('/media/developer/') ? ('developer' as const) : ('cryptofs' as const);
      })
      .catch(() => null);
  }
  const apps = await listApps(pool, device);
  if (apps.some((a) => a.id === id)) return 'developer';
  // The original launches the app when getAppLoadStatus is missing (old webOS); we don't start apps as a probe.
  const status = await lunaCall(pool, device, 'luna://com.webos.service.applicationManager/getAppLoadStatus', { appId: id }, true, true).catch(
    () => ({ exist: false }) as Record<string, unknown>,
  );
  return status.exist === true ? 'cryptofs' : null;
}

/**
 * Install or update an app from the Homebrew repository (installPackage in apps.component.ts +
 * installByManifest in app-manager.service.ts): refuse if the id belongs to a store/system app; with Homebrew
 * Channel let the TV download the IPK (falling back to the dev install unless the installer itself failed, or the
 * app is Homebrew Channel); otherwise download it here, check the sha256 and dev install.
 */
export async function installFromRepo(
  pool: SshRunner,
  repo: RepoClient,
  device: DeviceTarget,
  id: string,
  channel: 'stable' | 'beta',
  progress?: Progress,
  trace?: HttpTrace,
  alsoInstall: string[] = [],
): Promise<{ appId: string; version: string; via: 'devmode' | 'hbchannel'; also?: string[] }> {
  const pkg = await repo.get(id, trace);
  const manifest = channel === 'beta' ? pkg.manifestBeta : pkg.manifest;
  if (!manifest) {
    throw new RpcError(RepoErrorCodes.NoManifest, `${pkg.title} has no ${channel === 'beta' ? 'beta' : 'release'} to install.`);
  }
  // Also an id that Homebrew Channel's ids start with: its services (org.webosbrew.hbchannel.service) could ride along.
  if (repo.custom && [...HOMEBREW_CHANNEL_IDS].some((hb) => hb === pkg.id || hb.startsWith(`${pkg.id}.`))) {
    throw new RpcError(
      RepoErrorCodes.Refused,
      `${pkg.title} is Homebrew Channel itself — install or update it only from the official Homebrew repository, not from ${repo.name}.`,
    );
  }
  return installDownloadable(
    pool,
    device,
    { id: pkg.id, title: pkg.title, version: manifest.version, ipkUrl: manifest.ipkUrl, sha256: manifest.ipkHash?.sha256 },
    () => repo.download(manifest, progress, trace),
    progress,
    // A custom repository isn't trusted: the bridge downloads the IPK itself (https, public addresses only, checksum
    // checked) instead of handing the address to the TV, and it must hold the app the entry names (and other apps of
    // the same publisher only as the user agreed).
    repo.custom ? { untrustedFrom: repo.name, alsoInstall } : {},
  );
}

/** Homebrew Channel and its updater: a custom repository can't replace the app that keeps the TV rooted. */
const HOMEBREW_CHANNEL_IDS = new Set([APP_ID_HBCHANNEL, 'org.webosbrew.safeupdate']);

/**
 * The IPK must install the app the repository listed — not Homebrew Channel or another app under a friendly name. Other
 * apps of the same publisher (checkUntrustedIpk `also`) only when the user agreed to exactly those, and never over a
 * built-in or store app. Returns the other apps it installs.
 */
async function assertInstallsOnly(pool: SshRunner, device: DeviceTarget, data: Buffer, id: string, from: string, alsoInstall: string[]): Promise<string[]> {
  const { problem, also } = await checkUntrustedIpk(data, id);
  if (problem) throw new RpcError(RepoErrorCodes.Refused, `Not installed: the IPK from ${from} should install only ${id}, but ${problem}.`);
  for (const other of also) {
    if (HOMEBREW_CHANNEL_IDS.has(other)) throw new RpcError(RepoErrorCodes.Refused, `Not installed: the IPK from ${from} also installs ${other}.`);
    const location = await findInstallLocation(pool, device, other).catch(() => null);
    if (location && location !== 'developer') {
      throw new RpcError(
        AppsErrorCodes.Conflict,
        `Not installed: the IPK from ${from} also installs ${other}, and a ${location === 'system' ? 'built-in' : 'store'} app with that id is on the TV.`,
      );
    }
  }
  const agreed = new Set(alsoInstall);
  if (also.some((a) => !agreed.has(a))) {
    throw new RpcError(RepoErrorCodes.AlsoInstalls, `Besides ${id}, the IPK from ${from} installs ${also.join(', ')}.`, also.join(','));
  }
  return also;
}

/**
 * Install an IPK that lives on the web (installPackage in apps.component.ts): refuse when a store or system app has the
 * id; on a TV with Homebrew Channel let it download and install the URL itself; otherwise (or if that fails for a
 * reason other than the installer) download it here and use the Dev Mode installer.
 */
export async function installDownloadable(
  pool: SshRunner,
  device: DeviceTarget,
  pkg: { id: string; title: string; version: string; ipkUrl: string; sha256?: string },
  download: () => Promise<{ data: Buffer; sha256: string; done: () => void }>,
  progress?: Progress,
  opts: { untrustedFrom?: string; alsoInstall?: string[] } = {},
): Promise<{ appId: string; version: string; via: 'devmode' | 'hbchannel'; also?: string[] }> {
  const location = await findInstallLocation(pool, device, pkg.id).catch(() => null);
  if (location && location !== 'developer') {
    throw new RpcError(
      AppsErrorCodes.Conflict,
      location === 'system'
        ? `${pkg.title} can't be installed: a built-in app with the same id (${pkg.id}) is on the TV.`
        : `Another app with the same id (${pkg.id}) is already installed. If it came from the LG Content Store, uninstall it first.`,
    );
  }
  // Homebrew Channel's installer insists on a checksum: without one, download here and install from a local copy
  // (installIpk still uses Homebrew Channel when present, so root is kept).
  if (!pkg.sha256 || opts.untrustedFrom) {
    progress?.({ stage: 'upload', text: 'Downloading the IPK…' });
    const { data, done } = await download();
    try {
      const also = opts.untrustedFrom ? await assertInstallsOnly(pool, device, data, pkg.id, opts.untrustedFrom, opts.alsoInstall ?? []) : [];
      const res = await installIpk(pool, device, `${pkg.id}.ipk`, data, progress);
      return { appId: res.appId || pkg.id, version: pkg.version, via: res.via, ...(also.length ? { also } : {}) };
    } finally {
      done();
    }
  }
  if (await hasHbChannel(pool, device)) {
    try {
      await hbInstallUrl(pool, device, pkg.ipkUrl, pkg.sha256, 'The TV is downloading the IPK…', progress);
      return { appId: pkg.id, version: pkg.version, via: 'hbchannel' };
    } catch (e) {
      // Like installByManifest: retry with the dev install unless the installer ran out of space, and never for
      // Homebrew Channel itself.
      if ((e instanceof HbInstallError && e.installer) || pkg.id === APP_ID_HBCHANNEL) throw e;
    }
  }
  progress?.({ stage: 'upload', text: 'Downloading the IPK…' });
  const { data, sha256, done } = await download();
  try {
    const appId = await devInstall(pool, device, data, sha256, progress);
    return { appId: appId || pkg.id, version: pkg.version, via: 'devmode' };
  } finally {
    done();
  }
}
