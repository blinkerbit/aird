// Timings for docs/build-notes/e2ee-built-B.md, only when E2EE_PERF=1 (skipped otherwise).
import { describe, expect, it } from 'vitest';
import { importAesKey } from './crypto/aead';
import { argon2idHere, ARGON2_PARAMS } from './crypto/argon2';
import { kemKeyPair, unwrap, wrap } from './crypto/kem';
import { testDrbg } from './crypto/random';
import { hsign, hverify, signPublic } from './crypto/sign';
import { encryptFile } from './files/encrypt';
import { decryptBlob } from './files/decrypt';

const NODE_PROCESS = 'node:process';
const env = ((await import(/* @vite-ignore */ NODE_PROCESS)) as { env: Record<string, string | undefined> }).env;
const rng = testDrbg('perf');
// eslint-disable-next-line no-console -- this file exists to print timings
const report = (line: string) => console.log(line);

async function time(name: string, n: number, fn: () => unknown): Promise<void> {
  await fn();
  const start = performance.now();
  for (let i = 0; i < n; i++) await fn();
  report(`${name}: ${((performance.now() - start) / n).toFixed(2)} ms`);
}

describe.runIf(env['E2EE_PERF'] === '1')('performance', () => {
  it('measures', async () => {
    const pair = kemKeyPair(rng(32));
    const secret = rng(32);
    const w = await wrap(pair.publicKey, secret, 'ctx');
    await time('kem keygen', 20, () => kemKeyPair(rng(32)));
    await time('wrap', 50, () => wrap(pair.publicKey, secret, 'ctx'));
    await time('unwrap', 50, () => unwrap(pair.secretKey, w, 'ctx'));
    const seeds = { ed: rng(32), pq: rng(32) };
    const pub = signPublic(seeds);
    const obj = { v: 1, user: 'asha', record: 'x'.repeat(200) };
    const sig = hsign(seeds, 'epoch', obj);
    await time('hsign', 30, () => hsign(seeds, 'epoch', obj));
    await time('hverify', 30, () => hverify(pub, 'epoch', obj, sig));
    await time('argon2id m=64MiB t=3', 2, () => argon2idHere(new Uint8Array(10), rng(16), ARGON2_PARAMS));
    const key = await importAesKey(rng(32));
    const size = 64 * 1024 * 1024;
    const plain = new Uint8Array(size);
    const file = encryptFile(new Blob([plain]), key);
    let start = performance.now();
    const cipher = new Blob([(await file.slice(0, file.size)) as Uint8Array<ArrayBuffer>]);
    const enc = performance.now() - start;
    start = performance.now();
    const back = await decryptBlob(cipher, key);
    const dec = performance.now() - start;
    report(`file 64 MiB: encrypt ${(size / 1048576 / (enc / 1000)).toFixed(0)} MiB/s, decrypt ${(size / 1048576 / (dec / 1000)).toFixed(0)} MiB/s`);
    expect(back.size).toBe(size);
  }, 300_000);
});
