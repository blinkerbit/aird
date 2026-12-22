// Checking an opened keyring before it is used or kept (after every unlock:
// passphrase, kit, passkey, this device's wrap, an approval). An AMK only
// proves someone wrapped it for one of our public keys; a server could wrap a
// keyring of its own to an unlock's public key. So the keyring must be the
// account the server publishes and logs:
//   - every generation's public keys, derived from the opened seeds, equal the
//     bundles in /me and in the verified key log (format §2, §4);
//   - the person's own log chain verifies, with each bundle's self and prev
//     signatures, from generation 1 with no reset inside;
//   - every unlock method is signed by one of these generations and is the
//     one the log last set;
//   - this device's pin for the person, if it has one, still matches.
// Anything else is E2EEError('key_change'), and the caller keeps nothing.
import { E2EEError } from '../errors';
import { forgetPeople, loadPerson } from '../people';
import { logBody, newestFact, type LogFacts } from '../people/log';
import { identityPin } from '../people/verify';
import { putPin } from '../store';
import type { Bundle, MeInfo, Unlock } from '../types';
import { makeBundle, type Keyring } from './keyring';
import { unlockSigOk } from './unlocks';

function refuse(why: string): never {
  throw new E2EEError('key_change', `e2ee: your keys don't match what the server publishes (${why})`);
}

const sameKeys = (a: Bundle, b: Bundle): boolean => a.user === b.user && a.gen === b.gen && a.enc === b.enc && a.ed === b.ed && a.pq === b.pq;

/** The keyring's generations against a list of published bundles: the same generations, the same keys. */
function matchBundles(user: string, keyring: Keyring, published: readonly Bundle[], where: string): void {
  if (published.length !== keyring.plain.gens.length) refuse(`${where}: ${published.length} generations, the keyring has ${keyring.plain.gens.length}`);
  for (const bundle of published) {
    const keys = keyring.gen(bundle.gen);
    if (!keys || !sameKeys(makeBundle(user, keys), bundle)) refuse(`${where}: generation ${bundle.gen}`);
  }
}

function withoutWrap(unlock: Unlock): Omit<Unlock, 'wrap'> {
  const { v, kind, id, params, pub, sig } = unlock;
  return sig ? { v, kind, id, params, pub, sig } : { v, kind, id, params, pub };
}

function checkUnlocks(user: string, keyring: Keyring, unlocks: readonly Unlock[], facts: LogFacts): void {
  for (const unlock of unlocks) {
    const name = `${unlock.kind}/${unlock.id}`;
    if (!unlockSigOk(user, unlock, keyring)) refuse(`unlock ${name} is not signed by this account`);
    const last = newestFact(facts, ['unlock-set', 'unlock-remove'], name);
    if (last?.kind !== 'unlock-set' || last.body !== logBody(withoutWrap(unlock))) refuse(`unlock ${name} is not the one in the key log`);
  }
}

/** Throws E2EEError('key_change') unless `keyring` is the account `me` and the key log describe. */
export async function checkOwnKeyring(user: string, keyring: Keyring, me: MeInfo): Promise<void> {
  if (keyring.user !== user) refuse('another person');
  matchBundles(user, keyring, (me.bundles ?? []).map((b) => b.bundle), '/me');
  // Every page of the log (from this device's pinned head when it has one), checked and compared with the pin.
  const { person } = await loadPerson(user);
  if (person.state !== 'on') refuse('not in the key log');
  if (person.broken) refuse(person.broken);
  if (person.resetInChain || person.identity?.gen !== 1) refuse('the chain does not start at generation 1');
  matchBundles(user, keyring, person.bundles, 'key log');
  checkUnlocks(user, keyring, me.unlocks ?? [], person.facts);
  if (person.change) refuse(`this device knew other keys for you (${person.change.kind})`);
  forgetPeople(user);
}

/** After this device made the account (setup or reset): pin it, replacing any earlier pin. */
export async function pinOwnAccount(user: string, gen1: Bundle): Promise<void> {
  await putPin({ user, gen1: identityPin(gen1), logHash: '', logSeq: 0, seenAt: Date.now() });
  forgetPeople(user);
}
