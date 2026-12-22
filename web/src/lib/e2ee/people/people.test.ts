// Checking other people's keys (format §4): the log chain, bundle signatures,
// device certs, the log matching the bundles, pins (first sight, a reset, a
// log that shrinks or forks) and safety numbers.
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { b64u } from '../crypto/bytes';
import { testDrbg } from '../crypto/random';
import { hsign } from '../crypto/sign';
import { Keyring, makeBundle, newGen, signBundle } from '../account/keyring';
import { wipeStore } from '../store';
import type { LogEntry, PersonAnswer } from '../api';
import type { DeviceRecord, SignedBundle } from '../types';
import { logBody, logEntryHash, checkChain } from './log';
import { acceptPin, checkPin, pendingChanges } from './pins';
import { safetyId, safetyNumberOf } from './safety';
import { verifyPerson } from './verify';

const rng = testDrbg('people.test');

function chain(user: string, items: { kind: string; subject: string; about: unknown }[]): LogEntry[] {
  const out: LogEntry[] = [];
  for (const [i, item] of items.entries()) {
    const entry = { seq: i + 1, user, kind: item.kind, subject: item.subject, body: logBody(item.about), prev: out[i - 1]?.hash ?? '', at: 1000 + i };
    out.push({ ...entry, hash: logEntryHash(entry) });
  }
  return out;
}

function account(user: string, gens = 1) {
  let keyring = new Keyring({ v: 1, user, gens: [newGen(1, 1, rng)] });
  const bundles: SignedBundle[] = [signBundle(makeBundle(user, keyring.newest()), keyring.newest(), null, 'deterministic')];
  for (let g = 2; g <= gens; g++) {
    const previous = keyring.newest();
    keyring = keyring.withGen(newGen(g, g, rng));
    bundles.push(signBundle(makeBundle(user, keyring.newest()), keyring.newest(), previous, 'deterministic'));
  }
  const record: DeviceRecord = { v: 1, user, id: b64u(rng(16)), enc: b64u(rng(1216)), ed: b64u(rng(32)), name: 'Phone', platform: 'web', created: 5 };
  const cert = hsign(keyring.newest().sign, 'device', record, 'deterministic');
  const log = chain(user, [
    { kind: 'account', subject: '1', about: bundles[0]!.bundle },
    ...bundles.slice(1).map((b) => ({ kind: 'rotate', subject: String(b.bundle.gen), about: b.bundle })),
    { kind: 'device-add', subject: record.id, about: record },
  ]);
  const answer: PersonAnswer = { user, state: 'on', bundles, devices: [{ record, cert }], log };
  return { keyring, bundles, record, cert, log, answer };
}

beforeEach(async () => {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  await wipeStore();
});

describe('the key log', () => {
  it("matches builder A's vector (docs/build-notes/e2ee-built-A.md §2)", () => {
    const first = { seq: 1, user: 'asha', kind: 'account', subject: '1', body: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU', prev: '', at: 1766188800000 };
    expect(logEntryHash(first)).toBe('lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps');
    const second = { ...first, seq: 2, kind: 'device-add', subject: 'AAAAAAAAAAAAAAAAAAAAAA', prev: logEntryHash(first) };
    expect(logEntryHash(second)).toBe('jQ7e7-Qmle2wAm5pc2A2NJKIPLP0wu4GDXFMD87WU2g');
  });

  it('refuses a broken chain, a changed entry and entries out of order', () => {
    const { log } = account('asha');
    expect(checkChain('asha', log).ok).toBe(true);
    expect(checkChain('asha', [log[0]!, { ...log[1]!, prev: 'x' }]).ok).toBe(false);
    expect(checkChain('asha', [{ ...log[0]!, at: 1 }, log[1]!]).ok).toBe(false);
    expect(checkChain('asha', [log[0]!, { ...log[1]!, seq: 1 }]).ok).toBe(false);
    expect(checkChain('ben', log).ok).toBe(false);
  });
});

describe('verifyPerson', () => {
  it('accepts a good answer through rotations', () => {
    const { answer, bundles, record } = account('asha', 3);
    const person = verifyPerson(answer);
    expect(person.broken).toBeNull();
    expect(person.newest?.gen).toBe(3);
    expect(person.identity).toEqual(bundles[0]!.bundle);
    expect([...person.devices.keys()]).toEqual([record.id]);
  });

  it('a bad self signature, a forged device cert, or a bundle missing from the log is broken', () => {
    const a = account('asha');
    const other = account('mallory');
    expect(verifyPerson({ ...a.answer, bundles: [{ ...a.bundles[0]!, self: other.bundles[0]!.self }] }).broken).toMatch(/self-signed/);
    expect(verifyPerson({ ...a.answer, devices: [{ record: a.record, cert: other.cert }] }).broken).toMatch(/cert/);
    expect(verifyPerson({ ...a.answer, log: a.log.slice(1).map((e) => ({ ...e })) }).broken).toBeTruthy();
    const b = account('asha', 2);
    expect(verifyPerson({ ...b.answer, log: b.log.filter((e) => e.kind !== 'rotate') }).broken).toBeTruthy();
  });

  it('a generation not signed by the one before counts as a reset inside the chain', () => {
    const a = account('asha', 2);
    const unchained = { ...a.bundles[1]!, prev: a.bundles[1]!.self };
    const person = verifyPerson({ ...a.answer, bundles: [a.bundles[0]!, unchained] });
    expect(person.resetInChain).toBe(true);
    expect(person.identity?.gen).toBe(2);
  });

  it('keeps removed devices apart, removed as of the earlier of the log and the server', () => {
    const a = account('asha');
    const removedLog = [...a.log];
    const entry = { seq: removedLog.length + 1, user: 'asha', kind: 'device-remove', subject: a.record.id, body: logBody(a.record), prev: removedLog.at(-1)!.hash, at: 7000 };
    removedLog.push({ ...entry, hash: logEntryHash(entry) });
    const served = { ...a.answer, log: removedLog, devices: [{ record: a.record, cert: a.cert, state: 'removed' as const, removedAt: 9000 }] };
    const person = verifyPerson(served);
    expect(person.broken).toBeNull();
    expect(person.devices.size).toBe(0);
    expect(person.removed.get(a.record.id)?.removedAt).toBe(7000);
    expect(verifyPerson({ ...served, devices: [{ record: a.record, cert: a.cert, removedAt: 9000, state: 'removed' as const }], log: a.log }).removed.get(a.record.id)?.removedAt).toBe(9000);
    // Still listed as active after the log removed it: broken.
    expect(verifyPerson({ ...served, devices: [{ record: a.record, cert: a.cert }] }).broken).toMatch(/not in the log/);
    // A removed device with a cert from someone else is dropped, not trusted.
    const other = account('mallory');
    expect(verifyPerson({ ...served, devices: [{ record: a.record, cert: other.cert, state: 'removed' as const, removedAt: 1 }] }).removed.size).toBe(0);
  });

  it('someone who is off has no keys and nothing broken', () => {
    expect(verifyPerson({ user: 'ben', state: 'off' })).toMatchObject({ state: 'off', broken: null, newest: null });
  });
});

describe('pins', () => {
  it('pins on first sight, then flags a reset, a shrunk log and a fork until accepted', async () => {
    const a = account('asha', 2);
    const person = verifyPerson(a.answer);
    expect((await checkPin(person)).change).toBeNull();
    expect((await checkPin(person)).change).toBeNull();

    const shrunk = { ...a.answer, log: a.log.slice(0, 2) };
    // The newest bundle is still in this shorter log, but the pinned entry is gone.
    // Read whole, the log is now shorter than the pin: once it is final, a shrunk log is a key change.
    expect((await checkPin(verifyPerson(shrunk))).stale).toBe(true);
    expect((await checkPin(verifyPerson(shrunk), { final: true })).change?.kind).toBe('broken');
    expect(await pendingChanges()).toEqual([expect.objectContaining({ user: 'asha', kind: 'broken' })]);
    await acceptPin(person);
    expect(await pendingChanges()).toEqual([]);

    const reset = account('asha');
    const resetLog = chain('asha', [
      ...a.log.map((e) => ({ kind: e.kind, subject: e.subject, about: null })),
      { kind: 'reset', subject: '1', about: reset.bundles[0]!.bundle },
    ]);
    // A real reset continues the log; this one is a new chain, which reads as a fork.
    expect((await checkPin(verifyPerson({ ...reset.answer, log: resetLog }))).change?.kind).toBe('broken');
  });

  it('a new identity with the pinned log intact is a reset', async () => {
    const a = account('asha');
    await checkPin(verifyPerson(a.answer));
    const fresh = account('asha');
    const log = [...a.log];
    const append = (kind: string, subject: string, about: unknown) => {
      const entry = { seq: log.length + 1, user: 'asha', kind, subject, body: logBody(about), prev: log[log.length - 1]!.hash, at: 9000 + log.length };
      log.push({ ...entry, hash: logEntryHash(entry) });
    };
    append('reset', '1', fresh.bundles[0]!.bundle);
    append('device-add', fresh.record.id, fresh.record);
    const person = verifyPerson({ ...fresh.answer, log });
    expect(person.broken).toBeNull();
    expect((await checkPin(person)).change?.kind).toBe('reset');
  });
});

describe('safety numbers', () => {
  it('are the same both ways, 60 digits in 12 groups', () => {
    const a = account('asha').bundles[0]!.bundle;
    const b = account('ben').bundles[0]!.bundle;
    const one = safetyNumberOf(safetyId('asha', a), safetyId('ben', b));
    const two = safetyNumberOf(safetyId('ben', b), safetyId('asha', a));
    expect(one).toEqual(two);
    expect(one.digits).toMatch(/^(\d{5} ){11}\d{5}$/);
    expect(one.qr).toMatch(/^aird-safety:1:[A-Za-z0-9_-]{86}$/);
  });
});
