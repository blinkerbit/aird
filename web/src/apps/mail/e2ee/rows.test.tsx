// "🔒 Encrypted" in the list: rows without a preview but with files are
// checked in one batch; only PGP/MIME ones say so; nothing with the flag off.
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({ flag: true, calls: [] as unknown[] }));

vi.mock('./lib', () => ({ e2eeFlag: () => world.flag }));
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    jmap: (calls: readonly [string, { ids: string[] }][]) => {
      world.calls.push(calls[0]![1].ids);
      return Promise.resolve([
        {
          list: [
            { id: 'sealed', attachments: [{ type: 'application/pgp-encrypted' }, { type: 'application/octet-stream' }] },
            { id: 'plain', attachments: [{ type: 'application/pdf' }] },
          ],
        },
      ]);
    },
  }),
}));

const { EncryptedPreview, forgetRows } = await import('./rows');

beforeEach(() => {
  world.flag = true;
  world.calls = [];
  forgetRows();
});
afterEach(cleanup);

describe('EncryptedPreview', () => {
  it('asks once for rows that might be encrypted, and marks the encrypted ones', async () => {
    render(
      <ul>
        <li data-testid="a"><EncryptedPreview account="acc" email={{ id: 'sealed', preview: '', hasAttachment: true }} /></li>
        <li data-testid="b"><EncryptedPreview account="acc" email={{ id: 'plain', preview: '', hasAttachment: true }} /></li>
        <li data-testid="c"><EncryptedPreview account="acc" email={{ id: 'text', preview: 'Hello', hasAttachment: true }} /></li>
      </ul>,
    );
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('🔒 Encrypted'));
    expect(screen.getByTestId('b').textContent).toBe('');
    expect(screen.getByTestId('c').textContent).toBe('');
    expect(world.calls).toEqual([['sealed', 'plain']]);
  });

  it('uses the parts it already has, and does nothing with the flag off', async () => {
    render(<EncryptedPreview account="acc" email={{ id: 'x', attachments: [{ type: 'application/pgp-encrypted' }] }} dash />);
    expect(document.body.textContent).toBe(' — 🔒 Encrypted');
    cleanup();
    world.flag = false;
    render(<EncryptedPreview account="acc" email={{ id: 'sealed', preview: '', hasAttachment: true }} />);
    await new Promise((done) => setTimeout(done, 200));
    expect(document.body.textContent).toBe('');
    expect(world.calls).toEqual([]);
  });
});
