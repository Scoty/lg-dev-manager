import { Link, useLocation } from 'react-router-dom';
import { Fragment, useEffect, useState } from 'react';
import { Icon } from './icons';
import { crumbsFor } from './nav';
import { useNav } from './useNav';
import { getMode, getTheme, setMode, THEME_EVENT, type ThemeMode } from '../lib/theme';
import { Dropdown } from '../components/Dropdown';
import { useBridge } from '../bridge/BridgeProvider';

function BridgePill() {
  const { status } = useBridge();
  const map = {
    unpaired: { cls: '', text: 'Bridge not set up' },
    connecting: { cls: ' is-connecting', text: 'Connecting…' },
    connected: { cls: ' is-connected', text: 'Bridge connected' },
    error: { cls: ' is-error', text: 'Bridge offline' },
  } as const;
  const { cls } = map[status.state];
  const text = status.state === 'connected' && status.lan ? 'Bridge on your network' : map[status.state].text;
  // While the provider retries in the background, the dot pulses; the text stays put (no flicker on each attempt).
  const retrying = status.state === 'error' && status.retrying;
  return (
    <Link
      to="/bridge"
      className={`bridge-pill${cls}${retrying ? ' is-retrying' : ''}`}
      title={status.state === 'error' ? `${status.message}${retrying ? ' Reconnecting automatically…' : ''}` : text}
    >
      <span className="dot" aria-hidden="true" />
      <span>{text}</span>
    </Link>
  );
}

const MODES: { mode: ThemeMode; label: string }[] = [
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' },
  { mode: 'system', label: 'Match the system' },
];

function ThemeMenu() {
  const [, refresh] = useState(0);
  useEffect(() => {
    const on = () => refresh((n) => n + 1);
    window.addEventListener(THEME_EVENT, on);
    return () => window.removeEventListener(THEME_EVENT, on);
  }, []);
  const theme = getTheme();
  const mode = getMode();
  const auto = mode === 'system';
  return (
    <Dropdown
      label="Theme"
      menuClassName="theme-menu"
      trigger={(p) => (
        <button {...p} type="button" className={`icon-btn theme-btn${auto ? ' is-auto' : ''}`} aria-label="Theme" title="Theme" onClick={p.toggle}>
          <Icon name={theme === 'dark' ? 'moon' : 'sun'} strokeWidth={1.8} />
          {auto && <span className="theme-auto-dot" aria-hidden="true" />}
        </button>
      )}
    >
      {(close) => (
        <>
          {MODES.map((m) => (
            <button
              key={m.mode}
              type="button"
              role="menuitemradio"
              aria-checked={mode === m.mode}
              className={`dd-menu-item${mode === m.mode ? ' is-active' : ''}`}
              onClick={() => {
                setMode(m.mode);
                close();
              }}
            >
              <span className="more-filters-check" aria-hidden="true">
                {mode === m.mode && <Icon name="check" strokeWidth={2.2} />}
              </span>
              <span className="theme-menu-text">
                {m.label}
                {m.mode === 'system' && <span className="theme-menu-hint">Switches with your system, e.g. dark at sunset.</span>}
              </span>
            </button>
          ))}
        </>
      )}
    </Dropdown>
  );
}

export function Topbar({ onOpenDrawer, onOpenPalette }: { onOpenDrawer: () => void; onOpenPalette: () => void }) {
  const { pathname } = useLocation();
  const nav = useNav();
  const crumbs = crumbsFor(pathname, nav);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  return (
    <header className="d-topbar">
      <div className="crumbs">
        <button className="hamburger" onClick={onOpenDrawer} aria-label="Open navigation">
          <Icon name="menu" strokeWidth={2} />
        </button>
        {crumbs.map((c, i) => (
          <Fragment key={i}>
            {i > 0 && <Icon name="chevRight" className="sep" strokeWidth={2} />}
            <span className={i === crumbs.length - 1 ? 'current' : undefined}>{c}</span>
          </Fragment>
        ))}
      </div>
      <div className="topbar-actions">
        <button className="cmd" onClick={onOpenPalette}>
          <Icon name="search" />
          <span>Search...</span>
          <kbd className="kbd">{isMac ? '⌘K' : 'Ctrl K'}</kbd>
        </button>
        <BridgePill />
        <ThemeMenu />
      </div>
    </header>
  );
}
