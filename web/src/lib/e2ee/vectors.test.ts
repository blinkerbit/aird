// Test vectors for every wire format (docs/e2ee-format.md), so Android and the
// server can check their code against this library. Everything comes from a
// seeded test DRBG (crypto/random.ts testDrbg: block i = SHA-256(
// "aird-e2ee/test-drbg/" + seed || u32be(i))) and deterministic ML-DSA, so the
// file is the same on every run. The test makes the vectors and compares them
// with vectors.json; when the file is missing, or E2EE_WRITE_VECTORS=1, it
// writes it instead. Argon2 uses tiny test-only parameters here (m=64, t=1);
// real ones are m=65536, t=3, p=1 and the library refuses m < 19456.
import { describe, expect, it } from 'vitest';
import { adminKitText, adminUnlock } from './account/adminkey';
import { genKeys, makeBundle, newGen, sealKeyring, signBundle, type KeyringPlain } from './account/keyring';
import { lockKit, secretToWords, unlockKit } from './account/kit';
import { amkContext, makeUnlock, unlockKeyPair } from './account/unlocks';
import { aeadSeal, importAesKey } from './crypto/aead';
import { argon2idHere, passphraseBytes } from './crypto/argon2';
import { b64u, utf8 } from './crypto/bytes';
import { canon } from './crypto/canon';
import { kid, sha256 } from './crypto/hash';
import { hkdf } from './crypto/hkdf';
import { kemKeyPair, unwrap, wrap } from './crypto/kem';
import { L } from './crypto/label';
import { testDrbg } from './crypto/random';
import { dsign, edPublic, hsign, hverify, signPublic } from './crypto/sign';
import { deviceSig } from './api';
import { approveQr, deviceFingerprint, fingerprintWords } from './devices/fingerprint';
import { encryptFile } from './files/encrypt';
import { HEADER_BYTES } from './files/format';
import { logBody, logEntryHash } from './people/log';
import { safetyId, safetyNumberOf } from './people/safety';
import { callKeyOf, commitOf, openPrev, sealPrev, subBytes } from './spaces/derive';
import { openField, openPushText, sealField, sealPushText } from './spaces/sealed';
import type { DeviceRecord } from './types';

const HERE = import.meta.url.replace(/^file:\/\//, '');
const FILE = `${HERE.slice(0, HERE.lastIndexOf('/'))}/vectors.json`;
const NODE_FS = 'node:fs';
const NODE_PROCESS = 'node:process';
const WEAK = { m: 64, t: 1, p: 1 } as const;

type Fs = { readFileSync(path: string, encoding: 'utf8'): string; writeFileSync(path: string, data: string): void; existsSync(path: string): boolean };

/** Everything, from fixed seeds. Each section says what it shows in `note`. */
async function makeVectors(): Promise<Record<string, unknown>> {
  const r = (name: string) => testDrbg(`vectors/${name}`);
  const out: Record<string, unknown> = {
    about:
      'aird-e2ee v1 test vectors (docs/e2ee-format.md). Random bytes come from testDrbg(seed): block i = SHA-256(utf8("aird-e2ee/test-drbg/" + seed) || u32be(i)), concatenated; each section names its seed. ML-DSA-65 signatures here are the deterministic variant (real ones are hedged, so they differ, but verify the same). Argon2 parameters m=64,t=1,p=1 are for tests only.',
  };

  out['canon'] = {
    value: { b: [1, { z: null, a: true }], a: 'héllo "q" \\ \n 😀', Z: -5, é: 0 },
    text: canon({ b: [1, { z: null, a: true }], a: 'héllo "q" \\ \n 😀', Z: -5, é: 0 }),
  };
  out['label'] = { name: 'keyring', bytes: b64u(L('keyring')) };

  {
    const rng = r('hkdf');
    const ikm = rng(32);
    out['hkdf'] = { note: 'HKDF-SHA-256, empty salt', ikm: b64u(ikm), info: 'aird-e2ee/v1/keyring', out: b64u(await hkdf(ikm, null, L('keyring'))) };
  }
  {
    const rng = r('aead');
    const key = rng(32);
    const iv = rng(12);
    out['aead'] = { key: b64u(key), iv: b64u(iv), aad: 'aird-e2ee/v1/x', plaintext: 'hello', sealed: b64u(await aeadSeal(key, iv, utf8('hello'), L('x'))) };
  }
  {
    const rng = r('wrap');
    const seed = rng(32);
    const pair = kemKeyPair(seed);
    const secret = rng(32);
    const kemRand = rng(64);
    const iv = rng(12);
    const ctx = amkContext('asha', 'recovery', 'kit');
    const w = await wrap(pair.publicKey, secret, ctx, { kem: kemRand, iv });
    expect(b64u(await unwrap(pair.secretKey, w, ctx))).toBe(b64u(secret));
    out['wrap'] = {
      seed: 'vectors/wrap',
      note: 'X-Wing keygen(seed); encapsulate(pk, kemRand) gives ct, ss; k = HKDF(ss, "", L("wrap|" + ctx)); w = AES-GCM(k, iv, secret, aad = L("wrap|" + ctx))',
      xwingSeed: b64u(seed),
      publicKey: b64u(pair.publicKey),
      kid: kid(pair.publicKey),
      secret: b64u(secret),
      kemRand: b64u(kemRand),
      iv: b64u(iv),
      ctx,
      wrap: w,
    };
  }
  {
    const rng = r('hsign');
    const seeds = { ed: rng(32), pq: rng(32) };
    const pub = signPublic(seeds);
    const obj = { v: 1, user: 'asha', n: 7 };
    const sig = hsign(seeds, 'bundle', obj, 'deterministic');
    expect(hverify(pub, 'bundle', obj, sig)).toBe(true);
    const deviceSeed = rng(32);
    out['hsign'] = {
      note: 'message = L(label) || 0x00 || canon(obj); ed = Ed25519, pq = ML-DSA-65 (deterministic here, empty context)',
      edSeed: b64u(seeds.ed),
      pqSeed: b64u(seeds.pq),
      ed: b64u(pub.ed),
      pq: b64u(pub.pq),
      label: 'bundle',
      obj,
      message: b64u(L('bundle')) + ' || 00 || ' + canon(obj),
      sig,
    };
    out['dsign'] = { edSeed: b64u(deviceSeed), ed: b64u(edPublic(deviceSeed)), label: 'device', obj, sig: dsign(deviceSeed, 'device', obj) };
  }
  {
    const rng = r('keyring');
    const g1 = newGen(1, 1766188800000, rng);
    const g2 = newGen(2, 1766275200000, rng);
    const amk = rng(32);
    const iv = rng(12);
    const plain: KeyringPlain = { v: 1, user: 'asha', gens: [g1, g2] };
    const sealed = await sealKeyring(amk, plain, () => iv);
    const k1 = genKeys(g1);
    const k2 = genKeys(g2);
    const b1 = signBundle(makeBundle('asha', k1), k1, null, 'deterministic');
    const b2 = signBundle(makeBundle('asha', k2), k2, k1, 'deterministic');
    out['keyring'] = {
      note: 'gen seeds: enc = X-Wing seed, ed = Ed25519 seed, pq = ML-DSA-65 seed. kk = HKDF(amk, "", L("keyring")); sealed = AES-GCM(kk, iv, canon(plain), aad = L("keyring|" + user))',
      amk: b64u(amk),
      iv: b64u(iv),
      plain,
      sealed,
      bundles: [b1, b2],
    };
  }
  {
    const rng = r('unlocks');
    const amk = rng(32);
    const signer = genKeys(newGen(1, 1766188800000, rng));
    const kitSecret = rng(32);
    const words = secretToWords(kitSecret);
    const recovery = await makeUnlock('asha', { kind: 'recovery', id: 'kit', params: { created: 1766188800000 } }, kitSecret, amk, signer, rng, 'deterministic');
    const salt = rng(16);
    const passSecret = await argon2idHere(passphraseBytes('correct horse battery'), salt, WEAK);
    const pass = await makeUnlock('asha', { kind: 'passphrase', id: 'pass', params: { salt: b64u(salt), ...WEAK } }, passSecret, amk, signer, rng, 'deterministic');
    const prf = rng(32);
    const passkeySalt = rng(32);
    const credential = b64u(rng(16));
    const passkey = await makeUnlock('asha', { kind: 'passkey', id: credential, params: { salt: b64u(passkeySalt), name: 'Test passkey' } }, prf, amk, signer, rng, 'deterministic');
    out['unlocks'] = {
      note: 'seed = HKDF(secret, "", L("unlock|" + kind)); pair = X-Wing keygen(seed); wrap ctx = "amk|user|kind|id". sig = hsign(account gen, "unlock", {v,user,kind,id,params,pub}).',
      amk: b64u(amk),
      signer: { ed: b64u(signer.pub.ed), pq: b64u(signer.pub.pq) },
      recovery: { secret: b64u(kitSecret), words, seed: b64u(await hkdf(kitSecret, null, L('unlock|recovery'))), unlock: recovery },
      passphrase: {
        passphrase: 'correct horse battery',
        note: 'NFKC, UTF-8; Argon2id(m KiB, t, p) 32 bytes. TEST PARAMETERS ONLY.',
        argon2: b64u(passSecret),
        unlock: pass,
      },
      passkey: { prfFirst: b64u(prf), pub: b64u((await unlockKeyPair('passkey', prf)).publicKey), unlock: passkey },
    };
  }
  {
    const rng = r('device');
    const encSeed = rng(32);
    const edSeed = rng(32);
    const record: DeviceRecord = { v: 1, user: 'asha', id: b64u(rng(16)), enc: b64u(kemKeyPair(encSeed).publicKey), ed: b64u(edPublic(edSeed)), name: 'Firefox on Linux', platform: 'web', created: 1766188800000 };
    const fp = deviceFingerprint(record);
    out['device'] = {
      note: 'fingerprint = SHA-256(L("device-fp") || enc || ed); QR carries its first 16 bytes; six words = its first 66 bits, 11 bits each, BIP-39 English',
      encSeed: b64u(encSeed),
      edSeed: b64u(edSeed),
      record,
      fingerprint: b64u(fp),
      qr: approveQr(record),
      words: fingerprintWords(fp),
    };
  }
  {
    const rng = r('epoch');
    const space = 'list:abc';
    const k1 = rng(32);
    const k2 = rng(32);
    const fieldKey = await importAesKey(await subBytes(k2, space, 2, 'field'));
    const pushKey = await importAesKey(await subBytes(k2, space, 2, 'push'));
    const fieldIv = rng(12);
    const sealedField = await sealField(fieldKey, space, 2, 'item:1:text', 'milk', () => fieldIv);
    expect(await openField(fieldKey, space, 'item:1:text', sealedField)).toBe('milk');
    const prevIv = rng(12);
    const prevCt = await sealPrev(k2, space, 2, k1, () => prevIv);
    expect(b64u(await openPrev(k2, space, 2, prevCt))).toBe(b64u(k1));
    const pushIv = rng(12);
    const push = await sealPushText(pushKey, space, 2, { title: 'Reminder', body: 'Buy milk', url: '/lists/abc' }, () => pushIv);
    expect((await openPushText(pushKey, push)).body).toBe('Buy milk');
    const signer = genKeys(newGen(1, 1766188800000, rng));
    const record = { v: 1, space, epoch: 2, by: 'asha', dev: b64u(rng(16)), gen: 1, commit: b64u(await commitOf(k2, space, 2)), prevCt, at: 1766188800000 };
    out['epoch'] = {
      note: 'commit = HKDF(k, "", L("commit|" + space + "|" + e)); sub(k, p) = HKDF(k, salt = utf8(space), L(p + "|" + space + "|" + e)); prevCt under HKDF(k, "", L("chain|" + space + "|" + e)); callKey = HKDF(sub(k, "call"), "", L("call|" + room)). Fields and push: format §6.1, §8.',
      signer: { ed: b64u(signer.pub.ed), pq: b64u(signer.pub.pq) },
      record,
      sig: hsign(signer.sign, 'epoch', record, 'deterministic'),
      space,
      k1: b64u(k1),
      k2: b64u(k2),
      commit2: b64u(await commitOf(k2, space, 2)),
      sub: {
        field: b64u(await subBytes(k2, space, 2, 'field')),
        file: b64u(await subBytes(k2, space, 2, 'file')),
        push: b64u(await subBytes(k2, space, 2, 'push')),
        call: b64u(await subBytes(k2, space, 2, 'call')),
      },
      callKeyRoom1: b64u(await callKeyOf(k2, space, 2, 'room-1')),
      prevCt: { iv: b64u(prevIv), value: prevCt },
      field: { name: 'item:1:text', text: 'milk', iv: b64u(fieldIv), sealed: sealedField },
      push: { iv: b64u(pushIv), text: { title: 'Reminder', body: 'Buy milk', url: '/lists/abc' }, sealed: push },
    };
  }
  {
    const rng = r('file');
    const containerRaw = rng(32);
    const container = await importAesKey(containerRaw);
    const size = 2 * 65536 + 100;
    const plain = Uint8Array.from({ length: size }, (_, i) => i % 251);
    const file = encryptFile(new Blob([plain]), container, { rng });
    const cipher = await file.slice(0, file.size);
    out['file'] = {
      note: 'plaintext byte i = i mod 251, 2 * 65536 + 100 bytes (three segments, the last short). The DRBG gives, in order: fileId 16, nonce prefix 7, key iv 12, file key 32.',
      containerKey: b64u(containerRaw),
      plainSize: size,
      cipherSize: cipher.length,
      header: b64u(cipher.slice(0, HEADER_BYTES)),
      cipherSha256: b64u(sha256(cipher)),
      lastTag: b64u(cipher.slice(cipher.length - 16)),
    };
  }
  {
    const rng = r('safety');
    const a = genKeys(newGen(1, 1, rng));
    const b = genKeys(newGen(1, 1, rng));
    const ba = makeBundle('asha', a);
    const bb = makeBundle('ben', b);
    out['safety'] = {
      note: 'id = SHA-256(L("safety") || utf8(user) || gen1.ed || SHA-256(gen1.pq)); number = SHA-256(low id || high id); its first 30 bytes as six 5-byte big-endian chunks, each mod 10^10 written as two groups of five digits (format §4 says 5 bytes per group, which needs 60 bytes; see docs/build-notes/e2ee-built-B.md Requests). qr = "aird-safety:1:" + b64u(low id || high id)',
      asha: { ed: ba.ed, pq: ba.pq },
      ben: { ed: bb.ed, pq: bb.pq },
      ...safetyNumberOf(safetyId('asha', ba), safetyId('ben', bb)),
    };
  }
  {
    const first = { seq: 1, user: 'asha', kind: 'account', subject: '1', body: b64u(sha256(new Uint8Array(0))), prev: '', at: 1766188800000 };
    const second = { ...first, seq: 2, kind: 'device-add', subject: 'AAAAAAAAAAAAAAAAAAAAAA', prev: logEntryHash(first) };
    out['log'] = { note: "builder A's vector (docs/build-notes/e2ee-built-A.md §2)", first: { ...first, hash: logEntryHash(first) }, second: { ...second, hash: logEntryHash(second) } };
  }
  {
    const seed = new Uint8Array(32).fill(1);
    const path = '/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve';
    const body = '{"via":"passphrase"}';
    out['request'] = {
      note: "builder A's vector: X-Aird-Device-Sig = ts + '.' + b64u(Ed25519(L('req|' + METHOD + '|' + pathAndQuery + '|' + ts + '|' + b64u(SHA-256(body)))))",
      edSeed: b64u(seed),
      ed: b64u(edPublic(seed)),
      method: 'POST',
      path,
      ts: 1766188800000,
      body,
      header: deviceSig(seed, 'POST', path, utf8(body), 1766188800000),
    };
  }
  {
    const rng = r('kit-blob');
    const text = 'Aird recovery kit\nabandon ability …\n';
    const blob = await lockKit(text, 'ABCDE-FGHJK', { rng, params: WEAK });
    expect(await unlockKit(blob, 'abcde fghjk', true)).toBe(text);
    out['kitBlob'] = { note: 'key = Argon2id(code upper-cased, spaces and dashes removed, NFKC); TEST PARAMETERS ONLY', code: 'ABCDE-FGHJK', text, blob };
  }
  {
    // The kit secret is fixed (bytes 00..1f); the signer, the AMK and the wrap's randomness come from the DRBG.
    const secret = Uint8Array.from({ length: 32 }, (_, i) => i);
    const words = secretToWords(secret);
    const pair = await unlockKeyPair('admin', secret);
    const id = kid(pair.publicKey);
    const created = 1766188800000;
    const rng = r('admin-key');
    const signer = genKeys(newGen(3, created, rng));
    const record = { v: 1, id, pub: b64u(pair.publicKey), created, by: 'root', gen: 3 } as const;
    const sig = hsign(signer.sign, 'admin-key', record, 'deterministic');
    expect(hverify(signer.pub, 'admin-key', record, sig)).toBe(true);
    const amk = rng(32);
    const lock = await adminUnlock('asha', record, amk, signer, created, rng, 'deterministic');
    const ctx = amkContext('asha', 'admin', id);
    expect(b64u(await unwrap(pair.secretKey, lock.wrap, ctx))).toBe(b64u(amk));
    out['adminKey'] = {
      note: 'admin recovery key (format §3.2): the kit is 32 bytes shown as 24 BIP-39 words; seed = HKDF(secret, "", L("unlock|admin")); pair = X-Wing keygen(seed); id = kid(pub). The record is signed hsign(by gen keys, "admin-key", record); the key log body is b64u(SHA-256(canon(record))). The admin lock is an unlock of kind admin (params.created = when it was made) wrapping the AMK to pub with ctx and signed by the person ("unlock"). To keep this vector short, one key set (signer) signs both the record as root and the lock as asha.',
      secret: b64u(secret),
      words,
      seed: b64u(await hkdf(secret, null, L('unlock|admin'))),
      pubSha256: b64u(sha256(pair.publicKey)),
      kid: id,
      ctx,
      kitText: adminKitText(words, { host: 'aird.test', id, created }),
      signer: { gen: 3, ed: b64u(signer.pub.ed), pq: b64u(signer.pub.pq) },
      record,
      sig,
      logBody: logBody(record),
      amk: b64u(amk),
      lock,
    };
  }
  return out;
}

async function node(): Promise<{ fs: Fs; write: boolean } | null> {
  try {
    const fs = (await import(/* @vite-ignore */ NODE_FS)) as Fs;
    const proc = (await import(/* @vite-ignore */ NODE_PROCESS)) as { env: Record<string, string | undefined> };
    return { fs, write: proc.env['E2EE_WRITE_VECTORS'] === '1' || !fs.existsSync(FILE) };
  } catch {
    return null;
  }
}

describe('vectors.json', () => {
  it('is what the library makes today', async () => {
    const made = JSON.parse(JSON.stringify(await makeVectors())) as Record<string, unknown>;
    // Builder A's numbers, written by hand: these must hold whatever the file says.
    const log = made['log'] as { first: { hash: string }; second: { hash: string } };
    expect(log.first.hash).toBe('lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps');
    expect(log.second.hash).toBe('jQ7e7-Qmle2wAm5pc2A2NJKIPLP0wu4GDXFMD87WU2g');
    // The optional `why` is hashed when present (docs/build-notes/e2ee-built-A.md §2, the server's test_wire.py).
    const first = { seq: 1, user: 'asha', kind: 'account', subject: '1', body: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU', prev: '', at: 1766188800000 };
    const left = { ...first, seq: 2, kind: 'device-remove', subject: 'AAAAAAAAAAAAAAAAAAAAAA', prev: log.first.hash, why: 'left' };
    expect(logEntryHash(left)).toBe('Ro0WSMMXKlRpRmJ5qqAlNFr7o5JEYjFvRTXpTBnmOEk');
    const request = made['request'] as { ed: string; header: string };
    expect(request.ed).toBe('iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w');
    expect(request.header).toBe('1766188800000._G1hOhgtbcbBYqsVepBmaSuRNYXSV_o0wr4E3p-DlxouB9PyMGHYw-AyYdFLL_TNKuYAw499MgphPiIe2dx4Bw');
    // The admin key from kit bytes 00..1f (docs/e2ee-admin-recovery.md §6), whatever the file says.
    const adminKey = made['adminKey'] as { kid: string; ctx: string; words: string[] };
    expect(adminKey.ctx).toBe(`amk|asha|admin|${adminKey.kid}`);
    expect(adminKey.words.slice(0, 3)).toEqual(['abandon', 'amount', 'liar']);
    const env = await node();
    if (!env) return;
    if (env.write) {
      env.fs.writeFileSync(FILE, JSON.stringify(made, null, 1) + '\n');
      return;
    }
    expect(made).toEqual(JSON.parse(env.fs.readFileSync(FILE, 'utf8')));
  }, 60_000);
});
