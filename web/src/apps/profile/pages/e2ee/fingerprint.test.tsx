// The served build's fingerprint on Profile → Security (scripts/build-web.mjs writes it,
// scripts/verify-build.mjs checks it from outside).
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { useBuildFingerprint } from '.';

vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));

function Shown() {
  const value = useBuildFingerprint();
  return <p data-testid="value">{value === undefined ? 'loading' : String(value)}</p>;
}

let manifest: unknown = null;
let status = 200;
const asked: unknown[] = [];

beforeEach(() => {
  asked.length = 0;
  const { server } = startTestEngine();
  server.route('GET', '/static/app/manifest.json', (request) => {
    asked.push(request);
    if (status !== 200) throw new Error('the server is down');
    return manifest;
  });
});

afterEach(() => {
  cleanup();
  stopEngine();
});

function serve(body: unknown, ok = true) {
  manifest = body;
  status = ok ? 200 : 404;
}

describe('useBuildFingerprint', () => {
  it('reads the fingerprint from the served manifest, without caching', async () => {
    const hex = 'ab12'.repeat(16);
    serve({ build: 'x', fingerprint: hex });
    render(<Shown />);
    await waitFor(() => expect(screen.getByTestId('value').textContent).toBe(hex));
    expect(asked).toHaveLength(1);
  });

  it('gives null for a build without one, a malformed one, or a failed read', async () => {
    for (const setup of [() => serve({ build: 'x' }), () => serve({ fingerprint: '<b>no</b>' }), () => serve(null, false)]) {
      setup();
      render(<Shown />);
      await waitFor(() => expect(screen.getByTestId('value').textContent).toBe('null'));
      cleanup();
    }
  });
});
