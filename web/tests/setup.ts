// Shared test setup: an in-memory IndexedDB (happy-dom has none) and DOM
// cleanup after each test.
import 'fake-indexeddb/auto';
import { cleanup } from '@testing-library/preact';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
});
