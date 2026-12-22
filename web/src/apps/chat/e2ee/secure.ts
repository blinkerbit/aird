// Secure Chat's ephemeral keys signed by this device's Ed25519 key
// (docs/build-notes/e2ee-built-D.md "Secure Chat"), instead of the old P-256 identity the
// server served (it could have swapped it). chat-secret.js asks the two hooks
// set here; without them it signs and checks the old way.
//
// The signature is `<deviceId><sig>` (22 + 86 b64u characters, so the server's
// old base64 check takes it), signed as a message of the made-up space
// `secure:<roomId>` (no real space has that kind, so it can't pass for a chat
// message): e 0, iv 'epk', ct '<x>.<y>'. The peer checks it against the
// sender's verified key log; a person who turned encryption on is only
// believed with such a signature.
import { loadLib } from './lib';

interface Epk {
  readonly x?: string;
  readonly y?: string;
}

interface SecureGlobals {
  __AIRD_SECURE_SIGN__?: (roomId: string, epk: Epk, peer?: string) => Promise<string | null>;
  __AIRD_SECURE_VERIFY__?: (peer: string, roomId: string, epk: Epk, sig: string) => Promise<boolean | null>;
}

const g = globalThis as SecureGlobals;
const DEVICE_LEN = 22;
const SIG_LEN = 86;
const B64U = /^[A-Za-z0-9_-]+$/;

const signed = (roomId: string, epk: Epk) => ({ space: `secure:${roomId}`, e: 0, iv: 'epk', ct: `${epk.x ?? ''}.${epk.y ?? ''}` });

async function isOn(user: string): Promise<boolean> {
  const lib = await loadLib();
  return lib.isOn(user).catch(() => false);
}

/**
 * This device's signature for a Secure Chat key, or null (sign the old way)
 * while its keys aren't open here or when `peer` hasn't turned encryption on
 * (their browser checks only the old signature).
 */
export async function signEpk(roomId: string, epk: Epk, peer?: string): Promise<string | null> {
  const lib = await loadLib();
  if (lib.e2ee.state.value !== 'on') return null;
  if (peer && !(await isOn(peer))) return null;
  const { dev, sig } = lib.signMessage(signed(roomId, epk));
  return `${dev}${sig}`;
}

/**
 * Whether `peer` signed this key: true or false for a device signature, and
 * for a person with encryption on; null (check the old way) for someone who
 * hasn't turned it on.
 */
export async function verifyEpk(peer: string, roomId: string, epk: Epk, sig: string): Promise<boolean | null> {
  const lib = await loadLib();
  const ours = sig.length === DEVICE_LEN + SIG_LEN && B64U.test(sig);
  if (!ours) return (await isOn(peer)) ? false : null;
  const verdict = await lib.checkMessageSig({ ...signed(roomId, epk), user: peer, dev: sig.slice(0, DEVICE_LEN), sig: sig.slice(DEVICE_LEN), at: Date.now() }).catch(() => 'bad' as const);
  return verdict === 'ok';
}

/** Let chat-secret.js use device keys (until the returned stop). */
export function hookSecureChat(): () => void {
  g.__AIRD_SECURE_SIGN__ = signEpk;
  g.__AIRD_SECURE_VERIFY__ = verifyEpk;
  return () => {
    delete g.__AIRD_SECURE_SIGN__;
    delete g.__AIRD_SECURE_VERIFY__;
  };
}
