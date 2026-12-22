// The primitives: encodings, canon, AEAD, HKDF, wrap/unwrap and signatures,
// including the failures that matter (wrong context, tampered bytes, bad sigs).
import { describe, expect, it } from 'vitest';
import { aeadOpen, aeadSeal, OpenError } from './aead';
import { argon2idHere, checkArgon2Params, passphraseBytes } from './argon2';
import { b64u, concat, equalBytes, fromB64u, fromUtf8, u32be, utf8 } from './bytes';
import { canon } from './canon';
import { kid, sha256 } from './hash';
import { hkdf, hkdfKey } from './hkdf';
import { kemKeyPair, unwrap, wrap } from './kem';
import { L } from './label';
import { testDrbg } from './random';
import { dsign, dverify, edPublic, hsign, hverify, signPublic } from './sign';

const rng = testDrbg('crypto.test');

describe('b64u', () => {
  it('round-trips every length without padding', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = rng(n);
      const text = b64u(bytes);
      expect(text).not.toMatch(/[=+/]/);
      expect(equalBytes(fromB64u(text), bytes)).toBe(true);
    }
  });

  it('matches the RFC 4648 test strings', () => {
    expect(b64u(utf8('foobar'))).toBe('Zm9vYmFy');
    expect(b64u(utf8('fooba'))).toBe('Zm9vYmE');
    expect(b64u(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
  });

  it('refuses padding, bad characters and non-canonical tails', () => {
    expect(() => fromB64u('Zm9vYmE=')).toThrow();
    expect(() => fromB64u('Zm9v+mE')).toThrow();
    expect(() => fromB64u('Zm9vYmF')).toThrow(); // stray low bits
    expect(() => fromB64u('A')).toThrow();
    expect(() => fromB64u('AAAA', 2)).toThrow();
  });
});

describe('canon', () => {
  it("matches Python's json.dumps(sort_keys, compact, ensure_ascii=False)", () => {
    const value = { b: [1, { z: null, a: true }], a: 'héllo "q" \\ \n\t\u0001   😀', Z: -5, é: 0, aa: {}, gone: undefined };
    expect(canon(value)).toBe('{"Z":-5,"a":"héllo \\"q\\" \\\\ \\n\\t\\u0001   😀","aa":{},"b":[1,{"a":true,"z":null}],"é":0}');
  });

  it('refuses floats, bytes and undefined in arrays', () => {
    expect(() => canon({ a: 1.5 })).toThrow();
    expect(() => canon({ a: new Uint8Array(1) })).toThrow();
    expect(() => canon([undefined])).toThrow();
    expect(() => canon({ a: 2 ** 60 })).toThrow();
  });
});

describe('aead', () => {
  it('seals and opens; any change to key, iv, aad or bytes fails', async () => {
    const key = rng(32);
    const iv = rng(12);
    const sealed = await aeadSeal(key, iv, utf8('hello'), L('x'));
    expect(sealed).toHaveLength(5 + 16);
    expect(fromUtf8(await aeadOpen(key, iv, sealed, L('x')))).toBe('hello');
    await expect(aeadOpen(key, iv, sealed, L('y'))).rejects.toBeInstanceOf(OpenError);
    await expect(aeadOpen(rng(32), iv, sealed, L('x'))).rejects.toBeInstanceOf(OpenError);
    await expect(aeadOpen(key, rng(12), sealed, L('x'))).rejects.toBeInstanceOf(OpenError);
    const tampered = sealed.slice();
    tampered[tampered.length - 1]! ^= 1;
    await expect(aeadOpen(key, iv, tampered, L('x'))).rejects.toBeInstanceOf(OpenError);
    await expect(aeadOpen(key, iv, sealed.subarray(0, 10), L('x'))).rejects.toBeInstanceOf(OpenError);
  });
});

describe('hkdf', () => {
  it('matches RFC 5869 test case 1', async () => {
    const ikm = new Uint8Array(22).fill(0x0b);
    const salt = Uint8Array.from({ length: 13 }, (_, i) => i);
    const info = Uint8Array.from({ length: 10 }, (_, i) => 0xf0 + i);
    const okm = await hkdf(ikm, salt, info, 42);
    expect(Array.from(okm, (b) => b.toString(16).padStart(2, '0')).join('')).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  it('an empty salt equals a zero salt (RFC 5869 §2.2)', async () => {
    const ikm = rng(32);
    expect(equalBytes(await hkdf(ikm, null, L('a')), await hkdf(ikm, new Uint8Array(32), L('a')))).toBe(true);
  });

  it('hkdfKey gives the same key as hkdf bytes', async () => {
    const ikm = rng(32);
    const key = await hkdfKey(ikm, utf8('s'), L('k'));
    expect(key.extractable).toBe(false);
    const iv = rng(12);
    const sealed = await aeadSeal(key, iv, utf8('x'), L(''));
    expect(fromUtf8(await aeadOpen(await hkdf(ikm, utf8('s'), L('k')), iv, sealed, L('')))).toBe('x');
  });
});

describe('wrap', () => {
  const pair = kemKeyPair(rng(32));

  it('unwraps with the same key and context', async () => {
    const secret = rng(32);
    const w = await wrap(pair.publicKey, secret, 'amk|asha|device|d1');
    expect(w.kid).toBe(kid(pair.publicKey));
    expect(w.kid).toHaveLength(22);
    expect(fromB64u(w.kem)).toHaveLength(1120);
    expect(equalBytes(await unwrap(pair.secretKey, w, 'amk|asha|device|d1'), secret)).toBe(true);
  });

  it('fails with a wrong context, another key or a tampered tag', async () => {
    const w = await wrap(pair.publicKey, rng(32), 'space|list:a|1|asha|1');
    await expect(unwrap(pair.secretKey, w, 'space|list:b|1|asha|1')).rejects.toBeInstanceOf(OpenError);
    await expect(unwrap(kemKeyPair(rng(32)).secretKey, w, 'space|list:a|1|asha|1')).rejects.toBeInstanceOf(OpenError);
    const bytes = fromB64u(w.w);
    bytes[0]! ^= 1;
    await expect(unwrap(pair.secretKey, { ...w, w: b64u(bytes) }, 'space|list:a|1|asha|1')).rejects.toBeInstanceOf(OpenError);
    await expect(unwrap(pair.secretKey, { ...w, kem: 'AAAA' }, 'space|list:a|1|asha|1')).rejects.toThrow();
  });

  it('is deterministic given its randomness', async () => {
    const r = { kem: rng(64), iv: rng(12) };
    const a = await wrap(pair.publicKey, utf8('s'), 'c', r);
    const b = await wrap(pair.publicKey, utf8('s'), 'c', r);
    expect(a).toEqual(b);
  });
});

describe('signatures', () => {
  const seeds = { ed: rng(32), pq: rng(32) };
  const pub = signPublic(seeds);

  it('hverify needs both halves over the same message', () => {
    const obj = { v: 1, user: 'asha', gen: 1 };
    const sig = hsign(seeds, 'bundle', obj);
    expect(hverify(pub, 'bundle', obj, sig)).toBe(true);
    expect(hverify(pub, 'bundle-next', obj, sig)).toBe(false);
    expect(hverify(pub, 'bundle', { ...obj, gen: 2 }, sig)).toBe(false);
    const other = hsign(seeds, 'bundle', { ...obj, gen: 2 });
    expect(hverify(pub, 'bundle', obj, { ed: sig.ed, pq: other.pq })).toBe(false);
    expect(hverify(pub, 'bundle', obj, { ed: other.ed, pq: sig.pq })).toBe(false);
    expect(hverify(signPublic({ ed: rng(32), pq: seeds.pq }), 'bundle', obj, sig)).toBe(false);
    expect(hverify(pub, 'bundle', obj, { ed: 'x', pq: sig.pq })).toBe(false);
    expect(hverify(pub, 'bundle', obj, null)).toBe(false);
  });

  it('deterministic ML-DSA repeats; hedged does not', () => {
    const a = hsign(seeds, 'x', {}, 'deterministic');
    const b = hsign(seeds, 'x', {}, 'deterministic');
    expect(a).toEqual(b);
    expect(hsign(seeds, 'x', {}).pq).not.toBe(a.pq);
    expect(hsign(seeds, 'x', {}).ed).toBe(a.ed);
  });

  it('dsign is the Ed25519 half', () => {
    const sig = dsign(seeds.ed, 'device', { a: 1 });
    expect(sig).toBe(hsign(seeds, 'device', { a: 1 }).ed);
    expect(dverify(edPublic(seeds.ed), 'device', { a: 1 }, sig)).toBe(true);
    expect(dverify(edPublic(seeds.ed), 'device', { a: 2 }, sig)).toBe(false);
  });
});

describe('argon2id', () => {
  it('matches the RFC 9106 shape and refuses weak served params', async () => {
    const out = await argon2idHere(passphraseBytes('ﬁsh'), new Uint8Array(16), { m: 64, t: 1, p: 1 });
    expect(out).toHaveLength(32);
    // NFKC: the ligature ﬁ is "fi".
    expect(equalBytes(out, await argon2idHere(utf8('fish'), new Uint8Array(16), { m: 64, t: 1, p: 1 }))).toBe(true);
    expect(() => checkArgon2Params({ m: 64, t: 1, p: 1 })).toThrow();
    expect(checkArgon2Params({ m: 65536, t: 3, p: 1 })).toEqual({ m: 65536, t: 3, p: 1 });
  });
});

describe('helpers', () => {
  it('kid is 16 bytes of SHA-256 and u32be is big-endian', () => {
    expect(kid(utf8('x'))).toBe(b64u(sha256(utf8('x')).subarray(0, 16)));
    expect(Array.from(u32be(0x01020304))).toEqual([1, 2, 3, 4]);
    expect(Array.from(concat(utf8('a'), utf8('b')))).toEqual([97, 98]);
  });
});
