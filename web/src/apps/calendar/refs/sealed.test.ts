// Calendar descriptions, end to end (the e2ee flag): the event as stored (and
// guests' invites) never carries a sealed title opened here, only the
// reference and its link; plain titles are written out as before.
import { describe, expect, it, vi } from 'vitest';
import type { RefToken, ResolvedRef } from '@contracts/refs';

const SEALED = `e2e1.1.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const answers: ResolvedRef[] = [
  { kind: 'list', name: 'groceries', state: 'ok', canOpen: true, title: 'Groceries' },
  { kind: 'list', name: 'secret', state: 'ok', canOpen: true, title: SEALED, space: 'list:L1', field: 'title' },
];

vi.mock('@shell', async (importOriginal) => (await import('../fixtures')).mockShell(await importOriginal()));
vi.mock('@lib/refs/resolve', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveNow: (tokens: readonly RefToken[]) => Promise.resolve(tokens.map((token) => answers.find((item) => item.name === token.name)).filter(Boolean)),
}));

describe('a description as stored', () => {
  it('writes a sealed title out as its reference only, a plain one with its title', async () => {
    const { linkedText } = await import('./editor');
    const text = await linkedText('Bring $$groceries and $$secret');
    const origin = globalThis.location.origin;
    expect(text).toContain(`Groceries (list) <${origin}/r/list/groceries>`);
    expect(text).toContain(`$$secret <${origin}/r/list/secret>`);
    expect(text).not.toContain('e2e1.');
  });
});
