import { z } from 'zod';

/**
 * The webOS Homebrew repository (repo.webosbrew.org/api). Shapes follow AppsRepoService / RepositoryItem /
 * PackageManifest in dev-manager-desktop (src/app/core/services/apps-repo.service.ts). The bridge fetches and
 * cleans these up (unknown fields dropped, URLs limited to http/https) before sending them to the UI.
 */
export const DEFAULT_REPO_URL = 'https://repo.webosbrew.org/api';

/**
 * A custom (unofficial) repository: the address of its index, as Homebrew Channel's "Add repository" takes it — usually
 * an `apps.json` or `repo.json` (e.g. https://repo.webosbrew.org/api/non-free/apps.json), but any address that answers
 * with the index works there (a pastebin "raw" page, a file without an extension), so any path is allowed. Saved in
 * the browser; `repo.check` turns what the user typed into this form (redirects such as short links already
 * followed). https only — the bridge also refuses hosts on the local network.
 */
export const CustomRepoUrl = z
  .string()
  .max(2048)
  .refine((u) => {
    try {
      const p = new URL(u);
      // http is let through here only for the test rig (LGDM_TEST_ALLOW_LOCAL_REPOS); the bridge refuses it otherwise.
      return (p.protocol === 'https:' || p.protocol === 'http:') && !p.username && !p.password && !p.hash;
    } catch {
      return false;
    }
  }, 'Not an https address of a repository');

/** An absolute http(s) URL — never `javascript:` or `data:`, since the UI uses these as links and images. */
export const WebUrl = z
  .string()
  .max(2048)
  .refine((u) => {
    try {
      const p = new URL(u).protocol;
      return p === 'https:' || p === 'http:';
    } catch {
      return false;
    }
  }, 'Not an http(s) URL');

export const RepoManifest = z.object({
  id: z.string(),
  version: z.string(),
  type: z.string().optional(),
  title: z.string().optional(),
  appDescription: z.string().optional(),
  sourceUrl: WebUrl.optional(),
  /** `'optional'`: works without root, does more with it. */
  rootRequired: z.union([z.boolean(), z.literal('optional')]).optional(),
  ipkUrl: WebUrl,
  ipkHash: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/i) }).optional(),
  ipkSize: z.number().nonnegative().optional(),
});
export type RepoManifest = z.infer<typeof RepoManifest>;

export const RepoScreenshot = z.object({
  url: WebUrl,
  caption: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});

export const RepoPackage = z.object({
  id: z.string(),
  title: z.string(),
  iconUri: WebUrl.optional(),
  detailIconUri: WebUrl.optional(),
  shortDescription: z.string().optional(),
  featured: z.boolean().optional(),
  manifest: RepoManifest.optional(),
  manifestBeta: RepoManifest.optional(),
  /** `webosRelease` is a semver range (">=5.0"); `deviceSoC` lists SoCs, `!soc` excludes one. */
  requirements: z
    .object({
      webosRelease: z.string().optional(),
      deviceSoC: z.array(z.string()).optional(),
    })
    .optional(),
  screenshots: z.array(RepoScreenshot).optional(),
  /** The full description (HTML) is available through `repo.description`. */
  hasDescription: z.boolean(),
});
export type RepoPackage = z.infer<typeof RepoPackage>;

export const RepoErrorCodes = {
  Unreachable: 'repo_unreachable',
  BadResponse: 'repo_bad_response',
  NotFound: 'repo_not_found',
  NoManifest: 'repo_no_manifest',
  DownloadFailed: 'download_failed',
  /** `repo.check`: the address answers, but not with a webOS Homebrew repository. */
  NotARepo: 'repo_not_a_repo',
  /** A custom repository address that isn't allowed (not https, or on the local network). */
  BadRepoUrl: 'repo_bad_url',
  /**
   * An install from a custom repository that the bridge won't do: Homebrew Channel itself (only from the official
   * repository), or an IPK that installs a different app than the entry says.
   */
  Refused: 'repo_refused',
  /**
   * `apps.installFromRepo` from a custom repository: the IPK also installs other apps of the same publisher (one
   * package with several apps, all in the id's namespace). `detail` lists their ids, comma-separated; the call is
   * repeated with them in `alsoInstall` once the user agrees (2.0.1).
   */
  AlsoInstalls: 'repo_also_installs',
} as const;

/** Features a bridge supports beyond the protocol version, reported in `system.hello`. */
export const BridgeFeatures = {
  CustomRepos: 'customRepos',
  /** 2.0: the bridge stores the TVs, custom repositories and screenshots (store.* methods, `{ stored: id }` targets). */
  ServerStore: 'serverStore',
  /** 2.1.0: Litefin's dev builds (`channel: 'dev'` on litefin.list / litefin.install) and litefin.installed. */
  LitefinDev: 'litefinDev',
  /** 2.2.0: the Splendid page (splendid.list, splendid.install, splendid.installed). */
  Splendid: 'splendid',
} as const;
