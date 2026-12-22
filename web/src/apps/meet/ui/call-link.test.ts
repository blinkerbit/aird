// "Copy link with call key": the meeting's link with the newest epoch's call key
// in the fragment, which the joining page reads back (lib/calls parseCallFragment).
import { describe, expect, it, vi } from 'vitest';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { parseCallFragment } from '@lib/calls/e2ee';
import { keysOn } from '../data/sealed';
import { linkWithCallKey } from './call-link';

vi.mock('../data/sealed', () => ({ keysOn: vi.fn(), meetSpace: (id: string) => `meet:${id}` }));

describe('a link with the call key', () => {
  it('carries the newest epoch’s key for the meeting’s room', async () => {
    const asked: Array<[string, string, number | undefined]> = [];
    const lib = {
      space: (id: string) => ({
        epoch: 6,
        callKey: (room: string, epoch?: number) => {
          asked.push([id, room, epoch]);
          return Promise.resolve(new Uint8Array(32).fill(epoch ?? 6));
        },
      }),
    };
    vi.mocked(keysOn).mockResolvedValue(lib as never);
    const link = await linkWithCallKey('m1', 'https://aird.test/meet/k7#old');
    expect(link).toBe(`https://aird.test/meet/k7#ck=${b64u(new Uint8Array(32).fill(6))}&ce=6`);
    expect(asked).toEqual([
      ['meet:m1', 'aird-meet-m1', undefined],
      ['meet:m1', 'aird-meet-m1', 6],
    ]);
    expect(parseCallFragment(new URL(link).hash)).toEqual({ key: b64u(new Uint8Array(32).fill(6)), epoch: 6 });
  });

  it('is refused on a device without keys', async () => {
    vi.mocked(keysOn).mockResolvedValue(null);
    await expect(linkWithCallKey('m1', 'https://aird.test/meet/k7')).rejects.toThrow('no keys');
  });
});
