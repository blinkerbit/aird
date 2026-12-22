// Mail keys and PGP/MIME: making keys (v6 and the v4 fallback), encrypting a
// raw message as PGP/MIME and reading it back, and opening the fixtures made
// independently with openpgp.js the way Stalwart stores mail.
import { describe, expect, it } from 'vitest';
import PostalMime from 'postal-mime';
import { isPgpMime } from './format';
import { encryptMessage, innerEntity, readEntity, splitMessage } from './mime';
import { bodyOf, decryptEntity, encryptedPart } from './open';
import { decrypt, encryptTo, fingerprintOf, makeKey, readPrivateKeys } from './pgp';
import { OTHER_PRIVATE, V4_EML, V4_FP, V4_PRIVATE, V6_EML, V6_FP, V6_PRIVATE } from './fixtures.testdata';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The encrypted part of a PGP/MIME message, as the server would hand it out. */
async function encryptedPartOf(eml: string | Uint8Array): Promise<Uint8Array> {
  const parsed = await PostalMime.parse(eml, { attachmentEncoding: 'arraybuffer' });
  const parts = parsed.attachments.map((part) => ({ type: part.mimeType, blobId: part.filename ?? part.mimeType, content: part.content }));
  expect(isPgpMime(parts)).toBe(true);
  const chosen = encryptedPart(parts);
  const found = parts.find((part) => part === chosen);
  return new Uint8Array(found!.content as ArrayBuffer);
}

describe('mail keys', () => {
  it('makes a v6 Curve25519 key whose fingerprint matches its public key', async () => {
    const key = await makeKey('asha@example.net', 'Asha');
    expect(key.algo).toBe('curve25519-v6');
    expect(key.fp).toMatch(/^[0-9a-f]{64}$/);
    expect(key.publicKey).toContain('-----BEGIN PGP PUBLIC KEY BLOCK-----');
    expect(key.publicKey).not.toContain('PRIVATE');
    expect(await fingerprintOf(key.publicKey)).toBe(key.fp);
    expect(await fingerprintOf(key.privateKey)).toBeNull();
    expect(await fingerprintOf('not a key')).toBeNull();
  });

  it('makes the v4 form when asked (the fallback when a server refuses v6)', async () => {
    const key = await makeKey('asha@example.net', '', true);
    expect(key.algo).toBe('curve25519-v4');
    expect(key.fp).toMatch(/^[0-9a-f]{40}$/);
  });

  it('encrypts to several keys and each one opens it', async () => {
    const [asha, ben] = await Promise.all([makeKey('asha@example.net', 'Asha'), makeKey('ben@example.net', 'Ben', true)]);
    const armored = await encryptTo(enc.encode('lunch at one'), [asha.publicKey, ben.publicKey]);
    for (const key of [asha, ben]) {
      const opened = await decrypt(enc.encode(armored), await readPrivateKeys([key.privateKey]));
      expect(dec.decode(opened)).toBe('lunch at one');
    }
    await expect(decrypt(enc.encode(armored), await readPrivateKeys([OTHER_PRIVATE]))).rejects.toThrow();
  });
});

describe('PGP/MIME', () => {
  const RAW = [
    'From: Ben <ben@example.net>',
    'To: Asha <asha@example.net>',
    'Subject: Plans',
    'Message-ID: <p1@example.net>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain;',
    ' charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    'Café at ten.',
    '',
  ].join('\r\n');

  it('keeps envelope headers outside and moves content headers inside', () => {
    const split = splitMessage(enc.encode(RAW));
    expect(split.headers).toContain('Content-Type: text/plain;\r\n charset=utf-8');
    const inner = dec.decode(innerEntity(split));
    expect(inner).toBe('Content-Type: text/plain;\r\n charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCafé at ten.\r\n');
  });

  it('builds a message the reader opens, with subject and people readable', async () => {
    const key = await makeKey('asha@example.net', 'Asha');
    const sealed = await encryptMessage(enc.encode(RAW), (inner) => encryptTo(inner, [key.publicKey]));
    const outside = await PostalMime.parse(sealed);
    expect(outside.subject).toBe('Plans');
    expect(outside.messageId).toBe('<p1@example.net>');
    expect(outside.text ?? '').not.toContain('Café');
    const head = dec.decode(sealed).split('\r\n\r\n')[0]!;
    expect(head).toMatch(/Content-Type: multipart\/encrypted; protocol="application\/pgp-encrypted"/);
    expect(head).not.toContain('Content-Transfer-Encoding');
    const opened = await decryptEntity(await encryptedPartOf(sealed), await readPrivateKeys([key.privateKey]));
    expect(opened.text?.trim()).toBe('Café at ten.');
  });
});

describe('opening stored mail (fixtures)', () => {
  for (const [name, eml, privateKey, fp] of [
    ['v6', V6_EML, V6_PRIVATE, V6_FP],
    ['v4', V4_EML, V4_PRIVATE, V4_FP],
  ] as const) {
    it(`opens a ${name} message: body, picture inline, file listed`, async () => {
      const keys = await readPrivateKeys([privateKey]);
      expect(keys[0]?.getFingerprint()).toBe(fp);
      const opened = await decryptEntity(await encryptedPartOf(eml), keys);
      expect(opened.text).toContain('Café at 10.');
      const { body, files } = bodyOf(opened);
      expect(body.rich).toBe(true);
      expect(body.html).toContain('Café at 10.');
      expect(body.html).toContain('src="data:image/png;base64,iVBOR');
      expect(body.html).not.toContain('cid:');
      expect(body.inline).toEqual([]);
      expect(files.map((file) => [file.name, file.type, dec.decode(file.bytes)])).toEqual([['plan.txt', 'text/plain', 'Step 1: coffee.']]);
    });
  }

  it("doesn't open with someone else's key, and tries every key it has", async () => {
    const part = await encryptedPartOf(V6_EML);
    await expect(decryptEntity(part, await readPrivateKeys([OTHER_PRIVATE]))).rejects.toThrow(/decrypt/i);
    const both = await readPrivateKeys([OTHER_PRIVATE, 'garbage', V6_PRIVATE]);
    expect(both).toHaveLength(2);
    expect((await decryptEntity(part, both)).text).toContain('Café');
  });

  it('reads a plain decrypted entity without HTML', async () => {
    const opened = await readEntity(enc.encode('Content-Type: text/plain\r\n\r\nJust text <b>here</b>\r\n'));
    const { body } = bodyOf(opened);
    expect(body.rich).toBe(false);
    expect(body.html).toContain('Just text &#60;b&#62;here&#60;/b&#62;');
  });
});
