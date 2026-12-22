// /api/mail/e2ee (aird/next/mail/e2ee/handlers.py), through lib/e2ee's
// keysRequest: every call carries this device's id, and writes its signature.
import type { E2EELib } from '@kit/e2ee/lib';
import type { Attestation, MailKeyAlgo } from './format';

export interface MailKey {
  readonly fp: string;
  readonly algo: MailKeyAlgo;
  readonly publicKey: string;
  /** The private key, sealed in the person's self space. */
  readonly sealed: string;
  readonly created: number;
  /** Stalwart encrypted to it at some point: mail may need it. */
  readonly used: boolean;
}

export interface MailE2EEState {
  readonly state: 'on' | 'off';
  /** The person's account keys are on (needed to make or open a mail key). */
  readonly ready: boolean;
  /** Aird can reach the mail server's admin side. */
  readonly available: boolean;
  readonly mailbox: boolean;
  readonly address: string;
  /** The key Stalwart encrypts to now ('' while off). */
  readonly fp: string;
  readonly keyType: string;
  readonly warnings: readonly string[];
  /** Older mail is to be encrypted too (this browser does it). */
  readonly existing: boolean;
  readonly onAt: number | null;
  readonly offAt: number | null;
  readonly keys: readonly MailKey[];
  readonly shared: 'not_supported';
}

export interface PublishedKey {
  readonly address: string;
  readonly user: string;
  readonly fp: string;
  readonly algo: MailKeyAlgo;
  readonly publicKey: string;
  readonly attest: Attestation;
}

type Lib = Pick<E2EELib, 'keysRequest'>;

export function getState(lib: Lib): Promise<MailE2EEState> {
  return lib.keysRequest<MailE2EEState>('GET', '/api/mail/e2ee');
}

export function setExisting(lib: Lib, want: boolean): Promise<MailE2EEState> {
  return lib.keysRequest<MailE2EEState>('POST', '/api/mail/e2ee/existing', { want });
}

/** Published keys of the Aird addresses among `addresses` whose owners have the switch on. */
export async function lookup(lib: Lib, addresses: readonly string[]): Promise<readonly PublishedKey[]> {
  if (!addresses.length) return [];
  const query = addresses.map((address) => `a=${encodeURIComponent(address)}`).join('&');
  const answer = await lib.keysRequest<{ keys: readonly PublishedKey[] }>('GET', `/api/mail/e2ee/lookup?${query}`);
  return answer.keys;
}
