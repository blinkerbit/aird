// Golden: core/chat-crypto.js as main has it: base64, P-256 ECDH into
// HKDF-SHA-256 into AES-GCM (with both chat flavours' info strings), and
// ECDSA signatures. Keys and ciphertexts come from main; today's code must
// derive the same keys and accept the same signatures. See golden.js.
import { describe, expect, it } from 'vitest';
import { RECORDING, golden, readFixture, writeFixture } from './golden.js';

const BYTES = [[], [0], [255, 254, 253], Array.from({ length: 64 }, (_, i) => i * 4)];
const ENCODED = ['', 'AA', 'AA==', '-_-_', '+/+/', 'aGVsbG8', 'aGVsbG8='];
// chat-e2e.js and chat-secret.js keep these in their own files on purpose.
const INFOS = ['aird-chat-e2e-v1', 'aird-enhanced-secure-chat-v1'];
const IV = new Uint8Array(12).fill(7);
const TEXT = 'golden ✓ message';

const encode = (text) => new TextEncoder().encode(text);

function load() {
  return import('/static/js/core/chat-crypto.js');
}

async function sealWith(C, me, them, salt, info) {
  const key = await C.ecdhDeriveAesKey(await C.ecdhImportPrivate(me.privateJwk), await C.ecdhImportPublic(them.publicJwk), salt, encode(info));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: IV }, key, encode(TEXT));
  return C.b64encode(new Uint8Array(ct));
}

describe('chat crypto, as main has it', () => {
  it('reads and writes base64 the same way', async () => {
    const C = await load();
    golden('chat-crypto-base64', {
      encoded: BYTES.map((bytes) => C.b64encode(new Uint8Array(bytes))),
      fromBuffer: C.b64encode(new Uint8Array([1, 2, 3]).buffer),
      decoded: ENCODED.map((text) => Array.from(C.b64decode(text))),
    });
  });

  it.runIf(RECORDING)('records keys, derived ciphertexts and a signature', async () => {
    const C = await load();
    const ana = await C.ecdhGenerateKey();
    const bo = await C.ecdhGenerateKey();
    const derived = [];
    for (const info of INFOS) derived.push({ info, salt: 'room-1', ct: await sealWith(C, ana, bo, 'room-1', info) });
    writeFixture('chat-crypto-keys', {
      ana: { publicJwk: ana.publicJwk, privateJwk: ana.privateJwk },
      bo: { publicJwk: bo.publicJwk, privateJwk: bo.privateJwk },
      derived,
      signature: { text: TEXT, sig: await C.ecdsaSign(ana.privateJwk, encode(TEXT)) },
      shapes: { publicJwk: Object.keys(ana.publicJwk).sort(), privateJwk: Object.keys(ana.privateJwk).sort() },
    });
  });

  it.skipIf(RECORDING)('derives the same keys and accepts the same signatures', async () => {
    const C = await load();
    const recorded = readFixture('chat-crypto-keys');
    for (const row of recorded.derived) {
      expect(await sealWith(C, recorded.ana, recorded.bo, row.salt, row.info)).toBe(row.ct);
      expect(await sealWith(C, recorded.bo, recorded.ana, row.salt, row.info)).toBe(row.ct);
      expect(await sealWith(C, recorded.ana, recorded.bo, 'room-2', row.info)).not.toBe(row.ct);
    }
    expect(await C.ecdsaVerify(recorded.ana.publicJwk, encode(TEXT), recorded.signature.sig)).toBe(true);
    expect(await C.ecdsaVerify(recorded.ana.publicJwk, encode(`${TEXT}!`), recorded.signature.sig)).toBe(false);
    expect(await C.ecdsaVerify(recorded.bo.publicJwk, encode(TEXT), recorded.signature.sig)).toBe(false);

    const fresh = await C.ecdhGenerateKey();
    expect(Object.keys(fresh.publicJwk).sort()).toEqual(recorded.shapes.publicJwk);
    expect(Object.keys(fresh.privateJwk).sort()).toEqual(recorded.shapes.privateJwk);
    expect(await C.ecdsaVerify(fresh.publicJwk, encode('x'), await C.ecdsaSign(fresh.privateJwk, encode('x')))).toBe(true);
  });
});
