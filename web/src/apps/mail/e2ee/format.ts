// "Encrypt my stored mail": the names and shapes the browser, the server
// (aird/next/mail/e2ee) and Profile → Mail (apps/profile/pages/mail-e2ee,
// which keeps its own copy because sections don't import each other) agree on.
//
//   sealed private key   space('self:<user>').sealJSON(KEY_FIELD, {v: 1, fp, armored})
//   attestation          record {v:1, user, address, fp, keyHash, gen, at},
//                        sig = hsign(account gen keys, ATTEST_LABEL, record)
//   stored mail          PGP/MIME (RFC 3156): multipart/encrypted with an
//                        application/pgp-encrypted control part
//
// Keep this file tiny: the list, reader and composer import it on first load.

export const KEY_FIELD = 'mail:pgp';
export const ATTEST_LABEL = 'mail-pgp';
export const PGP_CONTROL = 'application/pgp-encrypted';
/** What the server asks to have typed before it turns the switch on. */
export const CONFIRM_WORD = 'ENCRYPT';

export type MailKeyAlgo = 'curve25519-v6' | 'curve25519-v4' | 'mlkem768-x25519';

/** The value sealed in the self space. */
export interface SealedMailKey {
  readonly v: 1;
  readonly fp: string;
  readonly armored: string;
}

export interface AttestRecord {
  readonly v: 1;
  readonly user: string;
  readonly address: string;
  readonly fp: string;
  readonly keyHash: string;
  readonly gen: number;
  readonly at: number;
}

export interface Attestation {
  readonly record: AttestRecord;
  readonly sig: { readonly ed: string; readonly pq: string };
}

/** A part as Email/get lists it (only what is looked at here). */
interface PartLike {
  readonly type?: string | null;
}

/** Whether a message's attachments show it is PGP/MIME encrypted. */
export function isPgpMime(parts: readonly PartLike[] | null | undefined): boolean {
  return !!parts?.some((part) => (part.type ?? '').toLowerCase() === PGP_CONTROL);
}
