# LG Dev Manager (web) — Plan

A browser-based rebuild of [webosbrew/dev-manager-desktop](https://github.com/webosbrew/dev-manager-desktop)
(Tauri + Angular + Rust) with the look of [Adminator 2026](https://github.com/puikinsh/adminator-admin-dashboard),
hosted at **https://lg.scoty.uk** (GitHub Pages, custom domain on Cloudflare DNS).

> **Status:** v1.0.0 released (M10) — full parity with the desktop app (§3), the Litefin repo (M8) and a pre-release
> security review (§10). The site at lg.scoty.uk deploys from `main` after CI passes; the bridge is on npm and as an app
> per OS. **2.0** (in testing) adds the Docker image for a NAS or home server: LAN mode with pairing links, phones and
> tablets through it (M9), and bridge storage (`--store`) — plan in the project doc `docker-2.0.0-plan.md`.

---

## 1. The one hard constraint: browsers cannot speak SSH

Everything the original app does goes through **SSH to the TV** (port 9922 in Dev Mode, 22 when rooted),
plus raw TCP to the Dev Mode **key server on port 9991**. A web page cannot open raw TCP sockets:

| Browser option | Why it doesn't work on its own |
|---|---|
| `fetch` / WebSocket straight to the TV | TV speaks SSH, not HTTP/WS. |
| Direct Sockets API | Only available to Chrome *Isolated Web Apps*, not normal websites. |
| LG's SSAP WebSocket (port 3000/3001) | Remote-control API only — no installs, files, shell or luna access. |
| Talking to the TV from an `https://` page | Mixed-content rules block `ws://`/`http://` to LAN IPs. |

**Therefore the app is two parts:**

```
┌──────────────────────────┐   WebSocket (JSON-RPC)   ┌───────────────────┐   SSH / SFTP   ┌────────┐
│ Web UI (lg.scoty.uk)     │ ───────────────────────▶ │ Bridge (tiny,     │ ─────────────▶ │ LG TV  │
│ React + TS, Adminator UI │ ◀─────────────────────── │ Node, PC or NAS)  │ ◀───────────── │ webOS  │
└──────────────────────────┘   events, streams        └───────────────────┘   :9991 keysrv └────────┘
```

- **Web UI** — everything you see. Static files on GitHub Pages at `lg.scoty.uk`, also served by every bridge. Keeps
  the settings (saved TVs, keys, passwords, bridge pairing) in the browser — unless the bridge stores the TVs
  (`--store`, the Docker image); see *Where settings live* below.
- **Bridge** — a small headless service (~1 process, no UI) that holds the SSH connections and does the
  network calls the browser can't. It is the replacement for the Rust half of the Tauri app.
  By default it is **stateless about devices**: it gets connection details with each call and keeps them in memory only
  while an SSH connection is pooled (idle connections close after 2 minutes). With `--store` (2.0) it keeps them itself.
  Four ways to run it: the standalone app per OS (no Node.js), `npx lg-dev-manager-bridge` (Node 22.12+), `pnpm bridge`
  from a clone, and (2.0) the Docker image `ghcr.io/scoty/lg-dev-manager` on a NAS or home server, in LAN mode for the
  whole network. No installers or tray app (owner decision).
- The bridge can **also serve the Web UI itself** (`http://localhost:5199`), so the app works fully
  offline and without the public site at all.

### Where settings live
- **Saved TVs** (name, address, port, user, key/password): the browser's IndexedDB for the site's origin. Never uploaded
  to the website; sent only to the paired bridge for the call it is making. The bridge never writes them to disk or logs.
- **Bridge pairing** (bridge address + token): browser `localStorage`.
- **On the bridge**: only its own pairing token (`~/.lg-dev-manager/bridge.json`) — unless it was started with
  **`--store`** (2.0; `LGDM_STORE=1`, on in the Docker image). Then it also keeps the TVs with their logins
  (`devices.json`), the custom repositories (`repos.json`) and the screenshots (`screenshots/`, `screenshots.json`) in
  the same folder (0700, files 0600, atomic writes), shared by every paired browser and kept in step with a
  `store.changed` event. Logins go in (add / edit / import / "Move to the bridge") and never come out: browsers get
  `StoredDevice` (a `login` summary) and send `{ stored: id }` as `device`, which the bridge swaps for the full target
  before the call is checked (`rpc/dispatch.ts`). Export backup is for browser storage only; with bridge storage, back
  up the data folder. The page remembers per site which storage its bridge uses (`apps/web/src/storage/backend.ts`).
- Storage is **per origin**: `lg.scoty.uk`, `localhost:5173` and the bridge-served copy (`localhost:5199`) each have their own list.
  The Devices page has **export / import** (a JSON backup — contains keys, so the UI warns) and **remove all**.
- The public site ships a strict **Content-Security-Policy** (no third-party or inline scripts; connections only to
  itself and to ws/wss bridges) to limit what an injected script could do with stored keys.

### Bridge security (non-negotiable)
Any website you visit could try to talk to `ws://localhost`. So the bridge:
1. binds to `127.0.0.1` only — nothing else on the network can reach it (except in opt-in **LAN mode**, below);
2. checks the `Origin` header against an allowlist (`https://lg.scoty.uk` + localhost dev, plus `--allow-origin`);
3. requires a **pairing token** printed at startup, entered once in the Web UI and kept in browser storage;
4. never exposes a generic "connect anywhere" socket — only typed SSH/luna operations (luna URIs validated, params shell-quoted).

**Cloudflare Access mode (2.0, opt-in inside LAN mode).** `LGDM_CF_ACCESS_TEAM`, `LGDM_CF_ACCESS_AUD` and
`LGDM_CF_ACCESS_ALLOW` (all required, plus an https public URL) let requests through a Cloudflare Tunnel in when they
carry a valid Access JWT (`Cf-Access-Jwt-Assertion`: RS256 with the team's keys, this application's audience, not
expired, an allowed email or service-token client id; `apps/bridge/src/cfaccess.ts`). Everything else from Cloudflare is
still refused, so a hostname without Access or a Bypass policy fails closed. The tunnel client must be on the LAN;
pairing attempts are limited per Access identity; a request for the Cloudflare hostname (the https public URL) needs
the token even without Cloudflare headers, only that hostname's page may open a WebSocket through Access, and each such
WebSocket closes after an hour or when the token expires. Allow entries are emails or service-token ids (`….access`),
matched only against `email` or (no email, empty `sub`) `common_name`. The log prints no pairing link for the
Cloudflare hostname. The bridge has no
accounts of its own, so the docs present it as "use with caution" (owner request, 21 Oct 2026).

**LAN mode (2.0, opt-in; the Docker image).** `--listen 0.0.0.0 --public-url http://nas.local:5199` (env `LGDM_LISTEN`,
`LGDM_PUBLIC_URL`) shares the bridge with browsers on the local network, which use the page it serves. Then:
- only the public URLs (and localhost, for the health check) pass the Host and Origin checks;
- only clients on the local network get in — a fail-closed allowlist of its own (loopback, 10/8, 172.16/12,
  192.168/16, 100.64/10 incl. Tailscale, link-local, fc00::/7), the server's own IPv6 networks (/48–/128, read from its
  interfaces, so a changing ISP prefix keeps working), plus `LGDM_ALLOWED_NETWORKS`. Anything forwarded from the internet
  is refused in every mode (Cloudflare headers, `X-Forwarded-For` / `Forwarded` / `X-Real-IP` naming a public address).
  Limits: a relay on the server itself (ssh -R, frp, ngrok) arrives from 127.0.0.1, and Docker's userland proxy hides
  the real source address — so the Docker image uses `network_mode: host`, and the docs say never to tunnel it;
- pairing attempts are rate-limited per device (IPv4 address / IPv6 /64), loopback included: one attempt per
  connection (frames sent together can't each try a token; a failed one closes it), counted before the check, 5 free,
  then 30 s doubling to 15 min. A chosen `LGDM_TOKEN` must have 16+ characters, 8+ different;
- public URLs have no path (a folder on a host shared with other apps would share the origin, its storage and the
  bridge with them);
- the bridge prints a pairing link, `<url>/#/pair?token=…` (also for the local page). The fragment never leaves the
  browser; the page removes it from the address bar, and only on a click checks it with its own bridge (a link can name
  another port on this computer, never another host; the page then says it replaces the current bridge) before saving
  it. The app opens lg.scoty.uk ready to pair through a page that forwards to the link, written to a temporary folder
  only this user can read (`pairing.ts` `pairingPage`, removed after 2 minutes), so no secret appears in a command line
  other users can see (a one-time localhost redirect did, as its nonce, in 2.0 betas);
- plain HTTP: the page warns once that keys and passwords cross the LAN unencrypted (HTTPS through the user's own
  reverse proxy works: the page then uses `wss://` to its own origin). Browser features that need a secure context
  (`crypto.randomUUID`, the Clipboard API, COOP) have fallbacks (`apps/web/src/lib/secureContext.ts`).

---

## 2. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Monorepo | **pnpm workspaces** | Shares one typed protocol between UI and bridge. |
| Web UI | **Vite + React 19 + TypeScript**, React Router, TanStack Query | Mainstream, fast, easy to host statically. |
| Styling | **Port of Adminator 2026 SCSS tokens + components** (no Bootstrap) | Same CSS variables, light/dark via `data-theme`, shell/sidebar/topbar. |
| Terminal | **xterm.js** (+ fit, search, web-links addons) | Same as original. |
| Bridge | **Node (22+ supported, built and tested on 24 LTS) + TypeScript**, `ws`, `ssh2` (SSH + SFTP) | Pure JS SSH, no native build step; runs on Windows, macOS and Linux (x64/ARM). |
| Protocol | Shared `packages/protocol` with **zod** schemas | One source of truth for every RPC call + event. |
| Tests | Vitest (unit), Playwright (UI smoke), a **mock TV** (ssh2 server) for bridge integration tests | Lets CI test without a real TV. |
| CI/CD | GitHub Actions → GitHub Pages at lg.scoty.uk (UI), npm package (bridge CLI) | |

---

## 3. Feature parity checklist (from the original app)

### Devices
- [x] Device list, select active device (sidebar switcher + ⌘K)
- [x] Network scan for LG TVs (SSDP + /24 sweep of the webOS port 3000/3001), pick a TV to fill the address — `device.scan`
- [x] “SSH is off” guidance: TV answers on its webOS port but not on 22 → turn on SSH in Homebrew Channel and restart the TV
- [x] Add-device wizard: mode select (rooted — recommended and preselected — / Dev Mode / manual), Dev Mode checklist, connection check (ports 22, 9922, 9991), verify (key → login → device info), “save anyway”
- [x] Bridge: port check (22, 9922, 9991) — `device.checkConnection`
- [x] Bridge: fetch private key from the Dev Mode **key server** (9991) with passphrase check — `device.fetchKey`, `device.verifyKey`
- [x] Bridge: test login (key or password) — `device.test`
- [x] UI for key fetch / passphrase, with key-server and passphrase hints
- [x] Manual SSH: password or private key (+ key passphrase prompt, checked by the bridge)
- [x] New key made for a TV (the original's “App key”; ed25519, private key kept in the browser) — `device.generateKey`
- [x] Edit / remove device; test connection
- [x] Device info for the wizard — `device.info`
- [x] TV model shown as its series + model number (“LG C4 · OLED55C46LA”) in the wizard, device list, switcher and Apps page; saved with the TV and refreshed in the background (quiet `device.info`)
- [x] Browser-only device store (IndexedDB) with export / import / remove-all
- [ ] Import from ares-cli `novacom-devices.json` + key files (nice-to-have; replaces ares-cli-compatible storage)

### Apps
- [x] Bridge: `cmd.exec` and one-shot `luna.call` (luna-send-pub / luna-send, typed luna errors)
- [x] Installed apps list (`applicationManager/dev/listApps`, fallback `listApps`) with icons from the TV, search, system-app filter
- [x] Launch, remove (`appInstallService/dev/remove`, confirm; Homebrew Channel asks twice)
- [x] TV in standby (1.0.4, not in the original): `device.power` reads `tvpower/power/getPowerState` (polled every 15 s
  on the apps pages, a background read). In standby installs/updates/removals still work, but Launch is disabled with a
  notice and `apps.launch` refuses with `tv_off` (the TV would accept the launch and show nothing). With only the screen
  off, the app launches and `turnOnScreen` brings the picture back. Unknown answers never block.
- [x] App details (with the Homebrew repo info): “Homebrew repo details” in an installed app's menu
- [x] Install IPK from a local file (file picker or drag & drop → bridge memory → `/media/developer/temp` over SFTP or `cat` → `appInstallService/dev/install`, sha256 check, progress)
- [x] **Homebrew repository** browser (`repo.webosbrew.org/api`, all pages, fetched and cached by the bridge — `repo.list`), search, All / Installed / Updates filters
- [x] Repo app details: description (allow-listed HTML), screenshots and icons through the bridge (`repo.image`, `repo.description`), project page, root badges
- [x] **Custom repositories** (1.0.5, not in the original; Homebrew Channel has "Add repository"): Setup → Custom repos
  with a malware warning and a must-tick acknowledgement; `repo.check` canonicalises what was typed to the index address
  (any `.json` name — `apps.json`, `repo.json`; a github.com `blob` link becomes its raw.githubusercontent.com address;
  a folder or site tries `apps.json`, `repo.json`, `api/apps.json`, `api/repo.json` — e.g. webosappclub.github.io) and refuses anything that isn't a readable repository.
  A GitHub release file (`github.com/<owner>/<repo>/releases/download/<tag>/repo.json`, or `…/releases/latest/download/…`)
  is kept as typed (or, behind a short link or `www.github.com`, the first release file on the way: `finalUrl`): it
  redirects to a signed address on GitHub's file host that works for minutes, and that one hop is allowed for the
  repository's own files (`isGithubReleaseFile`, `isGithubReleaseHop` in `net/fetch.ts`).
  Homebrew Channel's whole format is read (frontend/views/DetailsPanel.js, baseurl.js): entries with only a
  `manifestUrl` get their manifest fetched while the index loads (6 at a time, up to 200, 256 KB each), relative
  `manifestUrl`/icon/screenshot addresses resolve against the index page and a relative `ipkUrl` against the manifest;
  HTML in `shortDescription` becomes plain text. Saved in
  the browser (`lgdm-custom-repos`, in the backup); each gets an entry under Apps (`/apps/repo/:id`), the same repo page
  inside a `RepoSourceProvider`. The browser sends the `apps.json` address as `repo` on `repo.list/image/description` and
  `apps.installFromRepo`; the bridge (`RepoRegistry`) keeps a client per repository in memory (8, LRU) and, unlike the
  official repository, doesn't trust its server: https only and public addresses only for every request (index,
  descriptions, icons, IPKs). Gated on `features: ['customRepos']` in `system.hello` — older bridges would ignore the
  `repo` parameter. Test rig only: `LGDM_TEST_ALLOW_LOCAL_REPOS=1` lets the second mock repo (http on 127.0.0.1) in.
- [x] Install / update / install beta from the repo (`apps.installFromRepo`): Homebrew Channel downloads the IPK on the TV; otherwise the bridge downloads it, checks the sha256 and dev-installs; refuses ids owned by LG Store / system apps (`findInstallLocation`)
- [x] Compatibility check (webOS range, SoC list, root via `device.hbchannel`) with an “Install anyway” confirm; “update available” badges and Update buttons on the Installed page
- [x] Homebrew Channel aware install path (`org.webosbrew.hbchannel.service/install`, IPK served over an SSH reverse tunnel), hbchannel removal flow.
  Homebrew Channel never deletes its download (`/tmp/.hbchannel-incoming-<ms>.ipk`, in RAM): the bridge runs one such
  install at a time per TV address and removes the file it left (new since the install started and with the package's
  sha256, so another installer's download is never touched; nothing if /tmp could not be listed first), and removes
  ones over an hour old (by the TV's clock) before each install. Not after Homebrew Channel's own self-update, which
  installs from that file after answering.

### Files
- [x] SFTP browser: list (owners, modes, symlink targets, read-only lock), navigate (breadcrumbs, typed path, back / forward / up / home), sort, create folder, delete (`rm -r`, confirmed), rename — `files.*`
- [x] Upload (button or drag & drop, replace confirm) and download with progress; preview text and images (the original opened files in a desktop app)
- [x] Free space for the current folder (`device.storage` with a path)
- [x] Storage usage (developer partition, on the Apps page)

### Terminal
- [x] Full PTY shell over SSH (xterm.js, own connection per shell), resize, multiple tabs on any TV, kept across page changes, reconnect — `shell.*`.
  Tabs whose shell ended because the page lost the bridge start a new one when it is back; Enter in an ended shell
  starts a new one; the terminal gets the focus back when its shell opens; Ctrl+K in a terminal is the shell's, not
  the search (⌘K still is).
- [x] "Dumb" terminal fallback when the TV refuses a PTY (command + output + exit code), or on request

### Device info
- [x] System info (`tv.systemproperty/getSystemInfo`, `osInfo/query`, `sdx/getDeviceUuid`) — model, webOS, firmware, OTA ID, SoC
- [x] **Dev Mode session**: live countdown from `developer.lge.com/secure/CheckDevModeSession.dev` (token from `/var/luna/preferences/devmode_enabled`, never shown in the console), one-click renew (Developer Mode app launched with `{ extend: true }`) — `devmode.status`, `devmode.renew`
- [x] Automatic renewal: renew URL, shell script generator (cron), IFTTT steps
- [x] Screenshot (`capture/executeOneShot`, fallback `tv.capture/executeOneShot` at 1920×1080) → layer choice — `device.screenshot` (root). The TV's temp file is deleted at once (and leftovers from interrupted captures swept); shots are kept in this browser (IndexedDB) as a gallery: older/newer arrows, thumbnails, select, download one or many (.zip), delete
- [x] Homebrew Channel card: installed / latest version, rooted, install or update

### Debug
- [x] System log: `tail -f /var/log/messages` after turning developer logging on (`config/setConfigs`, fallback `pmlogd/setdevlogstatus`); level filter, search, pause, save, clear on TV — `logs.stream` / `logs.stop` / `logs.clear` (root)
- [x] Log levels (PmLog): every context's level, all at once, or a named context (`PmLogCtl show` / `set`) — `pmlog.show`, `pmlog.set` (root)
- [x] Kernel log: `dmesg -w -x` (plain `dmesg` where follow isn't supported), clear with `dmesg -c` (root)
- [x] Crash reports: `/tmp/faultmanager/crash/` (or `/tmp/var/log/reports/librdx/`), titles parsed like the original, view / copy / download (gunzipped), delete — `crashes.*` (Dev Mode too)
- [x] Luna monitor: `ls-monitor -j` grouped into calls and replies, `sender:` / `destination:` / `-` filters, details with payloads, save / open `.jsonl` (root)

### Console (not in the original)
- [x] Console panel at the bottom: every SSH command, transfer and tunnel the bridge runs for this tab, live and past (`cmd.log`)
- [x] “Send commands” checkbox: type commands for the active TV with streaming output, Stop, history (`cmd.stream` / `cmd.cancel`)

### App-level
- [x] Light / dark / system theme (Adminator toggle)
- [x] ⌘K command palette (pages + actions; devices once M3 lands)
- [x] Bridge status indicator + pairing screen + "how to run the bridge" onboarding
- [x] Version handshake (`system.hello` protocol check)
- [x] Update-available notice for the bridge (the site knows the bridge released with it; an older bridge gets "how to update")

---

## 4. Repository layout

```
lg-dev-manager/
├── AGENTS.md               # rules for anyone (human or AI) working in the repo
├── PLAN.md                 # this file
├── NOTICE                  # attribution: dev-manager-desktop (Apache-2.0), Adminator (MIT)
├── apps/
│   ├── web/                # Vite + React UI → GitHub Pages (lg.scoty.uk)
│   │   └── src/
│   │       ├── styles/     # Adminator tokens/shell/components ported to SCSS modules
│   │       ├── shell/      # Sidebar, Topbar, Footer, CommandPalette, ThemeToggle
│   │       ├── bridge/     # typed RPC client, pairing, connection state
│   │       ├── devices/    # IndexedDB device store (browser-only settings)
│   │       └── features/   # devices, apps, files, terminal, info, debug
│   └── bridge/             # Node service
│       └── src/
│           ├── rpc/        # WS server, auth, origin check, dispatch
│           ├── devices/    # key server client, key parsing, port probe (no storage)
│           ├── ssh/        # connection pool, exec, luna, sftp, pty
│           └── http/       # dev-mode renew, repo/IPK download proxy, static UI hosting
├── packages/
│   └── protocol/           # zod schemas + types shared by web and bridge
└── tools/
    └── mock-tv/            # fake webOS over ssh2-server for tests and UI dev
```

---

## 5. Milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | Plan + AGENTS.md + decisions | Owner answers the open questions. |
| M1 ✅ | Skeleton | Monorepo builds; Adminator shell renders (sidebar, topbar, theme toggle) with empty pages; CI green. |
| M2 ✅ | Bridge core | Stateless device RPCs (connection check, key-server key fetch, test login, exec, luna); browser device store; mock TV in tests; lg.scoty.uk deploy. |
| M3 ✅ | Devices + Apps | Add-device wizard end to end; installed apps; launch/remove; install IPK from file. First build worth trying on a real TV. |
| M4 ✅ | Homebrew repo | Browse/search/install/update from repo.webosbrew.org. |
| M5 ✅ | Files + Terminal | SFTP browser with upload/download; xterm PTY. |
| M6 ✅ | Info + Dev Mode renew + screenshot | TV details, session countdown + renew, screenshots. |
| M7 ✅ | Debug tools | PmLog, log reader, dmesg, crashes, ls-monitor. |
| M8 ✅ | Litefin repo | **Apps → Litefin repo**: the last 5 Litefin releases from GitHub, every webOS variant installable straight from the page (see §8). |
| M9 ✅ | Phones | Done in 2.0 a different way: phones and tablets use a bridge on the network (LAN mode, the Docker image) and the page it serves — no bridge on the phone. Pages fit a phone, the terminal has an extra-keys bar, and the notice elsewhere points to Docker. (Was skipped in Oct 2026; the research notes stay in §9.) |
| 2.2 ✅ | Splendid repo | **Apps → Splendid repo**: releases and per-commit dev builds of the Splendid launcher, installable straight from the page (see §8, end). |
| M10 ✅ | Ship | v1.0.0: bridge on npm (`npx lg-dev-manager-bridge`, also serves the local page), README with two demos, "preview" label removed, security review (§10), release process (§11). |

Scope is **full parity before release** (v1.0 at M10). The site at **lg.scoty.uk** is already public as a *preview*:
every push to `main` deploys it, and it shows which features are still to come.

**Browsers:** lg.scoty.uk talking to the bridge on the same computer (`ws://127.0.0.1`) works in Chrome, Edge and Firefox. Where a browser blocks that, open the bridge-served copy at `http://localhost:5199` instead — the docs suggest the local page first. A bridge on another machine (Docker, LAN mode) is used only through the page it serves: an https page can't open `ws://` to another host.

### Hosting setup (lg.scoty.uk)
1. Repo **Settings → Pages → Source: GitHub Actions** (the `Deploy web UI` workflow publishes `apps/web/dist`).
2. Cloudflare DNS for `scoty.uk`: `CNAME lg → scoty.github.io`, **DNS only** (grey cloud) so GitHub can issue the TLS certificate.
3. **Settings → Pages → Custom domain:** `lg.scoty.uk` (also set by `apps/web/public/CNAME`), then tick **Enforce HTTPS**.

---

## 6. Risks

- **Testing needs a real TV.** CI uses the mock TV; each milestone needs a quick check on the owner's TV.
- **Browser "Local Network Access" prompts** (recent Chrome) when a public page talks to localhost — expected; we'll document it.
- **Safari** may block `ws://127.0.0.1` from an https page; workaround is the bridge-served UI (`http://localhost:5199`).
- **Keys in browser storage**: an XSS on lg.scoty.uk could read them. Mitigated by strict CSP, no third-party scripts, and no HTML rendering of TV-supplied text.
- **CORS** on `repo.webosbrew.org` and IPK hosts (GitHub release assets) — the bridge downloads IPKs directly and streams them to the TV anyway, so the browser never needs those files.
- **webOS version differences** (e.g. webOS 11 moving appinstalld temp dir) — mirror the original's fallbacks.

---

## 7. Decisions

Recorded in the AGENTS.md "Decisions" table.

---

## 8. M8 — Litefin repo ✅

**Why.** [Litefin](https://github.com/MoazSalem/litefin) (a lightweight Jellyfin client) publishes several webOS builds per
release — `Litefin-<version>-webOS-Modern.ipk`, `…-Normal.ipk`, `…-Legacy.ipk`, `…-Ultra-Legacy.ipk`,
`…-Ultra-Legacy-NoService.ipk` — but the Homebrew repository can only carry one of them. Older TVs need Legacy / Ultra
Legacy, newer ones run Modern best, and sometimes an older version is wanted.

**What (as built).**
- Sidebar **Apps → Litefin repo** (`/apps/litefin`).
- The **last 5 published releases** (no drafts, no pre-releases or `-beta`/`-rc` tags), newest first, one row each
  (version, date, release-notes link, Latest / Installed badges) and **one column per webOS build**, in the release
  notes' order: Modern · Normal · Legacy · Ultra Legacy · Ultra Legacy (no service), unknown variants after. Tizen files,
  `manifest.json` and files hosted anywhere else are ignored; a cell shows “—” when a release has no such build.
- **Install** in every cell, straight onto the active TV, with the file size; same progress dialog as the Homebrew repo.
  Installing over an installed Litefin asks first (all builds share the app id `org.litefin.app`, so it replaces it,
  and it says when it is a downgrade).
- The status line shows the installed Litefin version and whether a newer one is out. The **suggested build** for the TV
  is highlighted from its webOS version, by the release notes' webOS versions: webOS 22+ → Modern, webOS 6+ → Normal,
  webOS 4–5 → Legacy, older → Ultra Legacy (owner decision: the versions win over the notes' TV years). A "Which build?" box repeats the release notes' guidance.
- **Dev builds** (2.1.0, owner request Nov 2026): a Releases / Dev builds switch, when the bridge has the `litefinDev`
  feature. The dev builds come from [MoazSalem/litefin-dev-builds](https://github.com/MoazSalem/litefin-dev-builds/releases),
  where the author's pipeline makes one release per commit to Litefin's development branch: tag `dev-b<build>-<commit>`,
  files `Litefin-<version>-webOS-<variant>-<commit>.ipk`. They all carry the version being worked on, so the list shows the
  5 newest by build number, with the commit (linked to Litefin's repository) and commit message. Builds whose files aren't
  uploaded yet are skipped. Installing one always confirms first (dev builds aren't tested). `litefin.list` / `litefin.install` take `channel: 'dev'`; the same download rules apply, with
  `github.com/MoazSalem/litefin-dev-builds/releases/download/`.
- **Which build is installed** (2.1.0, `litefin.installed`, owner request: without storing anything): ares-package
  archives a fresh copy of the build, so every file in a Litefin IPK carries one time stamp, the moment of that build
  (each variant a second or so apart). The TV keeps it on install. That holds for index.html; appinfo.json is rewritten by
  the installer, as checked on the owner's TV. The bridge runs `stat -c %Y` on the installed `index.html` and looks for a
  listed release or dev build whose package says the same second. It reads only packages uploaded after that moment
  (within 14 days), and only their first 8 KB (a ranged request, the first data.tar.gz header), cached per file. A build
  compiled by hand matches none: the page says "not a listed build" with its packaged time. On a dev build, a release
  published after it with at least its version, or else a newer dev build, shows as available.

**How.**
- RPCs `litefin.list` (cached 10 minutes; a refresh button asks again) and `litefin.install` (`tag` + `variant` only — the
  browser never sends a URL). The bridge reads `api.github.com/repos/MoazSalem/litefin/releases?per_page=100` itself, so
  the site's CSP needs no new host, and only downloads files listed there whose URL is exactly
  `github.com/MoazSalem/litefin/releases/download/<tag>/<file>` (GitHub's redirect to its file host must be a public
  address, like Homebrew repo downloads).
- Downloads are checked against GitHub's sha256 `digest` when the release has one. On rooted TVs Homebrew Channel
  downloads and installs the file itself (with that checksum); without a digest the bridge downloads it and installs a
  local copy. Otherwise the Dev Mode installer, as for the Homebrew repo (shared `installDownloadable` / `downloadIpk`).
- GitHub's rate limit (60 calls an hour per network) is reported in words; when GitHub can't be reached the last list
  is still shown, marked as from earlier.
- Mock: `tools/mock-tv/src/github.ts` (`startMockGithub`, bridge env `LGDM_LITEFIN_URL`) with a pre-release, a draft,
  more than five releases, a release missing builds, a wrong digest, a build without a digest, an odd `v.1.5.1` tag
  and files hosted elsewhere. Tests: `apps/bridge/src/litefin.test.ts`, `apps/web/e2e/litefin.spec.ts`.

### Splendid repo (2.2.0, owner request Dec 2026) ✅

**Why.** [Splendid](https://github.com/Scoty/Splendid), the owner's launcher, ships one IPK per release
(`uk.scoty.splendid_<version>_arm.ipk`; it installs its players itself on rooted TVs) and a **dev build for every
change to its `main`**: a pre-release tagged `dev-b<run>-<commit>`, the newest 5 kept, all on the version being worked
on, with `**Commit Message:** <subject>` in the notes. Trying a change on a real TV should be one click, like Litefin.

**What.**
- Sidebar **Apps → Splendid repo** (`/apps/splendid`), the same table as Litefin's with one column (one package per
  release), and a **Releases / Dev builds** switch. Releases are Splendid's `v*` tags, pre-releases included (all of
  0.x is); Splendid Player's (`player-v*`) and the server's (`server-v*`) releases and drafts are left out.
- `splendid.list` (`channel?: 'dev'`, one GitHub request for both lists, cached 10 minutes) and `splendid.install`
  (`tag` + `channel` only — never a URL). Only a file named `uk.scoty.splendid_<version>_arm.ipk` whose URL is exactly
  `github.com/Scoty/Splendid/releases/download/<tag>/<file>` counts, and a release's file must carry the tag's
  version. Same downloads and checksums as Litefin (`installDownloadable`); the shared GitHub fetch lives in
  `apps/bridge/src/net/github.ts`.
- `splendid.installed` names the build on the TV from the package's own `build.json` (`channel`, `tag`, `version`,
  `build`, `commit`), read with `cat` from the app folder; every field is checked, unknown ones dropped. Nothing stored.
- Installing over Splendid asks first and says that its settings stay and that, as Home, Splendid's safety net falls
  back to the previous build; dev builds always warn first.
- Bridge feature `splendid` (older bridges: an "Update the bridge" notice). Env `LGDM_SPLENDID_URL` for tests.
- Mock: `tools/mock-tv/src/github.ts` (`MOCK_SPLENDID_RELEASES`: releases, a draft, the player's and server's releases,
  dev builds including one still building and one with HTML in its message, a copy hosted elsewhere); the mock TV keeps
  an installed package's `build.json`. Tests: `apps/bridge/src/splendid.test.ts`, `apps/web/e2e/splendid.spec.ts`.

---

## 9. M9 — Phones (research)

**Status:** skipped in Oct 2026, then done in 2.0 with option 3 below: the bridge runs on a NAS or home server (the
Docker image, LAN mode) and phones and tablets use the page it serves. Elsewhere (lg.scoty.uk, a local page),
`apps/web/src/shell/PhoneNotice.tsx` still tells phone and tablet users that a phone can't run the bridge and points to
Docker. The research notes below are kept for the record.

**The problem.** A phone's browser can open lg.scoty.uk, but it still needs a bridge to speak SSH to the TV, and today
the bridge is a Node program (`npx`) on the same computer as the browser. Phones can't run that normally.

**Options to evaluate** (each with: does it work on Android / iOS, setup effort, security, what it changes in the rules):
1. **Bridge on the phone itself** — Android: Termux (`pkg install nodejs`, then `npx lg-dev-manager-bridge`); the phone's
   Chrome reaches it at `127.0.0.1` like a computer does. iOS: no real equivalent (iSH / a-Shell are limited) — check
   whether Node and the bridge actually run there.
2. **Bridge on the TV** (rooted TVs) — a Homebrew app running the bridge so any device on the network can use it.
   Conflicts with two current decisions (bridge only on 127.0.0.1, no on-TV bridge) and would need a new security design
   (pairing, LAN exposure).
3. **Bridge on a computer, used from the phone over the LAN** — conflicts with "127.0.0.1 only / no LAN mode"; would need
   TLS or a pairing scheme that survives untrusted networks.
4. **SSH in the browser over a tiny relay** — SSH implemented in the page (WebAssembly/JS), with only a dumb
   WebSocket-to-TCP relay somewhere (on the TV for rooted TVs). Moves key handling into the page; check the effort and the
   security impact.
5. **An existing phone app as the transport** (Termius, JuiceSSH, Shortcuts on iOS, Tasker on Android…) — check whether any
   of them can be driven from a web page at all (URL schemes, intents) and whether that could cover more than "open a shell".
6. **Packaging** — e.g. a PWA can't open sockets; a small native wrapper could, but that is the "app" the owner ruled out
   for desktop — note it only for completeness.

**Output.** A short write-up with a recommendation and what it would take, for the owner to choose before any code.
The mobile layout of the site itself already works (all pages are checked at phone width).


---

## 10. Pre-release security review (M10, Oct 2026)

Three independent reviews (bridge network surface, bridge handlers, web app) before v1.0. Fixed:

- **Bridge crashes from outside:** a bad WebSocket frame (too big / invalid UTF-8) or a malformed URL on the
  `--web-root` server ended the process. Both now end only that request; last-resort error logging in the CLI.
- **Bridge hangs:** an IPK with a negative tar size looped forever; SFTP reads of files reporting size 0
  (`/dev/zero` links, FIFOs) ignored the size limit — now chunked, capped, regular files only, with a timeout.
  Long-running channels (logs, console, installs) have their own slots or connection, and queued commands time out.
- **Origins and hosts:** the Vite dev origins are only accepted with `--dev`; `--allow-origin` takes real http(s)
  origins only; HTTP and WebSocket requests must name 127.0.0.1/localhost (DNS rebinding); repo downloads check
  the address at connect time.
- **Limits:** uploads per tab (4, idle ones expire), streams per tab (16), output back-pressure for console commands,
  heartbeat for dead connections, size limits on keys, stdin and commands; rejected-origin warnings are rate-limited.
- **Secrets:** token file and folder created owner-only; stack traces only with `--dev`; the pairing token and the
  renew script's private key are masked on screen.
- **Web:** prototype-key crash in repo descriptions (and an error boundary), backup import applies the same user name
  and host rules as the forms (they could reach the renew script's `ssh` line), CSP `connect-src` limited to the local
  bridge and the pairing address to this computer, frame protection, http(s)-only terminal links, SVG shown as text.
- **CI:** Pages deploys only after CI passes, with deploy permissions on the deploy job only. vitest 4.1.11+.

**DDoS:** the site is static on GitHub Pages (GitHub's CDN), makes no third-party calls from the browser, and has
no backend — there is nothing of ours to overload. Homebrew / GitHub / LG requests come from each user's own bridge,
so rate limits apply per user. The attack surface is each user's local bridge, covered above.

**Known, not fixed for 1.0:** SSH host keys aren't checked (the original app doesn't either) — a device on the same
network that takes over the TV's IP could receive the login. Planned: remember each TV's host key on first use and
warn when it changes. The remaining audit note (esbuild's dev server on Windows, via tsup) is dev-only and unused.

---

## 11. Releasing

Versions: the web app and the bridge are released together with the same number (`apps/web`, `apps/bridge`,
`packages/protocol`, `tools/mock-tv` and the root `package.json`, plus `apps/bridge/src/version.ts` — a test checks
it). The site shows a notice when the connected bridge is older than the newest bridge **published on npm**: the Pages
deploy asks npm (`LGDM_BRIDGE_RELEASE`), because the site deploys from main as soon as CI passes — before the version
bump is tagged and published. It redeploys once after each bridge release (after "Release the bridge app", which finishes after the npm publish),
so the notice appears once the release is out.
Local builds use the code's own version.

1. Bump the versions, update this plan, commit, push; wait for CI and the Pages deploy (the site is live then).
2. Tag both: `git tag -a web-vX.Y.Z` and `git tag -a bridge-vX.Y.Z`, push the tags.
3. `bridge-v*` runs **Publish bridge to npm** (`.github/workflows/release-bridge.yml`): checks the tag against the
   package version, builds, tests and publishes with **npm trusted publishing** (OIDC, no token stored; provenance).
   Setup on npmjs.com → package → Settings → Trusted publisher → GitHub Actions: `Scoty` / `lg-dev-manager` /
   `release-bridge.yml`. npm drops an unused trusted publisher after 48 hours, so add it right before the first tag
   that should use it. npm no longer accepts plain tokens for publishing (only ones that bypass 2FA, being phased out).
   **1.0.0 was published by hand** (the package must exist before a trusted publisher can be added):
   `pnpm build`, then in `apps/bridge`: `pnpm pack`, `npm login --auth-type=web`,
   `npm publish ./lg-dev-manager-bridge-1.0.0.tgz --access public` (approve 2FA in the browser). For a brand-new
   package npm *stages* the version and publishes only a `0.0.0-stage` placeholder (no files to run) until a maintainer
   approves it: `npm stage list lg-dev-manager-bridge`, then `npm stage approve <stage-id>`, or the Staged tab on
   npmjs.com. Test `npx` from outside the repository — inside `apps/bridge` npx finds the local package instead.
   Before publishing, the workflow installs the tarball and runs `src/app.smoke.test.ts` against it (CI does too, on
   Node 22.12 and 24) — 1.0.2 shipped with a build that couldn't start, which the source-level tests didn't see.
4. The package contains `dist/cli.js` (protocol bundled), `web/` (the built site without source maps and `.woff` fonts,
   served as the local page), `LICENSE`, `NOTICE` and the root README with absolute links — all made by
   `apps/bridge/scripts/prepack.mjs` (`apps/bridge/README.md` is generated, not in git).
5. `bridge-v*` also runs **Release the bridge app** (`.github/workflows/release-app.yml`): the standalone app, no
   Node.js needed, built on one runner per target — Windows x64 (`.exe`), macOS arm64 and x64 (`.dmg`), Linux x64 and
   arm64 (`.tar.gz`) — each tested against the mock TVs (`src/app.smoke.test.ts`), then published as the GitHub
   release `LG Dev Manager X.Y.Z` with that version's `CHANGELOG.md` section (so write it before tagging), the
   downloads table and `SHA256SUMS.txt`. Nothing to set up (the workflow's own token). Re-run it for an existing tag
   from Actions → Release the bridge app → Run workflow.
6. **The app** (`apps/bridge/scripts/build-app.mjs`, `pnpm app` for the current OS) is a Node.js single executable
   application: the bridge bundled with esbuild into one CommonJS file (ssh2's and ws's optional native add-ons left
   out — both fall back to JS, as with npm), injected with postject into a copy of the node binary from `.nvmrc`,
   together with the local page, LICENSE, NOTICE and THIRD-PARTY-LICENSES.txt (Node.js + every bundled package) as
   assets (`--license` prints them). macOS builds are ad-hoc signed only and Windows builds unsigned, so the first
   start needs "Open Anyway" / "Run anyway" (the release notes and the dmg's "Read me" say how). Proper signing would
   need an Apple Developer ID (notarization) and a Windows code-signing certificate. The app opens
   https://lg.scoty.uk on start (`--no-open` to skip) and reports `distribution: 'app'` in `system.hello`, so the
   update notice points to the releases page. About 120 MB unpacked (it is mostly Node.js), 40 MB to download.
7. `bridge-v*` also runs **Publish the Docker image** (`.github/workflows/release-docker.yml`, 2.0): builds the
   `Dockerfile` (the packed npm package with its production dependencies on `node:<.nvmrc>-alpine`, built once on the
   runner's platform and copied into the amd64 and arm64 images), tests the amd64 image with
   `apps/bridge/scripts/docker-smoke.mjs` (as compose runs it: host networking, read-only, no capabilities), then pushes
   `ghcr.io/scoty/lg-dev-manager:X.Y.Z`, `X.Y`, `X` and `latest` with provenance and an SBOM. CI's `docker` job runs the
   same build and test on every PR. **One-time:** after the first push, make the package public (GitHub → Packages →
   lg-dev-manager → Package settings → Change visibility). The image sets `LGDM_DISTRIBUTION=docker`,
   `LGDM_STATE_DIR=/data` (the token and the stored TVs, in a volume), `LGDM_LISTEN=0.0.0.0`, `LGDM_STORE=1` and
   `LGDM_PORT=5199`; compose adds `LGDM_PUBLIC_URL`. The image's Node.js is `.nvmrc`'s (build-arg `NODE_VERSION`), and
   `latest` moves only for releases, not prereleases (which go to npm's `next` tag and a GitHub prerelease).
