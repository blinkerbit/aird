// chat_avatar: someone you chat with has a new photo.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pictureAddress } from '@kit/avatar';
import type { ChatFrame } from '@lib/legacy/chat/socket';

let listener: ((frame: ChatFrame) => void) | null = null;

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    send: () => true,
    isOpen: () => true,
    whenOpen: () => Promise.resolve(true),
    wake: () => undefined,
    subscribe: (fn: (frame: ChatFrame) => void) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  }),
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  initE2E: vi.fn(() => Promise.resolve()),
  isEnvelope: () => false,
  hasStoredIdentity: vi.fn(() => Promise.resolve(true)),
  firstKeyMayStart: vi.fn(),
}));
vi.mock('@lib/legacy/chat/calls', () => ({ callsEnabled: () => false, callsLoaded: () => true, initCallsEngine: vi.fn(() => Promise.resolve()) }));
vi.mock('../ui/secure-state', () => ({ bootSecureIfRooms: vi.fn() }));
vi.mock('../data/api', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  chatApi: {
    unread: vi.fn(() => Promise.resolve({ total: 0, conversations: [] })),
    callRing: vi.fn(),
    renewAvatar: vi.fn(() => Promise.resolve()),
  },
}));

const { chatApi } = await import('../data/api');
const { startAlways } = await import('./runtime');

describe('a changed photo', () => {
  let stop: () => void = () => undefined;

  afterEach(() => stop());

  it('reaches every avatar of that person', () => {
    stop = startAlways('ana');
    listener?.({ type: 'chat_avatar', username: 'Zoë', v: '1766130000-2048' });
    expect(pictureAddress('/api/avatar/Zo%C3%AB')).toBe('/api/avatar/Zo%C3%AB?v=1766130000-2048');
    expect(pictureAddress('/api/avatar/ben')).toBe('/api/avatar/ben');
    // The browser's copy is renewed: a reload of the page asks for the plain address.
    expect(chatApi.renewAvatar).toHaveBeenCalledExactlyOnceWith('Zoë');
    // A frame without a name or a version changes nothing.
    listener?.({ type: 'chat_avatar', v: '2' });
    listener?.({ type: 'chat_avatar', username: 'ben' });
    expect(pictureAddress('/api/avatar/ben')).toBe('/api/avatar/ben');
    expect(chatApi.renewAvatar).toHaveBeenCalledTimes(1);
  });
});
