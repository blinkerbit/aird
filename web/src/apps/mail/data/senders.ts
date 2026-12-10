// Blocked and safe senders, and masked addresses: Stalwart's own settings
// objects (x:BlockedSender, x:SafeSender, x:MaskedEmail). They have no
// /changes, so the page keeps the last list it read and re-reads after a change.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';

export type SenderList = 'x:BlockedSender' | 'x:SafeSender';

export interface SenderEntry {
  readonly id: string;
  readonly address: string;
}

export interface MaskedEmail {
  readonly id: string;
  readonly email: string;
  readonly description?: string;
  readonly forDomain?: string;
  readonly state?: string;
  readonly createdAt?: string;
  readonly lastMessageAt?: string;
}

/** "type\naccount" → entries as last read. */
export const senderLists = signal<ReadonlyMap<string, readonly SenderEntry[]>>(new Map());

function setError(method: string, result: Record<string, unknown> | undefined, field: 'notCreated' | 'notDestroyed' | 'notUpdated'): void {
  const failed = result?.[field] as Record<string, { type?: string; description?: string }> | undefined;
  const first = failed ? Object.values(failed)[0] : undefined;
  if (first) throw new Error(first.description || `${method}: ${first.type ?? 'refused'}`);
}

export async function readSenders(list: SenderList, account: string): Promise<readonly SenderEntry[]> {
  const [result] = await getEngine().jmap([[`${list}/get`, { accountId: account, ids: null }]]);
  const entries = ((result?.list as readonly SenderEntry[] | undefined) ?? []).map((item) => ({ id: item.id, address: item.address }));
  senderLists.value = new Map(senderLists.value).set(`${list}\n${account}`, entries);
  return entries;
}

export async function addSenders(list: SenderList, account: string, addresses: readonly string[]): Promise<void> {
  const known = new Set((senderLists.value.get(`${list}\n${account}`) ?? (await readSenders(list, account))).map((item) => item.address.toLowerCase()));
  const fresh = [...new Set(addresses.map((address) => address.trim().toLowerCase()))].filter((address) => address && !known.has(address));
  if (!fresh.length) return;
  const create = Object.fromEntries(fresh.map((address, index) => [`s${index}`, { address }]));
  const [result] = await getEngine().jmap([[`${list}/set`, { accountId: account, create }]]);
  setError(`${list}/set`, result, 'notCreated');
  await readSenders(list, account);
}

export async function removeSenders(list: SenderList, account: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const [result] = await getEngine().jmap([[`${list}/set`, { accountId: account, destroy: ids }]]);
  setError(`${list}/set`, result, 'notDestroyed');
  await readSenders(list, account);
}

export async function readMasked(account: string): Promise<readonly MaskedEmail[]> {
  const [result] = await getEngine().jmap([['x:MaskedEmail/get', { accountId: account, ids: null }]]);
  return (result?.list as readonly MaskedEmail[] | undefined) ?? [];
}

/** A new random address that delivers here. */
export async function createMasked(account: string, fields: { description?: string; forDomain?: string }): Promise<MaskedEmail | null> {
  const [result] = await getEngine().jmap([['x:MaskedEmail/set', { accountId: account, create: { m: fields } }]]);
  setError('x:MaskedEmail/set', result, 'notCreated');
  const created = (result?.created as Record<string, MaskedEmail> | undefined)?.m;
  if (!created) return null;
  const all = await readMasked(account);
  return all.find((item) => item.id === created.id) ?? created;
}

export async function updateMasked(account: string, id: string, patch: Record<string, unknown>): Promise<void> {
  const [result] = await getEngine().jmap([['x:MaskedEmail/set', { accountId: account, update: { [id]: patch } }]]);
  setError('x:MaskedEmail/set', result, 'notUpdated');
}

export async function destroyMasked(account: string, id: string): Promise<void> {
  const [result] = await getEngine().jmap([['x:MaskedEmail/set', { accountId: account, destroy: [id] }]]);
  setError('x:MaskedEmail/set', result, 'notDestroyed');
}
