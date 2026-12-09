// Shared test setup: an in-memory IndexedDB (happy-dom has none), the English
// catalogs (so tests find controls by their real names), and DOM cleanup.
import 'fake-indexeddb/auto';
import { cleanup } from '@testing-library/preact';
import { afterEach } from 'vitest';
import { setLanguage } from '@lib/i18n';

await setLanguage('en');

afterEach(() => {
  cleanup();
});
