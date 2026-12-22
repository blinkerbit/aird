// The reader's way into encrypted mail: data/bodies hands PGP/MIME messages to
// e2ee/open, which downloads the encrypted part, opens the person's sealed
// keys and decrypts. lib/e2ee and the engine are faked here (the real sealing
// is in web/tests/mail-e2ee.test.ts); the messages are the fixtures.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PostalMime from 'postal-mime';
import type { MailE2EEState } from './api';
import { OTHER_PRIVATE, V6_EML, V6_FP, V6_PRIVATE } from './fixtures.testdata';

interface World {
  on: boolean;
  flag: boolean;
  part: string;
  email: Record<string, unknown> | null;
  state: unknown;
  downloads: string[];
}
const world = vi.hoisted((): World => ({ on: true, flag: true, part: '', email: null, state: null, downloads: [] }));

vi.mock('./lib', () => ({
  e2eeFlag: () => world.flag,
  myUser: () => 'asha',
  settledLib: () => Promise.resolve(null),
  keysOn: () =>
    Promise.resolve(
      world.on
        ? {
            keysRequest: () => Promise.resolve(world.state),
            // Sealing is faked: the "sealed" value is the JSON itself.
            space: () => ({ openJSON: (_field: string, sealed: string) => Promise.resolve(JSON.parse(sealed)) }),
          }
        : null,
    ),
}));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    jmap: () => Promise.resolve([{ list: world.email ? [world.email] : [] }]),
    download: (_account: string, blobId: string) => {
      world.downloads.push(blobId);
      return Promise.resolve(new Blob([world.part]));
    },
  }),
}));

const { loadBody } = await import('../data/bodies');
const { openState } = await import('./open');
const { forgetMyKeys } = await import('./mykey');

const PARTS = [
  { partId: '1', blobId: 'b-control', type: 'application/pgp-encrypted', size: 10, name: null },
  { partId: '2', blobId: 'b-sealed', type: 'application/octet-stream', size: 2000, name: 'encrypted.asc' },
];

function stateWith(keys: readonly { fp: string; armored: string }[]): MailE2EEState {
  return {
    state: 'on', ready: true, available: true, mailbox: true, address: 'asha@example.net', fp: keys[0]?.fp ?? '', keyType: 'openPgp',
    warnings: [], existing: false, onAt: 1, offAt: null, shared: 'not_supported',
    keys: keys.map((key, index) => ({ fp: key.fp, algo: 'curve25519-v6', publicKey: '', sealed: JSON.stringify({ v: 1, fp: key.fp, armored: key.armored }), created: index, used: true })),
  };
}

let next = 0;
function message(): string {
  next += 1;
  const id = `m${next}`;
  world.email = { id, bodyValues: {}, htmlBody: [], textBody: [], attachments: PARTS };
  return id;
}

beforeEach(async () => {
  const parsed = await PostalMime.parse(V6_EML, { attachmentEncoding: 'utf8' });
  const sealed = parsed.attachments.find((part) => part.mimeType === 'application/octet-stream')?.content;
  world.part = typeof sealed === 'string' ? sealed : '';
  world.on = true;
  world.flag = true;
  world.downloads = [];
  world.state = stateWith([{ fp: V6_FP, armored: V6_PRIVATE }]);
  forgetMyKeys();
});

afterEach(() => forgetMyKeys());

describe('encrypted mail in the reader', () => {
  it('opens with the sealed key: body decrypted, the file kept for the reader', async () => {
    const id = message();
    const body = await loadBody('acc', id);
    expect(body.text).toContain('Café at 10.');
    expect(body.html).toContain('data:image/png;base64,');
    expect(world.downloads).toEqual(['b-sealed']);
    const state = openState('acc', id);
    expect(state?.kind).toBe('open');
    expect(state?.kind === 'open' ? state.files.map((file) => file.name) : []).toEqual(['plan.txt']);
  });

  it('says locked when this device has no keys, and downloads nothing', async () => {
    world.on = false;
    const id = message();
    const body = await loadBody('acc', id);
    expect(body.text).toMatch(/encrypted/i);
    expect(openState('acc', id)?.kind).toBe('locked');
    expect(world.downloads).toEqual([]);
  });

  it("says so when none of the person's keys opens it", async () => {
    world.state = stateWith([{ fp: 'c'.repeat(64), armored: OTHER_PRIVATE }]);
    const id = message();
    await loadBody('acc', id);
    expect(openState('acc', id)?.kind).toBe('nokey');
  });

  it('opens with an older key after the switch went off (keys are kept)', async () => {
    world.state = { ...stateWith([{ fp: V6_FP, armored: V6_PRIVATE }]), state: 'off', fp: '' };
    const id = message();
    expect((await loadBody('acc', id)).text).toContain('Café');
  });

  it('with the flag off, the message is read as it is (nothing decrypted)', async () => {
    world.flag = false;
    const id = message();
    const body = await loadBody('acc', id);
    expect(body.text).toBe('');
    expect(world.downloads).toEqual([]);
    expect(openState('acc', id)).toBeNull();
  });
});
