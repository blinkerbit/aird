// Shared test setup: an in-memory IndexedDB (happy-dom has none), the English
// catalogs (so tests find controls by their real names), DOM cleanup, and
// waits long enough for a busy server.
import 'fake-indexeddb/auto';
import { cleanup, configure } from '@testing-library/preact';
import { afterEach, vi } from 'vitest';
import { lazySpaces, loadStrings, setLanguage } from '@lib/i18n';

await setLanguage('en');
// Lazy catalogs (lib/i18n LAZY, guest pages' public-*) too, so every test sees every string.
await loadStrings(...lazySpaces());

// Tests run niced on a server shared with production, so under load a screen
// can take seconds to appear. findBy*, waitFor and vi.waitFor give up after 1 s
// by default; give them 4 s (a test that passes waits no longer than before).
const WAIT_MS = 4000;
configure({ asyncUtilTimeout: WAIT_MS });
const waitFor = vi.waitFor.bind(vi);
vi.waitFor = ((callback: Parameters<typeof waitFor>[0], options?: Parameters<typeof waitFor>[1]) =>
  waitFor(callback, typeof options === 'number' ? options : { timeout: WAIT_MS, ...options })) as typeof vi.waitFor;

afterEach(() => {
  cleanup();
});
