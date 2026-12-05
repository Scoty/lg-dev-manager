/**
 * Light or dark: chosen by hand, or the system's setting, followed live (an OS that turns dark at sunset takes the
 * site with it, even while the page is open). The choice is kept per browser in localStorage (`lgdm-theme`: light |
 * dark | system; missing = system). public/theme-init.js applies it before the first paint.
 */
export type Theme = 'light' | 'dark';
export type ThemeMode = Theme | 'system';

const KEY = 'lgdm-theme';
/** Fired on window whenever the applied theme or the mode changes. */
export const THEME_EVENT = 'lgdm-theme';

let memoryMode: ThemeMode | null = null;

export function getMode(): ThemeMode {
  let v: string | null = null;
  try {
    v = localStorage.getItem(KEY);
  } catch {
    /* storage unavailable */
  }
  v ??= memoryMode;
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function getTheme(): Theme {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

const systemDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;

function apply() {
  const mode = getMode();
  const theme: Theme = mode === 'system' ? (systemDark() ? 'dark' : 'light') : mode;
  if (getTheme() !== theme) document.documentElement.setAttribute('data-theme', theme);
  window.dispatchEvent(new Event(THEME_EVENT));
}

export function setMode(mode: ThemeMode): void {
  memoryMode = mode;
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* storage unavailable: the choice lasts until the page is closed */
  }
  apply();
}

/** Pick light or dark by hand. */
export function setTheme(theme: Theme): void {
  setMode(theme);
}

/** The opposite of what's shown, chosen by hand (the command palette). */
export function toggleTheme(): Theme {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark';
  setMode(next);
  return next;
}

let started = false;
/** Follow the system's setting as it changes (and a choice made in another tab). Call once at start. */
export function startThemeWatch(): void {
  if (started) return;
  started = true;
  apply();
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => getMode() === 'system' && apply());
  window.addEventListener('storage', (e) => e.key === KEY && apply());
}
