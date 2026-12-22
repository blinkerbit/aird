// "Let people here see it?" in an end-to-end chat: the read-only copy goes
// sealed (../e2ee/share), a plain chat's as before, and a chat that turned end
// to end since the list loaded gets the sealed copy after the server's 422.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import type { RefOption, RefToken } from '@contracts/refs';
import { conv } from '../test-fixtures';

const who: { me: Me | null } = { me: null };
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), useMe: () => who.me }));

const shareRef = vi.fn((_request: Record<string, unknown>) => Promise.resolve('s1'));
vi.mock('@lib/refs/api', async (original) => ({ ...(await original<Record<string, unknown>>()), shareRef: (request: Record<string, unknown>) => shareRef(request) }));
vi.mock('@lib/refs/registry', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  kindDef: () => Promise.resolve({ snapshot: () => Promise.resolve({ subject: 'Plan' }), shareFiles: () => Promise.resolve([{ index: 0, data: 'aGk=' }]) }),
}));
const sealShare = vi.fn((_cid: string, _token: RefToken, _snapshot: unknown, _files?: readonly unknown[]) => Promise.resolve({ snapshot: { e2e: 'e2e1.1.sealed' }, files: [{ index: 0, data: 'c2VhbGVk' }] }));
vi.mock('../e2ee/share', () => ({ sealShare: (...args: Parameters<typeof sealShare>) => sealShare(...args) }));
vi.mock('@kit/toast', () => ({ toast: vi.fn() }));

const { shareWithChat } = await import('./access');
const store = await import('./store');

const option = { kind: 'mail', id: 'e1', title: 'Plan', name: 'abc', personal: true } as RefOption;
const token: RefToken = { kind: 'mail', name: 'abc' };

function person(flags: Record<string, boolean>): Me {
  const me: unknown = { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags, mail: { primary: null, shared: [] }, build: 'test' };
  return me as Me;
}

beforeEach(() => {
  who.me = person({ e2ee: true });
  shareRef.mockClear();
  sealShare.mockClear();
  store.conversations.value = [conv('e2', { e2ee: 'e2e' }), conv('p2')];
});

describe('read-only copies for a chat', () => {
  it('go sealed in an end-to-end chat', async () => {
    expect(await shareWithChat('e2', option, token)).toBe(true);
    expect(sealShare).toHaveBeenCalledWith('e2', token, { subject: 'Plan' }, [{ index: 0, data: 'aGk=' }]);
    expect(shareRef).toHaveBeenCalledWith({ token, place: { kind: 'chat.conversation', id: 'e2' }, snapshot: { e2e: 'e2e1.1.sealed' }, files: [{ index: 0, data: 'c2VhbGVk' }] });
  });

  it('go as before in a plain chat and with the flag off', async () => {
    expect(await shareWithChat('p2', option, token)).toBe(true);
    who.me = person({});
    expect(await shareWithChat('e2', option, token)).toBe(true);
    expect(sealShare).not.toHaveBeenCalled();
    for (const call of shareRef.mock.calls) expect(call[0]).toMatchObject({ snapshot: { subject: 'Plan' }, files: [{ index: 0, data: 'aGk=' }] });
  });

  it('are sealed after the server says the chat is end to end now', async () => {
    shareRef.mockRejectedValueOnce(Object.assign(new Error('plain_rejected'), { status: 422 }));
    expect(await shareWithChat('p2', option, token)).toBe(true);
    expect(shareRef).toHaveBeenCalledTimes(2);
    expect(shareRef.mock.calls[1]![0]).toMatchObject({ snapshot: { e2e: 'e2e1.1.sealed' } });
    expect(store.conversation('p2')?.e2ee).toBe('e2e');
  });
});
