// The composer's lock: 🔒 Encrypted when everyone has a key, nothing when
// not, and a plain "Not encrypted: Bcc" whenever there is a Bcc.
import { cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./send', () => ({
  planFor: (_account: string, recipients: { to: readonly { email: string }[]; bcc: readonly unknown[] }) =>
    Promise.resolve(recipients.bcc.length || recipients.to.some((item) => item.email.endsWith('@example.com')) ? null : { keys: ['k'], people: recipients.to.map((item) => ({ address: item.email })) }),
}));

const { ComposeLock } = await import('./ComposeLock');

afterEach(cleanup);

const ben = [{ email: 'ben@example.net' }];

describe('ComposeLock', () => {
  it('shows the lock only when the message will be encrypted', async () => {
    render(<ComposeLock account="acc" to={ben} cc={[]} bcc={[]} />);
    await waitFor(() => expect(screen.getByRole('status', { name: 'This message will be encrypted' }).textContent).toBe('Encrypted'));
    cleanup();
    render(<ComposeLock account="acc" to={[{ email: 'zoe@example.com' }]} cc={[]} bcc={[]} />);
    await new Promise((done) => setTimeout(done, 500));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says plainly that mail with Bcc is not encrypted', () => {
    render(<ComposeLock account="acc" to={ben} cc={[]} bcc={[{ email: 'cara@example.net' }]} />);
    expect(screen.getByRole('status', { name: "This message won't be encrypted on the way, because it has Bcc" }).textContent).toBe('Not encrypted: Bcc');
  });
});
