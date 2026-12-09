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

function apply(id: ThemeId): void {
  const root = document.documentElement;
  root.dataset.theme = id;
  root.style.colorScheme = THEMES.find((one) => one.id === id)?.dark ? 'dark' : 'light';
  // The early script set the old theme's colour to avoid a flash; follow the new one.
  root.style.backgroundColor = 'var(--color-base-100)';
}

export function setTheme(id: ThemeId): void {
  writeCookie(COOKIE, id);
  apply(id);
  theme.value = id;
}
