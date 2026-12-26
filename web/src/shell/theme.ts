// The colour theme, shared with the old UI through the aird_theme cookie (the
// server and the early script in the page head read it before first paint).
import { signal } from '@preact/signals';
import { THEMES } from '@kit/tokens';
import type { ThemeId } from '@kit/tokens';
import { readCookie, writeCookie } from '@lib/storage';

const COOKIE = 'aird_theme';

function isTheme(id: string | null | undefined): id is ThemeId {
  return THEMES.some((theme) => theme.id === id);
}

function initial(): ThemeId {
  const shown = document.documentElement.dataset.theme;
  if (isTheme(shown)) return shown;
  const saved = readCookie(COOKIE);
  if (isTheme(saved)) return saved;
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export const theme = signal<ThemeId>(typeof document === 'undefined' ? 'light' : initial());

/* The lens engine of the Optic themes loads only when one of them is chosen. */
let lensWanted = false;
let stopLens: (() => void) | null = null;

function syncLens(id: ThemeId): void {
  lensWanted = id === 'optic' || id === 'opticdark';
  if (!lensWanted) {
    stopLens?.();
    stopLens = null;
    return;
  }
  void import('./optic').then(
    (optic) => {
      if (lensWanted && !stopLens) stopLens = optic.startOptic();
    },
    () => undefined, // Offline, or a newer build: the glass stays, without the lens.
  );
}

if (typeof document !== 'undefined') syncLens(theme.value);

function apply(id: ThemeId): void {
  const root = document.documentElement;
  root.dataset.theme = id;
  root.style.colorScheme = THEMES.find((one) => one.id === id)?.dark ? 'dark' : 'light';
  // The early script set the old theme's colour to avoid a flash; follow the new one.
  root.style.backgroundColor = 'var(--color-base-100)';
  syncLens(id);
}

export function setTheme(id: ThemeId): void {
  writeCookie(COOKIE, id);
  apply(id);
  theme.value = id;
}
