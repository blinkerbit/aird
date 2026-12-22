// Account rotation (format §3.1): a new generation and a new AMK, the keyring
// sealed again, the AMK wrapped again for every unlock method and every
// remaining active device, all in one POST /api/keys/rotate. The server then
// marks every space the person is in for a new epoch (the grants worker does
// those). Only methods and devices this account signed are carried over, so a
// method or device the server slipped in never gets the new AMK.
import { getPeople, postRotate } from '../api';
import { fromB64u } from '../crypto/bytes';
import { randomBytes } from '../crypto/random';
import { hverify } from '../crypto/sign';
import { E2EEError } from '../errors';
import type { DeviceInfo, DeviceRecord, HybridSig } from '../types';
import { makeBundle, newGen, sealKeyring, signBundle, type Keyring } from './keyring';
import { becomeOn, deviceCert, deviceWrap } from './open';
import { requireSession } from './session';
import { freshMe } from './setup';
import { refreshState } from './start';
import { rewrapUnlock, unlockSigOk } from './unlocks';

let running: Promise<void> | null = null;

function certifiedByUs(keyring: Keyring, record: DeviceRecord, cert: HybridSig | null | undefined): boolean {
  return keyring.plain.gens.some((g) => hverify(keyring.gen(g.gen)!.pub, 'device', record, cert));
}

function activeDevices(devices: readonly DeviceInfo[] | undefined): { record: DeviceRecord; cert: HybridSig | null | undefined }[] {
  return (devices ?? []).filter((d) => d.state === 'active' && d.record).map((d) => ({ record: d.record!, cert: d.cert }));
}

async function rotate(): Promise<void> {
  const session = requireSession();
  const { user, keyring, device } = session;
  const me = await freshMe();
  const now = Date.now();
  const previous = keyring.newest();
  const next = keyring.withGen(newGen(previous.gen + 1, now));
  const keys = next.newest();
  const amk = randomBytes(32);
  const bundle = signBundle(makeBundle(user, keys), keys, previous);
  const sealed = await sealKeyring(amk, next.plain);

  const unlocks = [];
  for (const unlock of me.unlocks ?? []) {
    if (!unlockSigOk(user, unlock, keyring)) throw new E2EEError('unlock_unsigned', `e2ee: unlock ${unlock.kind}/${unlock.id} is not signed by this account`);
    unlocks.push({ kind: unlock.kind, id: unlock.id, unlock: await rewrapUnlock(user, unlock, amk) });
  }

  let active = activeDevices(me.devices);
  if ((me.devices ?? []).some((d) => d.state === 'active' && !d.record)) {
    // /api/keys/me without records: the key log's answer has them.
    const mine = (await getPeople([user])).find((p) => p.user === user);
    active = (mine?.devices ?? []).filter((d) => d.state !== 'removed').map((d) => ({ record: d.record, cert: d.cert }));
  }
  const devices = [];
  for (const { record, cert } of active) {
    if (record.user !== user) throw new E2EEError('device_unknown');
    if (record.id !== device.id && !certifiedByUs(keyring, record, cert)) throw new E2EEError('device_unknown', `e2ee: device ${record.id} is not certified by this account`);
    fromB64u(record.enc, 1216);
    devices.push({ id: record.id, wrap: await deviceWrap(user, record, amk), cert: deviceCert(keys, record) });
  }
  if (!devices.some((d) => d.id === device.id)) {
    devices.push({ id: device.id, wrap: await deviceWrap(user, device.record, amk), cert: deviceCert(keys, device.record) });
  }

  await postRotate({ bundle, keyring: sealed, unlocks, devices });
  await becomeOn(user, device, amk, next);
  await refreshState().catch(() => undefined);
}

/** Rotate the account now (one at a time). */
export function rotateNow(): Promise<void> {
  running ??= rotate().finally(() => {
    running = null;
  });
  return running;
}
