import { parseAllow, parseAud, parseTeamDomain, type CfAccessConfig } from './cfaccess.js';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { DEFAULT_ALLOWED_ORIGINS, DEFAULT_BRIDGE_PORT, DEV_ALLOWED_ORIGINS } from '@lgdm/protocol';
import { parseNetworks, type LanConfig } from './lan.js';
import type { WebUi } from './http/static.js';
import { distribution, standaloneUi } from './standalone.js';

export interface BridgeConfig {
  host: string;
  port: number;
  /** Origins allowed to open the WebSocket. Requests with any other Origin are rejected. */
  allowedOrigins: string[];
  /** Pairing token the UI must present in `system.hello`. */
  token: string;
  /** The built web UI to serve over HTTP (a folder, or the files packed into the standalone app), if any. */
  webRoot?: WebUi;
  /** Homebrew repository API (default repo.webosbrew.org; LGDM_REPO_URL overrides, for tests). */
  repoUrl?: string;
  /** LG's Developer Mode session service (default developer.lge.com; LGDM_LGE_URL overrides, for tests). */
  lgeUrl?: string;
  /** Litefin's GitHub releases API (default api.github.com/repos/MoazSalem/litefin; LGDM_LITEFIN_URL overrides, for tests). */
  litefinUrl?: string;
  /** Litefin's dev builds API (default api.github.com/repos/MoazSalem/litefin-dev-builds; LGDM_LITEFIN_DEV_URL, for tests). */
  litefinDevUrl?: string;
  /** Splendid's GitHub releases API (default api.github.com/repos/Scoty/Splendid; LGDM_SPLENDID_URL, for tests). */
  splendidUrl?: string;
  dev: boolean;
  /**
   * LAN mode (opt-in, `--listen` + `--public-url`): the bridge on a home server, opened from other devices on the
   * network. Undefined: this computer only (127.0.0.1), as always.
   */
  lan?: LanConfig;
  /**
   * Bridge-side storage (2.0, opt-in: --store / LGDM_STORE=1; on in the Docker image): the folder that keeps the TVs
   * (with their logins), the custom repositories and the screenshots — the same folder as the pairing token.
   */
  storeDir?: string;
}

/** Hosts that mean "this computer" for `--listen`. */
const LOOPBACK_LISTEN = new Set(['127.0.0.1', 'localhost', '::1']);


const stateDir = () => process.env.LGDM_STATE_DIR ?? join(homedir(), '.lg-dev-manager');

/** Loads the persisted pairing token, creating one on first run, so pairing survives restarts. */
function loadOrCreateToken(reset = false): string {
  if (process.env.LGDM_TOKEN) return process.env.LGDM_TOKEN;
  const dir = stateDir();
  const file = join(dir, 'bridge.json');
  const tighten = (path: string, mode: number) => {
    try {
      chmodSync(path, mode);
    } catch {
      /* not supported on this platform (Windows) */
    }
  };
  if (!reset) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown };
      if (typeof saved.token === 'string' && saved.token.length >= 16) {
        tighten(file, 0o600); // files from older versions were created readable by others
        return saved.token;
      }
    } catch {
      /* first run */
    }
  }
  const token = randomBytes(16).toString('base64url');
  // Only this user can read the folder and the file, from the moment they exist.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tighten(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  return token;
}

/**
 * The web UI that comes with the bridge, served at http://localhost:<port>/ (the "local page"): packed into the
 * standalone app, `web/` in the npm package, or the repository's own build (apps/web/dist) when run from a clone.
 * None: only lg.scoty.uk is used.
 */
export function bundledUi(): WebUi | undefined {
  const packed = standaloneUi();
  if (packed) return packed;
  // A clone serves its own fresh build. `web/` exists there too after a `pnpm pack` (prepack copies the site in; it's
  // git-ignored), and serving that stale copy first made the local page show an old version.
  const order = distribution() === 'source' ? ['../../web/dist/'] : ['../web/'];
  for (const rel of order) {
    try {
      const dir = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(join(dir, 'index.html'))) return dir;
    } catch {
      /* no file location (the standalone app): nothing on disk to serve */
    }
  }
  return undefined;
}

/** `--allow-origin` values: real http(s) origins only (`null` would let sandboxed frames on any site in). */
function parseOrigin(value: string): string {
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    throw new Error(`--allow-origin ${value}: not an origin like http://localhost:8080`);
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin === 'null') {
    throw new Error(`--allow-origin ${value}: only http:// and https:// origins can be allowed`);
  }
  return u.origin;
}

export function parseArgs(argv: string[]): BridgeConfig {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const all = (name: string) =>
    argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? [argv[i + 1]!] : []));

  const port = Number(get('port') ?? process.env.LGDM_PORT ?? DEFAULT_BRIDGE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be a number from 1 to 65535`);
  const extra = [...all('allow-origin'), ...(process.env.LGDM_ALLOW_ORIGINS?.split(',') ?? [])]
    .filter((o) => o.trim())
    .map(parseOrigin);
  const self = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const dev = argv.includes('--dev');

  // Loopback unless LAN mode is asked for explicitly: only programs on this computer can reach the bridge.
  const listen = (get('listen') ?? process.env.LGDM_LISTEN ?? '127.0.0.1').trim();
  const lanMode = !LOOPBACK_LISTEN.has(listen);
  if (lanMode && !isIP(listen)) throw new Error(`--listen ${listen}: use an IP address, e.g. 0.0.0.0 for every network`);
  const publicUrls = [...all('public-url'), ...(process.env.LGDM_PUBLIC_URL?.split(',') ?? [])]
    .filter((o) => o.trim())
    .map((u) => {
      let origin: string;
      try {
        origin = parseOrigin(u);
      } catch {
        throw new Error(`--public-url ${u}: not an address like http://nas.local:${port}`);
      }
      // The page and its storage belong to the whole origin: with a path (https://home.example/lg) every other app on
      // that host could talk to the bridge and read the pairing. Give it a host (or port) of its own.
      const path = new URL(u.trim()).pathname;
      if (path !== '/' && path !== '') throw new Error(`--public-url ${u}: use the bridge's own address without a path (e.g. https://lg.home.example), not a folder on a site shared with other apps`);
      return origin;
    });
  if (lanMode && !publicUrls.length) {
    throw new Error(
      `--listen ${listen} shares the bridge on your network, so it needs --public-url (LGDM_PUBLIC_URL): the address you open it at, e.g. http://nas.local:${port}. Requests for any other address are refused.`,
    );
  }
  if (!lanMode && publicUrls.length) throw new Error('--public-url only applies with --listen (LAN mode).');
  // Cloudflare Access (cfaccess.ts): opt-in, for reaching a LAN-mode bridge from outside through a Cloudflare Tunnel.
  const cfTeam = get('cf-access-team') ?? process.env.LGDM_CF_ACCESS_TEAM;
  const cfAud = get('cf-access-aud') ?? process.env.LGDM_CF_ACCESS_AUD;
  const cfAllow = [...all('cf-access-allow'), ...(process.env.LGDM_CF_ACCESS_ALLOW?.split(',') ?? [])].map((v) => v.trim().toLowerCase()).filter(Boolean);
  let cfAccess: CfAccessConfig | undefined;
  if (cfTeam || cfAud || cfAllow.length) {
    if (!lanMode) throw new Error('Cloudflare Access (LGDM_CF_ACCESS_*) only applies to a bridge shared on your network (--listen, LAN mode).');
    if (!cfTeam || !cfAud) throw new Error('Cloudflare Access needs both LGDM_CF_ACCESS_TEAM (your team name) and LGDM_CF_ACCESS_AUD (the application’s audience tag).');
    // Defence in depth: even if the Access policy lets in more people than meant (Everyone, a whole email domain), the
    // bridge only takes these.
    if (!cfAllow.length) throw new Error('Cloudflare Access needs LGDM_CF_ACCESS_ALLOW: the emails (and service-token client ids) that may use the bridge, comma-separated.');
    if (!publicUrls.some((u) => u.startsWith('https://'))) throw new Error('Cloudflare Access needs the Cloudflare hostname in LGDM_PUBLIC_URL, e.g. https://tv.example.com.');
    cfAccess = { teamDomain: parseTeamDomain(cfTeam), aud: parseAud(cfAud), allow: parseAllow(cfAllow) };
  }
  const token = loadOrCreateToken(argv.includes('--reset-token'));
  // Shared on the network, the token is what stands between the LAN and the TVs: one someone picked must be long and
  // not a repeated pattern (the generated one is 22 random characters).
  if (lanMode && (token.length < 16 || new Set(token).size < 8)) {
    throw new Error('LGDM_TOKEN must be at least 16 characters, with at least 8 different ones, when the bridge is shared on your network. Leave it unset to get a random one.');
  }

  return {
    host: lanMode ? listen : '127.0.0.1',
    port,
    // lg.scoty.uk only for a bridge on this computer: shared on the network (LAN mode, Docker), its own page at the
    // public address is the way in — an https site can't open ws:// to another machine anyway, so allowing it would
    // only matter for a browser on the server itself. --allow-origin adds it back if wanted.
    allowedOrigins: [...new Set([...(lanMode ? [] : DEFAULT_ALLOWED_ORIGINS), ...(dev ? DEV_ALLOWED_ORIGINS : []), ...self, ...publicUrls, ...extra])],
    token,
    webRoot: argv.includes('--no-ui') ? undefined : (get('web-root') ?? process.env.LGDM_WEB_ROOT ?? bundledUi()),
    repoUrl: process.env.LGDM_REPO_URL,
    lgeUrl: process.env.LGDM_LGE_URL,
    litefinUrl: process.env.LGDM_LITEFIN_URL,
    litefinDevUrl: process.env.LGDM_LITEFIN_DEV_URL,
    splendidUrl: process.env.LGDM_SPLENDID_URL,
    dev,
    storeDir: argv.includes('--store') || /^(1|true|yes|on)$/i.test(process.env.LGDM_STORE ?? '') ? stateDir() : undefined,
    lan: lanMode ? { publicUrls: [...new Set(publicUrls)], extraNetworks: parseNetworks(process.env.LGDM_ALLOWED_NETWORKS), cfAccess } : undefined,
  };
}
