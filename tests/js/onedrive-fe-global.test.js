// chat-key-backup.js and the profile page reach the OneDrive helpers through
// globalThis.AirdOneDriveFe. Every helper they call must be on it: a missing
// one fails quietly (the key backup button said "OneDrive browser backup is
// not available"; the profile's sign-in method never saved).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function helpersCalled(file) {
  const text = readFileSync(path.join(root, file), 'utf8');
  return [...new Set([...text.matchAll(/\bOD\??\.(\w+)/g)].map((match) => match[1]))].sort();
}

describe('AirdOneDriveFe', () => {
  beforeAll(async () => {
    await import('/static/js/onedrive-fe/index.js');
  });

  it.each(['aird/static/js/chat-key-backup.js', 'aird/templates/profile.html'])('has every helper %s calls', (file) => {
    const called = helpersCalled(file);
    expect(called.length).toBeGreaterThan(5);
    expect(called.filter((name) => typeof globalThis.AirdOneDriveFe?.[name] !== 'function')).toEqual([]);
  });

  it('saves the sign-in method the profile page picks', () => {
    const od = globalThis.AirdOneDriveFe;
    od.setAuthMode('device');
    expect(od.getAuthMode()).toBe('device');
    od.setAuthMode('redirect');
    expect(od.getAuthMode()).toBe('redirect');
  });
});
