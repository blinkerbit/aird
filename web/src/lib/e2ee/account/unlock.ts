// Unlocking a new device (docs/e2ee-api.md §2.2): with the passphrase, a
// passkey or the recovery kit. Each opens the AMK from its unlock method, then
// the device approves itself (format §3, "Approving yourself").
import { fromB64u } from '../crypto/bytes';
import { OpenError } from '../crypto/aead';
import { checkArgon2Params } from '../crypto/argon2';
import { e2eeHost, e2eeUser } from '../config';
import { E2EEError } from '../errors';
import type { MeInfo, Unlock } from '../types';
import { wordsToSecret } from './kit';
import { passphraseSecret } from './methods';
import { evaluatePasskey } from './passkey';
import { selfApprove } from './open';
import { freshMe } from './setup';
import { openUnlock } from './unlocks';

async function context(): Promise<{ user: string; me: MeInfo }> {
  const user = e2eeUser();
  if (!user) throw new E2EEError('disabled');
  const me = await freshMe();
  if (me.state !== 'on') throw new E2EEError('no_unlock', 'e2ee: encryption is not on for this account');
  return { user, me };
}

function methodsOf(me: MeInfo, kind: Unlock['kind']): Unlock[] {
  return (me.unlocks ?? []).filter((unlock) => unlock.kind === kind);
}

async function openOrRefuse(user: string, unlock: Unlock, secret: Uint8Array): Promise<Uint8Array> {
  try {
    return await openUnlock(user, unlock, secret);
  } catch (error) {
    if (error instanceof OpenError) throw new E2EEError('wrong_secret');
    throw error;
  } finally {
    secret.fill(0);
  }
}

export async function unlockWithPassphrase(passphrase: string): Promise<void> {
  const { user, me } = await context();
  const unlock = methodsOf(me, 'passphrase')[0];
  if (!unlock) throw new E2EEError('no_unlock');
  const params = checkArgon2Params(unlock.params);
  const secret = await passphraseSecret(passphrase, fromB64u(unlock.params['salt'], 16), params);
  await selfApprove(user, await openOrRefuse(user, unlock, secret), me, 'passphrase');
}

export async function unlockWithKit(wordsOrText: string): Promise<void> {
  const { user, me } = await context();
  const unlock = methodsOf(me, 'recovery').find((u) => u.id === 'kit');
  if (!unlock) throw new E2EEError('no_unlock');
  let secret: Uint8Array;
  try {
    secret = wordsToSecret(wordsOrText);
  } catch {
    throw new E2EEError('bad_kit');
  }
  await selfApprove(user, await openOrRefuse(user, unlock, secret), me, 'kit');
}

export async function unlockWithPasskey(): Promise<void> {
  const { user, me } = await context();
  const unlocks = methodsOf(me, 'passkey');
  if (!unlocks.length) throw new E2EEError('no_unlock');
  const { credentialId, secret } = await evaluatePasskey(unlocks, e2eeHost());
  const unlock = unlocks.find((u) => u.id === credentialId);
  if (!unlock) throw new E2EEError('wrong_secret');
  await selfApprove(user, await openOrRefuse(user, unlock, secret), me, 'passkey');
}
