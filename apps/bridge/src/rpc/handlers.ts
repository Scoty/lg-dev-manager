import { StringDecoder } from 'node:string_decoder';
import { timingSafeEqual } from 'node:crypto';
import { platform } from 'node:os';
import { distribution } from '../standalone.js';
import { randomUUID } from 'node:crypto';
import {
  CMD_LOG_EVENT,
  CMD_OUTPUT_EVENT,
  DeviceErrorCodes,
  ErrorCodes,
  LITEFIN_APP_ID,
  SPLENDID_APP_ID,
  LOG_LINES_EVENT,
  type LogLines,
  KEY_SERVER_PORT,
  OP_PROGRESS_EVENT,
  type CmdLog,
  type CmdOutput,
  PROTOCOL_VERSION,
  type MethodName,
  type OpProgress,
  type ParamsOf,
  type ResultOf,
  BridgeFeatures,
  StoreErrorCodes,
  type LitefinChannel,
} from '@lgdm/protocol';
import { RpcError } from './errors.js';
import { BRIDGE_VERSION } from '../version.js';
import type { Channel, SshPool } from '../ssh/pool.js';
import { LoggedSsh } from '../ssh/logged.js';
import { scanNetwork } from '../devices/scan.js';
import { lunaCall } from '../ssh/luna.js';
import { verifyKey } from '../devices/keys.js';
import { fetchKey } from '../devices/keyserver.js';
import { checkConnection } from '../devices/ports.js';
import { deviceInfo, generateKey, storageInfo, takeScreenshot } from '../devices/info.js';
import { DEFAULT_LGE_URL, devModeStatus, renewDevMode } from '../devices/devmode.js';
import { tvPower } from '../devices/power.js';
import { appIcon, hbChannelConfig, installDownloadable, installFromRepo, installIpk, launchApp, listApps, removeApp } from '../apps/apps.js';
import type { HttpTrace } from '../net/fetch.js';
import type { RepoRegistry } from '../repo/registry.js';
import { installedLitefinTime, type LitefinClient } from '../litefin/litefin.js';
import { installedSplendid, type SplendidClient } from '../splendid/splendid.js';
import type { ShellSessions } from '../shell/shells.js';
import { homeDir, listDir, makeDir, readChunk, removePath, renameFile, statFile, writeFile } from '../files/files.js';
import type { UploadStore } from './uploads.js';
import type { BridgeStore } from '../store/store.js';
import { LineBatcher, clearLog, deleteCrashReport, enableDevLogs, listCrashReports, logCommand, pmLogSet, pmLogShow, readCrashReport, requireRoot } from '../debug/debug.js';

export interface Session {
  authed: boolean;
  /** Push an unsolicited event to this client. */
  emit(event: string, data?: unknown): void;
  /** Null while the client keeps up; otherwise resolves once it has caught up (a chatty command waits, not piles up). */
  waitForRoom(): Promise<void> | null;
  /** Files this client has sent, held in memory until used or the connection closes. */
  uploads: UploadStore;
  /** Console commands this client is running (cmd.stream), by opId. Closed when the connection closes. */
  streams: Map<string, RunningCommand>;
  /** Interactive terminals (shell.*). Closed when the connection closes. */
  shells: ShellSessions;
}

/** A console command; `cancel` may arrive before its channel has finished opening. */
export interface RunningCommand {
  ch?: Channel;
  cancelled: boolean;
  cancel(): void;
}

/**
 * A running command that can be stopped, and a promise that settles (null) as soon as it is — the call then answers at
 * once, even if the TV is slow to confirm the channel closed (or has gone offline).
 */
function stoppable(): { run: RunningCommand; stopped: Promise<null> } {
  let onStop: () => void = () => {};
  const stopped = new Promise<null>((resolve) => (onStop = () => resolve(null)));
  const run: RunningCommand = {
    cancelled: false,
    cancel() {
      this.cancelled = true;
      this.ch?.close();
      onStop();
    },
  };
  return { run, stopped };
}

/**
 * A channel being opened, unless Stop comes first (the TV slow to connect, or every channel busy): then null at once,
 * and a channel that arrives later is closed straight away.
 */
async function openUnlessStopped(opening: Promise<Channel>, stopped: Promise<null>): Promise<Channel | null> {
  const ch = await Promise.race([opening, stopped]);
  if (!ch) opening.then((late) => late.close(), () => {});
  return ch;
}

/** The SSH pool as this client sees it: everything it runs shows up in its console (`cmd.log`). */
const sshFor = (session: Session, ctx: Context, quiet = false) =>
  new LoggedSsh(ctx.pool, (e: CmdLog) => session.emit(CMD_LOG_EVENT, e), quiet);

/** Log a non-SSH step (the key server fetch) in the console. Output is never included. */
async function traceHttp<T>(session: Session, target: string, command: string, fn: () => Promise<T>, quiet = false): Promise<T> {
  const id = randomUUID();
  const at = Date.now();
  const q = quiet ? { quiet: true } : {};
  session.emit(CMD_LOG_EVENT, { id, phase: 'start', target, command, kind: 'http', at, ...q } satisfies CmdLog);
  try {
    const r = await fn();
    session.emit(CMD_LOG_EVENT, { id, phase: 'end', target, command, kind: 'http', at: Date.now(), durationMs: Date.now() - at, exitCode: 0, ...q } satisfies CmdLog);
    return r;
  } catch (e) {
    session.emit(CMD_LOG_EVENT, { id, phase: 'end', target, command, kind: 'http', at: Date.now(), durationMs: Date.now() - at, error: (e as Error).message, ...q } satisfies CmdLog);
    throw e;
  }
}

/** Console tracing for the Homebrew repository's HTTP requests. */
const httpTraceFor = (session: Session, quiet = false): HttpTrace => (target, command, fn) => traceHttp(session, target, command, fn, quiet);

/** Progress reporter for one operation, sent as `op.progress` events. */
const progressFor = (session: Session, opId: string) => (p: Omit<OpProgress, 'opId'>) =>
  session.emit(OP_PROGRESS_EVENT, { opId, ...p } satisfies OpProgress);

/** The Litefin list a call is about: releases, or dev builds. */
function litefinFor(ctx: Context, channel: LitefinChannel | undefined): LitefinClient {
  if (channel !== 'dev') return ctx.litefin;
  if (!ctx.litefinDev) throw new RpcError(ErrorCodes.Internal, 'Litefin dev builds aren’t available on this bridge.');
  return ctx.litefinDev;
}

export interface Context {
  token: string;
  pool: SshPool;
  /** The official Homebrew repository and the custom ones the browser names (`repo` params). */
  repos: RepoRegistry;
  /** Litefin's GitHub releases (LGDM_LITEFIN_URL overrides, for tests). */
  litefin: LitefinClient;
  /** Litefin's dev builds (LGDM_LITEFIN_DEV_URL overrides, for tests); absent in tests that don't need them. */
  litefinDev?: LitefinClient;
  /** Splendid's releases and dev builds (LGDM_SPLENDID_URL overrides, for tests); absent in tests that don't need them. */
  splendid?: SplendidClient;
  /** LG's Developer Mode session service (LGDM_LGE_URL overrides, for tests). */
  lgeUrl?: string;
  /** Started with --dev: unexpected errors include their stack trace. */
  dev?: boolean;
  /** LAN mode: shared on the local network (reported in system.hello). */
  lan?: boolean;
  /** Bridge-side storage (--store): the TVs, custom repositories and screenshots. */
  store?: BridgeStore;
}

/** Splendid's releases, or a clear error on a bridge set up without them (tests). */
const splendidOf = (ctx: Context): SplendidClient => {
  if (!ctx.splendid) throw new RpcError(ErrorCodes.Internal, 'Splendid’s releases aren’t available on this bridge.');
  return ctx.splendid;
};

/** The bridge's storage, or a clear error when it was started without --store. */
const storeOf = (ctx: Context): BridgeStore => {
  if (!ctx.store) throw new RpcError(StoreErrorCodes.Off, 'This bridge doesn’t store TVs (start it with --store).');
  return ctx.store;
};

/** Console commands and followed logs one tab may run at once. */
const MAX_STREAMS = 16;
const startStream = (session: Session, opId: string) => {
  if (session.streams.has(opId)) throw new RpcError(ErrorCodes.BadRequest, 'That operation id is already running.');
  if (session.streams.size >= MAX_STREAMS) throw new RpcError(ErrorCodes.BadRequest, `At most ${MAX_STREAMS} commands and logs can run at once. Stop one first.`);
};

type Handler<M extends MethodName> = (
  params: ParamsOf<M>,
  session: Session,
  ctx: Context,
) => Promise<ResultOf<M>> | ResultOf<M>;

type HandlerMap = { [M in MethodName]: Handler<M> };

function tokensMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export const handlers: HandlerMap = {
  'system.hello': (params, session, ctx) => {
    if (!tokensMatch(params.token, ctx.token)) {
      throw new RpcError(ErrorCodes.Unauthorized, 'Pairing token is not valid for this bridge.');
    }
    if (params.protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        'protocol_mismatch',
        `This bridge speaks protocol v${PROTOCOL_VERSION}, the web app speaks v${params.protocolVersion}. Update whichever is older.`,
      );
    }
    session.authed = true;
    return {
      protocolVersion: PROTOCOL_VERSION,
      bridgeVersion: BRIDGE_VERSION,
      platform: platform(),
      distribution: distribution(),
      features: [
        BridgeFeatures.CustomRepos,
        BridgeFeatures.LitefinDev,
        ...(ctx.splendid ? [BridgeFeatures.Splendid] : []),
        ...(ctx.store ? [BridgeFeatures.ServerStore] : []),
      ],
      ...(ctx.lan ? { lan: true } : {}),
    };
  },
  'system.ping': () => ({ now: Date.now() }),

  'device.checkConnection': ({ host }) => checkConnection(host),

  'device.scan': async (params) => ({ tvs: await scanNetwork({ timeoutMs: params?.timeoutMs }) }),

  'device.fetchKey': async ({ host, passphrase }, session) => {
    const privateKey = await traceHttp(session, `${host}:${KEY_SERVER_PORT}`, `GET http://${host}:${KEY_SERVER_PORT}/webos_rsa (Dev Mode key server)`, () =>
      fetchKey(host),
    );
    const { fingerprint } = verifyKey(privateKey, passphrase);
    return { privateKey, fingerprint };
  },

  'device.verifyKey': ({ privateKey, passphrase }) => verifyKey(privateKey, passphrase),

  'device.test': async ({ device }, session, ctx) => {
    const started = Date.now();
    const res = await sshFor(session, ctx).exec(device, 'id -u', { timeoutMs: 20_000 });
    return { latencyMs: Date.now() - started, root: res.stdout.trim() === '0' };
  },

  'device.info': ({ device, quiet }, session, ctx) => deviceInfo(sshFor(session, ctx, quiet), device),
  'device.storage': ({ device, path }, session, ctx) => storageInfo(sshFor(session, ctx), device, path),
  // Polled by the apps pages: a background read in the console.
  'device.power': ({ device }, session, ctx) => tvPower(sshFor(session, ctx, true), device),
  'device.generateKey': ({ comment }) => generateKey(comment),
  // The token is read through the plain pool so it never appears in the console; the LG request is traced
  // with the token blanked out.
  'devmode.status': ({ device }, session, ctx) => devModeStatus(ctx.pool, device, ctx.lgeUrl ?? DEFAULT_LGE_URL, httpTraceFor(session)),
  'devmode.renew': async ({ device }, session, ctx) => {
    await renewDevMode(sshFor(session, ctx), device);
    return {};
  },
  'device.screenshot': ({ device, method }, session, ctx) => takeScreenshot(sshFor(session, ctx), device, method ?? 'DISPLAY'),
  'device.hbchannel': ({ device, quiet }, session, ctx) => hbChannelConfig(sshFor(session, ctx, quiet), device),

  // Graceful: the same TV may be busy for another page or tab of this browser.
  'device.disconnect': ({ device }, _s, { pool }) => ({ closed: pool.close(device, { graceful: true }) }),

  'cmd.exec': ({ device, command, stdin, timeoutMs }, session, ctx) => sshFor(session, ctx).exec(device, command, { stdin, timeoutMs }),

  'luna.call': ({ device, uri, params, public: pub, falseAsError }, session, ctx) =>
    lunaCall(sshFor(session, ctx), device, uri, params ?? {}, pub ?? true, falseAsError ?? true),

  'cmd.stream': async ({ device, command, opId }, session, { pool }) => {
    startStream(session, opId);
    const { run, stopped } = stoppable();
    // Registered before the channel opens, so a quick Stop isn't lost.
    session.streams.set(opId, run);
    try {
      // Not logged as cmd.log: the console already shows the commands the user types, with live output.
      const ch = await openUnlessStopped(pool.open(device, command), stopped);
      if (!ch) return { exitCode: null, cancelled: true };
      run.ch = ch;
      // One decoder per stream: a character split across two chunks stays whole.
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      let waiting = false;
      const send = (stream: CmdOutput['stream']) => (c: Buffer) => {
        const data = decoders[stream].write(c);
        if (data) session.emit(CMD_OUTPUT_EVENT, { opId, stream, data } satisfies CmdOutput);
        // `yes` or `cat /dev/urandom` outpaces a browser tab: pause the TV's output until the tab catches up.
        if (waiting) return;
        const room = session.waitForRoom();
        if (!room) return;
        waiting = true;
        ch.stream.pause();
        ch.stream.stderr.pause();
        void room.then(() => {
          waiting = false;
          ch.stream.resume();
          ch.stream.stderr.resume();
        });
      };
      ch.stream.on('data', send('stdout'));
      ch.stream.stderr.on('data', send('stderr'));
      const exit = new Promise<number | null>((resolve) => ch.stream.on('close', (code: number | null) => resolve(typeof code === 'number' ? code : null)));
      // stdin stays open (luna-send quits on EOF); a command that waits for input runs until Stop.
      if (run.cancelled) ch.close();
      const exitCode = await Promise.race([exit, stopped]);
      return { exitCode: run.cancelled ? null : exitCode, cancelled: run.cancelled };
    } finally {
      session.streams.delete(opId);
      run.ch?.close();
    }
  },
  'logs.stream': async ({ device, source, opId, lines }, session, ctx) => {
    requireRoot(device, source === 'lsmonitor' ? 'The luna monitor' : source === 'dmesg' ? 'dmesg' : 'The system log');
    startStream(session, opId);
    const { run, stopped } = stoppable();
    session.streams.set(opId, run);
    const batch = new LineBatcher(
      (l, dropped) => session.emit(LOG_LINES_EVENT, { opId, lines: l, ...(dropped ? { dropped } : {}) } satisfies LogLines),
      // ls-monitor prints one JSON message per line, some of them large; cut lines would be unreadable.
      source === 'lsmonitor' ? 1024 * 1024 : undefined,
    );
    try {
      const ssh = sshFor(session, ctx);
      if (source === 'syslog') await enableDevLogs(ssh, device);
      if (run.cancelled) return { exitCode: null, stopped: true };
      const ch = await openUnlessStopped(ssh.open(device, logCommand(source, lines ?? 100)), stopped);
      if (!ch) return { exitCode: null, stopped: true };
      run.ch = ch;
      const stderr: Buffer[] = [];
      ch.stream.on('data', (c: Buffer) => batch.push(c));
      ch.stream.stderr.on('data', (c: Buffer) => stderr.length < 64 && stderr.push(c));
      const exit = new Promise<number | null>((resolve) => ch.stream.on('close', (code: number | null) => resolve(typeof code === 'number' ? code : null)));
      if (run.cancelled) ch.close();
      const exitCode = await Promise.race([exit, stopped]);
      batch.flush(true);
      if (!run.cancelled && exitCode !== 0 && !batch.sawOutput) {
        const detail = Buffer.concat(stderr).toString('utf8').trim();
        throw new RpcError(DeviceErrorCodes.CommandFailed, /denied|not permitted/i.test(detail) ? 'The TV refused to show this log.' : 'Couldn’t read this log on the TV.', detail);
      }
      return { exitCode: run.cancelled ? null : exitCode, stopped: run.cancelled };
    } finally {
      batch.stop();
      session.streams.delete(opId);
      run.ch?.close();
    }
  },
  'logs.stop': ({ opId }, session) => {
    const run = session.streams.get(opId);
    if (!run) return { stopped: false };
    run.cancel();
    return { stopped: true };
  },
  'logs.clear': async ({ device, source }, session, ctx) => (await clearLog(sshFor(session, ctx), device, source), {}),
  'pmlog.show': async ({ device }, session, ctx) => ({ contexts: await pmLogShow(sshFor(session, ctx), device) }),
  'pmlog.set': async ({ device, context, level }, session, ctx) => ({ changed: await pmLogSet(sshFor(session, ctx), device, context, level) }),
  'crashes.list': ({ device }, session, ctx) => listCrashReports(sshFor(session, ctx), device),
  'crashes.read': ({ device, path }, session, ctx) => readCrashReport(sshFor(session, ctx), device, path),
  'crashes.delete': async ({ device, path }, session, ctx) => (await deleteCrashReport(sshFor(session, ctx), device, path), {}),

  'store.devices.list': (_p, _s, ctx) => ({ devices: storeOf(ctx).listDevices() }),
  'store.devices.save': async ({ device }, _s, ctx) => ({ device: await storeOf(ctx).saveDevice(device) }),
  'store.devices.setInfo': async ({ id, info }, _s, ctx) => (await storeOf(ctx).setDeviceInfo(id, info), {}),
  'store.devices.remove': async ({ id }, _s, ctx) => (await storeOf(ctx).removeDevice(id), {}),
  'store.devices.import': async ({ devices }, _s, ctx) => ({ imported: await storeOf(ctx).importDevices(devices) }),
  'store.repos.get': (_p, _s, ctx) => ({ repos: storeOf(ctx).getRepos() }),
  'store.repos.set': async ({ repos }, _s, ctx) => (await storeOf(ctx).setRepos(repos), {}),
  'store.shots.list': ({ deviceId }, _s, ctx) => ({ shots: storeOf(ctx).listShots(deviceId) }),
  'store.shots.get': ({ id }, _s, ctx) => storeOf(ctx).getShot(id),
  'store.shots.add': async ({ deviceId, method, at, base64, keepExisting }, _s, ctx) => ({
    shot: await storeOf(ctx).addShot(deviceId, method, base64, at, keepExisting),
  }),
  'store.shots.remove': async ({ ids }, _s, ctx) => (await storeOf(ctx).removeShots(ids), {}),
  'cmd.cancel': ({ opId }, session) => {
    const run = session.streams.get(opId);
    if (!run) return { cancelled: false };
    run.cancel();
    return { cancelled: true };
  },

  'apps.list': async ({ device }, session, ctx) => ({ apps: await listApps(sshFor(session, ctx), device) }),
  'apps.launch': async ({ device, id, params }, session, ctx) => {
    await launchApp(sshFor(session, ctx), device, id, params);
    return {};
  },
  'apps.icon': ({ device, path }, session, ctx) => appIcon(sshFor(session, ctx, true), device, path),
  'apps.remove': async ({ device, id, opId }, session, ctx) => {
    await removeApp(sshFor(session, ctx), device, id, progressFor(session, opId));
    return {};
  },
  'apps.install': async ({ device, uploadId, opId }, session, ctx) => {
    const { name, data, done } = session.uploads.take(uploadId);
    try {
      return await installIpk(sshFor(session, ctx), device, name, data, progressFor(session, opId));
    } finally {
      done();
    }
  },

  'apps.installFromRepo': ({ device, id, channel, opId, repo, alsoInstall }, session, ctx) =>
    installFromRepo(sshFor(session, ctx), ctx.repos.for(repo), device, id, channel ?? 'stable', progressFor(session, opId), httpTraceFor(session), alsoInstall),

  'litefin.list': (params, session, ctx) => litefinFor(ctx, params?.channel).list({ refresh: params?.refresh, trace: httpTraceFor(session) }),
  'litefin.install': async ({ device, tag, variant, opId, channel }, session, ctx) => {
    const progress = progressFor(session, opId);
    const trace = httpTraceFor(session);
    const { release, asset, url, fetch } = await litefinFor(ctx, channel).download(tag, variant, progress, trace);
    const build = release.build ? ` dev build #${release.build.number}` : '';
    return installDownloadable(
      sshFor(session, ctx),
      device,
      { id: LITEFIN_APP_ID, title: `Litefin ${release.version}${build} (${asset.variant.replace(/-/g, ' ')})`, version: release.version, ipkUrl: url, sha256: asset.sha256 },
      fetch,
      progress,
    );
  },

  'litefin.installed': async ({ device }, session, ctx) => {
    const time = await installedLitefinTime(sshFor(session, ctx), device);
    if (time === null) return {};
    // Which listed release or dev build has a package made at that second; none for a build made elsewhere.
    const trace = httpTraceFor(session, true);
    const lists: [LitefinChannel, LitefinClient | undefined][] = [
      ['stable', ctx.litefin],
      ['dev', ctx.litefinDev],
    ];
    for (const [channel, client] of lists) {
      const found = await client?.findBuilt(time, trace).catch(() => []);
      const hit = found?.[0];
      if (hit) return { builtAt: time * 1000, match: { channel, tag: hit.tag, ...(hit.variants.length === 1 ? { variant: hit.variants[0] } : {}) } };
    }
    return { builtAt: time * 1000 };
  },

  'splendid.list': (params, session, ctx) => splendidOf(ctx).list(params?.channel, { refresh: params?.refresh, trace: httpTraceFor(session) }),
  'splendid.install': async ({ device, tag, opId, channel }, session, ctx) => {
    const progress = progressFor(session, opId);
    const { release, url, fetch } = await splendidOf(ctx).download(tag, channel, progress, httpTraceFor(session));
    const build = release.build ? ` dev build #${release.build.number}` : '';
    return installDownloadable(
      sshFor(session, ctx),
      device,
      { id: SPLENDID_APP_ID, title: `Splendid ${release.version}${build}`, version: release.version, ipkUrl: url, sha256: release.asset.sha256 },
      fetch,
      progress,
    );
  },
  'splendid.installed': ({ device }, session, ctx) => installedSplendid(sshFor(session, ctx), device),

  'repo.list': ({ refresh, repo }, session, { repos }) => repos.for(repo).list({ refresh, trace: httpTraceFor(session, true) }),
  'repo.image': ({ url, repo }, session, { repos }) => repos.for(repo).image(url, httpTraceFor(session, true)),
  'repo.description': ({ id, repo }, session, { repos }) => repos.for(repo).description(id, httpTraceFor(session, true)),
  // Not a background read: the user pressed "Check & add", so each request shows in the console.
  'repo.check': ({ url }, session, { repos }) => repos.check(url, httpTraceFor(session)),

  'files.home': async ({ device }, session, ctx) => ({ path: await homeDir(sshFor(session, ctx), device) }),
  'files.list': ({ device, path }, session, ctx) => listDir(sshFor(session, ctx), device, path),
  'files.stat': ({ device, path }, session, ctx) => statFile(sshFor(session, ctx), device, path),
  'files.read': async ({ device, path, offset, length }, session, ctx) => {
    const { data, eof } = await readChunk(sshFor(session, ctx, true), device, path, offset, length);
    return { data: data.toString('base64'), eof };
  },
  'files.write': async ({ device, path, uploadId, opId, overwrite }, session, ctx) => {
    const { data, done } = session.uploads.take(uploadId);
    const progress = progressFor(session, opId);
    try {
      let last = -1;
      return await writeFile(sshFor(session, ctx), device, path, data, !!overwrite, (sent) => {
        const pct = Math.floor((sent / Math.max(1, data.length)) * 100);
        if (pct !== last) {
          last = pct;
          progress({ stage: 'upload', percent: pct, text: 'Copying to the TV…' });
        }
      });
    } finally {
      done();
    }
  },
  'files.mkdir': ({ device, parent, name }, session, ctx) => makeDir(sshFor(session, ctx), device, parent, name),
  'files.rename': ({ device, parent, from, to }, session, ctx) => renameFile(sshFor(session, ctx), device, parent, from, to),
  'files.remove': async ({ device, path }, session, ctx) => {
    await removePath(sshFor(session, ctx), device, path);
    return {};
  },

  'shell.open': ({ device, rows, cols, pty }, session) => session.shells.open(device, rows, cols, pty ?? true),
  'shell.write': ({ shellId, data }, session) => {
    session.shells.write(shellId, data);
    return {};
  },
  'shell.resize': ({ shellId, rows, cols }, session) => {
    session.shells.resize(shellId, rows, cols);
    return {};
  },
  'shell.ack': ({ shellId, bytes }, session) => {
    session.shells.ack(shellId, bytes);
    return {};
  },
  'shell.close': ({ shellId }, session) => {
    session.shells.close(shellId);
    return {};
  },

  'upload.begin': ({ name, size }, session) => ({ uploadId: session.uploads.begin(name, size) }),
  'upload.chunk': ({ uploadId, offset, data }, session) => ({ received: session.uploads.chunk(uploadId, offset, data) }),
  'upload.discard': ({ uploadId }, session) => {
    session.uploads.discard(uploadId);
    return {};
  },
};
