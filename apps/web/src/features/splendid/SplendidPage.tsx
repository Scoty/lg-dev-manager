import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BridgeFeatures,
  SPLENDID_APP_ID,
  SPLENDID_COMMIT_PAGE,
  SPLENDID_RELEASES_PAGE,
  type SplendidChannel,
  type SplendidRelease,
} from '@lgdm/protocol';
import { TvName } from '../../components/TvName';
import { PageHeader } from '../../components/PageHeader';
import { NeedsDevice } from '../../components/NeedsDevice';
import { ErrorAlert, describeError } from '../../components/ErrorAlert';
import { Alert } from '../../components/Alert';
import { useFeedback } from '../../components/Feedback';
import { Icon } from '../../shell/icons';
import { useRpc } from '../../bridge/useRpc';
import { useDevices } from '../../devices/useDevices';
import { toTarget, type SavedDevice } from '../../devices/store';
import { useAppOperations } from '../apps/operations';
import { useInstalledApps } from '../apps/queries';
import { count, fmtBytes } from '../../lib/format';
import { useBridgeFeature } from '../../bridge/BridgeProvider';
import { compareVersions } from '../litefin/variants';

const KEY = ['splendid-releases'];
/** Splendid's README: how to install its players on a TV without root. */
const SPLENDID_README = 'https://github.com/Scoty/Splendid#readme';

/**
 * Splendid repo (2.2.0, bridge feature `splendid`): the Splendid launcher's releases and its dev builds — one per
 * change to Splendid's main branch, all on the version being worked on, so they're told apart by build number and
 * commit — installable straight onto the TV. Splendid installs its players itself.
 */
export function SplendidPage() {
  const { active } = useDevices();
  const supported = useBridgeFeature(BridgeFeatures.Splendid);
  return (
    <>
      <PageHeader
        eyebrow="Apps"
        title="Splendid"
        accent="repo"
        sub={
          <>
            Releases and dev builds of <b>Splendid</b> (a fast launcher that can replace LG’s Home), straight from{' '}
            <a href={SPLENDID_RELEASES_PAGE} target="_blank" rel="noopener noreferrer">
              its GitHub releases
            </a>
            . Dev builds are made for every change. On a rooted TV, Splendid installs its players itself.
          </>
        }
      />
      {supported === false ? (
        <div className="page-notice">
          <Alert kind="warning" title="Update the bridge">
            Installing Splendid from here needs bridge 2.2.0 or newer. <Link to="/bridge">How to update</Link>
          </Alert>
        </div>
      ) : (
        <div className="grid">
          <NeedsDevice device={active}>{active && <Builds key={active.id} device={active} />}</NeedsDevice>
        </div>
      )}
    </>
  );
}

function Builds({ device }: { device: SavedDevice }) {
  const { ready, call } = useRpc();
  const { confirm, toast } = useFeedback();
  const qc = useQueryClient();
  const supported = !!useBridgeFeature(BridgeFeatures.Splendid);
  const [channel, setChannel] = useState<SplendidChannel>('stable');
  const dev = channel === 'dev';
  // Both lists (one request to GitHub on the bridge): the status line compares what's installed with either.
  const listOf = (c: SplendidChannel) => ({
    queryKey: [...KEY, c],
    queryFn: () => call('splendid.list', c === 'dev' ? { channel: c } : {}, 60_000),
    enabled: ready && supported,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const stableList = useQuery(listOf('stable'));
  const devList = useQuery(listOf('dev'));
  const list = dev ? devList : stableList;
  const apps = useInstalledApps(device);
  const ops = useAppOperations(device, apps.data);
  const [refreshing, setRefreshing] = useState(false);

  const releases = useMemo(() => list.data?.releases ?? [], [list.data]);
  const installed = apps.data?.find((a) => a.id === SPLENDID_APP_ID);
  // Which build: Splendid's package says (build.json), so many dev builds on one version are told apart.
  const which = useQuery({
    queryKey: ['splendid-installed', device.id, installed?.version],
    queryFn: () => call('splendid.installed', { device: toTarget(device) }, 60_000),
    enabled: ready && supported && !!installed,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const build = which.data;
  const onTv = (r: SplendidRelease) => (build?.tag ? r.tag === build.tag : !r.build && !!installed?.version && compareVersions(installed.version, r.version) === 0);

  // What's newer than the installed build: after a dev build, a release with at least its version published after it,
  // or a later dev build; after a release, a release with a higher version.
  const newer = useMemo((): { kind: 'release' | 'dev'; release: SplendidRelease } | null => {
    const version = installed?.version;
    if (!version) return null;
    const latestRelease = stableList.data?.releases[0];
    if (build?.channel === 'dev' && build.build !== undefined) {
      const mine = devList.data?.releases.find((r) => r.tag === build.tag);
      const release = mine && stableList.data?.releases.find((r) => Date.parse(r.publishedAt) > Date.parse(mine.publishedAt) && compareVersions(r.version, version) >= 0);
      if (release) return { kind: 'release', release };
      const latestDev = devList.data?.releases[0];
      return latestDev?.build && latestDev.build.number > build.build ? { kind: 'dev', release: latestDev } : null;
    }
    return latestRelease && compareVersions(latestRelease.version, version) > 0 ? { kind: 'release', release: latestRelease } : null;
  }, [installed?.version, build, stableList.data, devList.data]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      qc.setQueryData([...KEY, channel], await call('splendid.list', { ...(dev ? { channel } : {}), refresh: true }, 60_000));
      qc.invalidateQueries({ queryKey: KEY });
      apps.refetch();
      qc.invalidateQueries({ queryKey: ['splendid-installed', device.id] });
    } catch (e) {
      toast({ kind: 'danger', title: 'Couldn’t refresh the builds', text: describeError(e).message });
    } finally {
      setRefreshing(false);
    }
  };

  const install = async (release: SplendidRelease) => {
    const label = release.build ? `Splendid dev build #${release.build.number}` : `Splendid ${release.version}`;
    const devNote = release.build && (
      <p>
        Dev builds aren’t tested releases: a new one is made for every change to Splendid, so it gets fixes and features first but can be broken. To go back,
        install a release.
      </p>
    );
    const homeNote = (
      <p>
        If Splendid is this TV’s Home, it starts again on the new build, and Splendid’s safety net goes back to the build before if the new one keeps failing.
      </p>
    );
    if (!apps.data) {
      const ok = await confirm({
        title: `Install ${label}?`,
        message: (
          <>
            <p>The apps on {device.name} couldn’t be read, so it isn’t known whether Splendid is installed. If it is, this replaces it.</p>
            {devNote}
          </>
        ),
        confirmText: 'Install',
      });
      if (!ok) return;
    } else if (installed) {
      const older = !release.build && installed.version && compareVersions(release.version, installed.version) < 0;
      const ok = await confirm({
        title: `Replace Splendid on ${device.name}?`,
        message: (
          <>
            <p>
              Splendid {installed.version ? <b>v{installed.version}</b> : null} is installed. Installing <b>{label}</b> replaces it; its settings stay.
            </p>
            {older && <p>This is an older version than the one installed.</p>}
            {devNote}
            {homeNote}
          </>
        ),
        confirmText: 'Install',
      });
      if (!ok) return;
    } else if (release.build) {
      const ok = await confirm({ title: `Install ${label}?`, message: devNote, confirmText: 'Install' });
      if (!ok) return;
    }
    await ops.installSplendid(release.tag, label, channel);
    qc.invalidateQueries({ queryKey: ['splendid-installed', device.id] });
  };

  const installedText = () => {
    if (!installed) return <>Splendid isn’t installed on <TvName device={device} /></>;
    if (build?.channel === 'dev' && build.build !== undefined)
      return (
        <>
          Splendid <b className="mono">dev build #{build.build}</b> (v{installed.version}) is installed on <TvName device={device} />
        </>
      );
    return (
      <>
        Splendid <b className="mono">v{installed.version}</b> is installed on <TvName device={device} />
        {build?.channel === 'local' && <span className="muted"> · a build made by hand</span>}
      </>
    );
  };

  return (
    <section className="card col-12">
      <div className="data-toolbar">
        <div className="data-toolbar-left litefin-status">
          <span className="device-av">
            <Icon name="tv" />
          </span>
          <span>
            {apps.isLoading ? <span className="muted">Checking {device.name}…</span> : installedText()}
            {newer &&
              (newer.kind === 'dev' ? (
                <span className="badge warning litefin-badge">Dev build #{newer.release.build?.number} available</span>
              ) : (
                <span className="badge warning litefin-badge">
                  {build?.channel === 'dev' ? `Release v${newer.release.version} available` : `v${newer.release.version} available`}
                </span>
              ))}
          </span>
        </div>
        <div className="data-toolbar-right">
          <div className="tabs pills" role="group" aria-label="Show">
            {(['stable', 'dev'] as const).map((c) => (
              <button key={c} type="button" className={`tab${channel === c ? ' is-active' : ''}`} aria-pressed={channel === c} onClick={() => setChannel(c)}>
                {c === 'dev' ? 'Dev builds' : 'Releases'}
              </button>
            ))}
          </div>
          {list.data && <span className="muted count-label">{dev ? count(releases.length, 'dev build') : count(releases.length, 'release')}</span>}
          <a className="btn btn--ghost btn--sm" href={SPLENDID_RELEASES_PAGE} target="_blank" rel="noopener noreferrer">
            <Icon name="github" /> GitHub
          </a>
          <button type="button" className="btn btn--icon btn--ghost" onClick={refresh} disabled={!ready || refreshing} aria-label="Refresh" title="Check GitHub again">
            {refreshing ? <span className="spinner sm" /> : <Icon name="refresh" />}
          </button>
        </div>
      </div>

      {dev && (
        <div className="page-notice">
          <Alert kind="warning" title="Dev builds are untested">
            A new build is made for every change to Splendid: fixes and features arrive here first, but a build can be broken. They all carry the version being
            worked on, so the build number and commit tell them apart. To go back, install a release.
          </Alert>
        </div>
      )}
      {list.data?.stale && (
        <Alert kind="warning" title="Showing the list from earlier">
          {list.data.stale}
        </Alert>
      )}
      {list.error ? (
        <ErrorAlert
          error={list.error}
          title={dev ? 'Couldn’t load Splendid’s dev builds' : 'Couldn’t load Splendid’s releases'}
          action={
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => list.refetch()}>
              Retry
            </button>
          }
        />
      ) : !list.data ? (
        <div className="empty-state">
          <span className="spinner" />
          <p>{dev ? 'Reading Splendid’s dev builds from GitHub…' : 'Reading Splendid’s releases from GitHub…'}</p>
        </div>
      ) : !releases.length ? (
        <div className="empty-state">
          <h3>{dev ? 'No dev builds yet' : 'No releases yet'}</h3>
          <p>
            {dev
              ? 'GitHub lists no Splendid dev build with a package right now. The newest may still be building.'
              : 'GitHub lists no Splendid release with a package right now. Try the dev builds.'}
          </p>
        </div>
      ) : (
        <div className="table-scroll">
          <table className="data-table litefin-table">
            <thead>
              <tr>
                <th scope="col">{dev ? 'Build' : 'Release'}</th>
                <th scope="col">
                  <span className="litefin-variant">Package</span>
                  <span className="litefin-variant-sub">webOS 6 or newer · as Home: webOS 10+, rooted</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {releases.map((r, i) => {
                const here = onTv(r);
                const when = r.publishedAt ? new Date(r.publishedAt).toLocaleString(undefined, r.build ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }) : '';
                const label = r.build ? `Install Splendid dev build ${r.build.number}` : `Install Splendid ${r.version}`;
                return (
                  <tr key={r.tag}>
                    <th scope="row" className="litefin-release">
                      {r.build ? (
                        <>
                          <span className="litefin-version mono">#{r.build.number}</span>
                          <span className="muted mono litefin-build-version"> v{r.version}</span>
                        </>
                      ) : (
                        <span className="litefin-version mono">v{r.version}</span>
                      )}
                      {i === 0 && <span className="badge info litefin-badge">Latest</span>}
                      {!r.build && r.prerelease && <span className="badge secondary litefin-badge">Pre-release</span>}
                      {here && <span className="badge success litefin-badge">Installed</span>}
                      {r.build?.message && (
                        <span className="litefin-commit-message" title={r.build.message}>
                          {r.build.message}
                        </span>
                      )}
                      <span className="litefin-date muted">
                        {when} ·{' '}
                        {r.build && /^[0-9a-f]{7,40}$/.test(r.build.commit) && (
                          <>
                            <a className="mono" href={`${SPLENDID_COMMIT_PAGE}${r.build.commit}`} target="_blank" rel="noopener noreferrer" title="The commit it was built from">
                              {r.build.commit}
                            </a>{' '}
                            ·{' '}
                          </>
                        )}
                        <a href={`${SPLENDID_RELEASES_PAGE}/tag/${encodeURIComponent(r.tag)}`} target="_blank" rel="noopener noreferrer">
                          Notes
                        </a>
                      </span>
                    </th>
                    <td>
                      <div className="litefin-cell">
                        <button
                          type="button"
                          className={`btn btn--sm ${i === 0 ? 'btn--primary' : 'btn--ghost'}`}
                          onClick={() => install(r)}
                          disabled={!ready || ops.busy || apps.isLoading}
                          aria-label={label}
                          title={r.asset.name}
                        >
                          <Icon name="download" /> Install
                        </button>
                        <span className="muted litefin-size">{r.asset.size ? fmtBytes(r.asset.size) : ''}</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {list.data && releases.length > 0 && (
        <div className="litefin-help">
          <b>After installing</b>
          <p>
            Open Splendid from the TV’s apps. To make it the TV’s Home, use Splendid’s Settings › System › Splendid as Home (it needs a rooted TV with webOS 10 or
            newer). Holding Home for 1.5 seconds opens LG’s Home for a moment, and pressing Home 5 times within 3 seconds brings it back if Splendid won’t start.
          </p>
          <p>
            On a rooted TV, Splendid installs Splendid Player and the web player itself when they’re needed (Settings › System › Add-ons › Players). Without root,
            install them from Splendid’s repository, as{' '}
            <a href={SPLENDID_README} target="_blank" rel="noopener noreferrer">
              its README
            </a>{' '}
            explains.
          </p>
        </div>
      )}
      {ops.dialog}
    </section>
  );
}
