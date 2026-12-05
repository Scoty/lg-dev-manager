import { z } from 'zod';

/**
 * Splendid (2.2.0, feature `splendid`): the Splendid launcher's releases and dev builds, straight from its GitHub
 * releases (https://github.com/Scoty/Splendid/releases). Releases are the `v<version>` tags (0.x ones are
 * pre-releases); every change to Splendid's main branch is also published as a dev build, tagged
 * `dev-b<run>-<commit>`, all on the version being worked on. Each has one package, `uk.scoty.splendid_<version>_arm.ipk`.
 * Splendid installs its players (Splendid Player, the web player) itself, so this page only installs the launcher.
 */

/** Splendid's webOS app id. */
export const SPLENDID_APP_ID = 'uk.scoty.splendid';
export const SPLENDID_RELEASES_PAGE = 'https://github.com/Scoty/Splendid/releases';
/** Where a dev build's commit is shown. */
export const SPLENDID_COMMIT_PAGE = 'https://github.com/Scoty/Splendid/commit/';
/** Releases and dev builds listed (newest first). Splendid keeps its five newest dev builds. */
export const SPLENDID_RELEASE_COUNT = 5;
export const SPLENDID_DEV_BUILD_COUNT = 5;

/** Which list: releases, or dev builds. */
export const SplendidChannel = z.enum(['stable', 'dev']);
export type SplendidChannel = z.infer<typeof SplendidChannel>;

export const SplendidRelease = z.object({
  tag: z.string(),
  /** The version the installed app reports. */
  version: z.string(),
  title: z.string(),
  publishedAt: z.string(),
  /** A GitHub pre-release (every 0.x release is one). */
  prerelease: z.boolean(),
  /** The package: file name, size, and GitHub's SHA-256 when it has one. */
  asset: z.object({ name: z.string(), size: z.number(), sha256: z.string().optional() }),
  /** Dev builds only: the CI run number, the source commit (short hash) and its message (plain text). */
  build: z.object({ number: z.number().int().nonnegative(), commit: z.string(), message: z.string().optional() }).optional(),
});
export type SplendidRelease = z.infer<typeof SplendidRelease>;

/**
 * Which build is on the TV (`splendid.installed`): Splendid's package carries `build.json`, which says whether it is a
 * release, a dev build or a local build, and its tag, run number and commit. Empty when Splendid isn't installed (or
 * is a build from before build.json).
 */
export const SplendidInstalled = z.object({
  channel: z.enum(['release', 'dev', 'local']).optional(),
  tag: z.string().optional(),
  version: z.string().optional(),
  build: z.number().int().nonnegative().optional(),
  commit: z.string().optional(),
});
export type SplendidInstalled = z.infer<typeof SplendidInstalled>;

export const SplendidErrorCodes = {
  Unreachable: 'splendid_unreachable',
  BadResponse: 'splendid_bad_response',
  NotFound: 'splendid_not_found',
  RateLimited: 'splendid_rate_limited',
} as const;
