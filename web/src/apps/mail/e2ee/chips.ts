// An encrypted message's PGP/MIME parts (RFC 3156: the application/pgp-encrypted
// control part and the encrypted payload, usually encrypted.asc) are how it was
// sealed, not files anyone attached. The list row shows "🔒 Encrypted" (./rows)
// instead of chips for them, and the reader lists the files found inside
// (./Extras). Nothing changes with the e2ee flag off.
import { PGP_CONTROL, isPgpMime } from './format';
import { e2eeFlag } from './lib';

interface PartLike {
  readonly type?: string | null;
  readonly name?: string | null;
}

const PAYLOAD_NAME = /\.(asc|pgp|gpg)$/i;

/** One of PGP/MIME's own parts: the control part, or the encrypted payload. */
export function isPgpPart(part: PartLike): boolean {
  const type = (part.type ?? '').toLowerCase();
  if (type === PGP_CONTROL) return true;
  return type === 'application/octet-stream' && (!part.name || PAYLOAD_NAME.test(part.name));
}

/** A list row's file chips, without the PGP/MIME parts of an encrypted message. */
export function withoutPgpParts<T extends PartLike>(email: { readonly attachments?: readonly PartLike[] | null }, files: T[]): T[] {
  if (!files.length || !e2eeFlag() || !isPgpMime(email.attachments)) return files;
  return files.filter((part) => !isPgpPart(part));
}

/** An encrypted message whose only parts are PGP/MIME's own: its list row shows no paperclip. */
export function onlyPgpParts(email: { readonly attachments?: readonly PartLike[] | null }): boolean {
  return e2eeFlag() && isPgpMime(email.attachments) && (email.attachments ?? []).every(isPgpPart);
}

/** Whether a list row shows the paperclip: it has attachments, and they aren't only an encrypted message's own parts. */
export function showsPaperclip(email: { readonly hasAttachment?: boolean | null; readonly attachments?: readonly PartLike[] | null }): boolean {
  return Boolean(email.hasAttachment) && !onlyPgpParts(email);
}

/** What an encrypted message that didn't open here offers to download: its encrypted payload, not the control part. */
export function pgpPayload<T extends PartLike>(parts: readonly T[] | null | undefined): T[] {
  return (parts ?? []).filter((part) => (part.type ?? '').toLowerCase() !== PGP_CONTROL);
}
