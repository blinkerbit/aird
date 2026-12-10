// Test helpers for the Search screen: ana signed in, navigation recorded,
// and the screen at an address that follows navigate().
import { configure, render } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';

configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 15_000 });

/** Where the screen navigated, and the hook that moves the rendered screen there. */
export const nav = { to: null as ((url: string) => void) | null, urls: [] as string[] };
export const flags: Record<string, boolean> = {};

export function mockShell(real: typeof ShellApi): typeof ShellApi {
  return {
    ...real,
    navigate: (url: string) => {
      nav.urls.push(url);
      nav.to?.(url);
    },
    useMe: (): Me => ({
      user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false },
      plugins: {},
      flags,
      mail: { primary: 'ana@example.com', shared: [] },
      uiNext: { search: 1 },
      build: 'test',
    }),
  };
}

async function screenModule() {
  const { default: manifest } = await import('./manifest');
  const route = manifest.routes[0];
  if (!route) throw new Error('no route');
  return (await route.load()).default;
}

type Screen = Awaited<ReturnType<typeof screenModule>>;

export async function warmUp(): Promise<void> {
  await screenModule();
}

const queryOf = (url: string) => Object.fromEntries(new URL(url, 'http://aird.test').searchParams);

function Routed({ Screen, initial }: Readonly<{ Screen: Screen; initial: string }>) {
  const [query, setQuery] = useState(() => queryOf(initial));
  nav.to = (url) => setQuery(queryOf(url));
  return <Screen params={{}} query={query} />;
}

/** The screen at `url` (/search?…), with the toast host. */
export async function renderScreen(url: string) {
  const Screen = await screenModule();
  return render(
    <>
      <Routed Screen={Screen} initial={url} />
      <Toaster />
    </>,
  );
}
