// Aird to Aird: when the sender and everyone a message goes to have "Encrypt
// my stored mail" on, the browser encrypts it to their keys (and the
// sender's own, for the Sent copy) before it leaves, so the mail server never
// holds it readable. The saved draft is replaced by an encrypted copy (the
// raw draft, encrypted as PGP/MIME, uploaded and imported into Drafts) and
// that copy is what gets sent; the readable draft is deleted at once.
//
// Not encrypted (sent as today): any Bcc (each Bcc'd person would be listed
// to all), a recipient outside Aird or without the switch, a shared mailbox,
// or this device without keys.
import { getEngine } from '@engine';
import { t } from '@shell';
import { mailAccounts } from '../data/accounts';
import { KEYWORD } from '../data/types';
import type { SendRecipients } from './hooks';
import { keysOn, myUser } from './lib';
import { encryptMessage } from './mime';
import { myKeys } from './mykey';
import { encryptTo } from './pgp';
import { recipientKeys, type RecipientKey } from './recipients';

export interface SendPlan {
  /** Armored public keys to encrypt to: every recipient's and the sender's. */
  readonly keys: readonly string[];
  readonly people: readonly RecipientKey[];
}

function personalAccount(account: string): boolean {
  const found = mailAccounts(getEngine().session.value).find((item) => item.id === account);
  return !!found && found.isPersonal && found.isPrimary;
}

/** Whether this message would be encrypted, and to which keys (null: sent as it is). */
export async function planFor(account: string, recipients: Omit<SendRecipients, 'drafts'>): Promise<SendPlan | null> {
  if (recipients.bcc.length) return null;
  const addresses = [...new Set([...recipients.to, ...recipients.cc].map((item) => item.email.trim().toLowerCase()).filter(Boolean))];
  if (!addresses.length || !personalAccount(account)) return null;
  const lib = await keysOn();
  if (!lib) return null;
  const mine = await myKeys(lib, myUser());
  if (mine.state.state !== 'on' || !mine.current) return null;
  const found = await recipientKeys(lib, addresses);
  const people: RecipientKey[] = [];
  for (const address of addresses) {
    const key = found.get(address);
    if (!key) return null;
    people.push(key);
  }
  return { keys: [...new Set([...people.map((person) => person.publicKey), mine.current])], people };
}

async function rawDraft(account: string, emailId: string): Promise<{ bytes: Uint8Array; mailboxIds: Readonly<Record<string, boolean>> }> {
  const engine = getEngine();
  const [result] = await engine.jmap([['Email/get', { accountId: account, ids: [emailId], properties: ['id', 'blobId', 'mailboxIds'] }]]);
  const email = ((result?.list ?? []) as readonly { blobId?: string; mailboxIds?: Record<string, boolean> }[])[0];
  if (!email?.blobId) throw new Error('draft gone');
  const blob = await engine.download(account, email.blobId, 'draft.eml', 'message/rfc822');
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mailboxIds: email.mailboxIds ?? {} };
}

/** Encrypt the saved draft `emailId` to `keys`; the id of the encrypted draft (the readable one is deleted). */
export async function replaceWithEncrypted(account: string, emailId: string, drafts: string, keys: readonly string[]): Promise<string> {
  const engine = getEngine();
  const raw = await rawDraft(account, emailId);
  const sealed = await encryptMessage(raw.bytes, (inner) => encryptTo(inner, keys));
  const uploaded = await engine.upload(account, new Blob([sealed as Uint8Array<ArrayBuffer>], { type: 'message/rfc822' }));
  const mailboxIds = drafts ? { [drafts]: true } : raw.mailboxIds;
  const [imported] = await engine.jmap([
    ['Email/import', { accountId: account, emails: { e2ee: { blobId: uploaded.blobId, mailboxIds, keywords: { [KEYWORD.draft]: true, [KEYWORD.seen]: true } } } }],
  ]);
  const id = (imported?.created as Record<string, { id?: string }> | undefined)?.e2ee?.id;
  if (!id) throw new Error('not imported');
  await engine.jmap([['Email/set', { accountId: account, destroy: [emailId] }]]).catch(() => undefined);
  return id;
}

/** sealForSend's work (./hooks): the id to send. */
export async function encryptDraft(account: string, emailId: string, recipients: SendRecipients): Promise<string> {
  let plan: SendPlan | null;
  try {
    plan = await planFor(account, recipients);
  } catch {
    // Keys couldn't be looked up and none were known: the composer showed no lock, so it goes as it is.
    return emailId;
  }
  if (!plan) return emailId;
  try {
    return await replaceWithEncrypted(account, emailId, recipients.drafts, plan.keys);
  } catch (error) {
    console.warn('aird mail: encrypting before sending failed', error);
    throw new Error(t('mail.e2ee.sendFailed'));
  }
}
