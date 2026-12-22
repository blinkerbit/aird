// What this browser keeps: IndexedDB 'aird-e2ee' (format §9). Signing out or
// this device being removed deletes the whole database (wipeStore).
//
// Stores and record shapes (also in docs/build-notes/e2ee-built-B.md, for the service
// worker, which opens this database itself):
//   device     'device' → DeviceEntry: this device's id and record, and its
//                         secrets sealed under a non-extractable AES-GCM key
//              'search' → SearchKeys: the on-device search index keys
//              'adminPin|<user>' → AdminPin: the admin recovery key this
//                         device accepted for that signed-in person (format
//                         §3.2). Kept in this store so the database version,
//                         and every tab and the service worker that has it
//                         open, stay as they are.
//   spaceKeys  '<space>|<epoch>' → SpaceKeyEntry: the keys made from K_e as
//                         non-extractable CryptoKeys, and K_e sealed under
//                         device.wrapKey. The service worker reads `.push`.
//   pins       '<user>' → PinEntry (format §4, TOFU)
//   search     keyPath 'k' → SearchEntry, indexes 'toks' (multiEntry) and 'sp'
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const DB_NAME = 'aird-e2ee';
export const DB_VERSION = 1;

export interface SealedBox {
  readonly iv: string;
  readonly ct: string;
}

export interface DeviceEntry {
  readonly user: string;
  readonly id: string;
  /** AES-GCM, non-extractable: seals `sealed` and every spaceKeys keyCt. */
  readonly wrapKey: CryptoKey;
  /** canon({enc, ed, amk?}) sealed under wrapKey, aad L('device|<user>|<id>'). */
  readonly sealed: SealedBox;
  /** The public device record (format §3), as sent to the server. */
  readonly record: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface SearchKeys {
  /** AES-GCM, non-extractable: seals each indexed document. */
  readonly enc: CryptoKey;
  /** HMAC-SHA-256, non-extractable: names each token. */
  readonly mac: CryptoKey;
}

/** The admin recovery key this device pinned for a signed-in person (format §3.2). */
export interface AdminPin {
  readonly id: string;
  readonly pub: string;
  readonly created: number;
}

export interface SpaceKeyEntry {
  readonly space: string;
  readonly epoch: number;
  /** sub(K_e, 'field'), AES-GCM. Absent for a legacy epoch 0. */
  readonly field?: CryptoKey;
  /** sub(K_e, 'file'), AES-GCM. */
  readonly file?: CryptoKey;
  /** sub(K_e, 'push'), AES-GCM, decrypt only: the service worker opens push text with it. */
  readonly push?: CryptoKey;
  /** Epoch 0 only: K_0 itself as an AES-GCM key (format §6.4). */
  readonly legacy?: CryptoKey;
  /** K_e sealed under device.wrapKey, aad L('space-key|<space>|<epoch>'). */
  readonly keyCt: SealedBox;
  readonly at: number;
}

export interface PinEntry {
  readonly user: string;
  /** Generation 1's identity: Ed25519 public key and SHA-256 of the ML-DSA public key (b64u). */
  readonly gen1: { readonly ed: string; readonly pqHash: string };
  /** The newest log entry hash seen, and its seq (a log that shrinks or forks is a key change). */
  readonly logHash: string;
  readonly logSeq: number;
  readonly seenAt: number;
  /**
   * The verified log up to that head, boiled down: `kind|subject` → its newest
   * entry (people/log.ts LogFacts). With it the next check asks only for entries
   * after logSeq. Absent in a pin written by setup (logSeq 0): the next check reads the whole log.
   */
  readonly facts?: Readonly<Record<string, { readonly seq: number; readonly body: string; readonly at: number }>>;
}

export interface SearchEntry {
  /** b64u HMAC of the document id. */
  readonly k: string;
  /** b64u HMAC of the space id (removeSpace). */
  readonly sp: string;
  /** b64u HMAC-SHA-256(searchKey, token)[0..12] for each token. */
  readonly toks: readonly string[];
  readonly iv: string;
  readonly ct: string;
}

interface Schema extends DBSchema {
  device: { key: string; value: DeviceEntry | SearchKeys | AdminPin };
  spaceKeys: { key: string; value: SpaceKeyEntry };
  pins: { key: string; value: PinEntry };
  search: { key: string; value: SearchEntry; indexes: { toks: string; sp: string } };
}

export type E2EEDb = IDBPDatabase<Schema>;

let opening: Promise<E2EEDb> | null = null;

/** The database, made on first use. */
export function db(): Promise<E2EEDb> {
  opening ??= openDB<Schema>(DB_NAME, DB_VERSION, {
    upgrade(database) {
      database.createObjectStore('device');
      database.createObjectStore('spaceKeys');
      database.createObjectStore('pins');
      const search = database.createObjectStore('search', { keyPath: 'k' });
      search.createIndex('toks', 'toks', { multiEntry: true });
      search.createIndex('sp', 'sp');
    },
    blocking() {
      // Another tab is deleting or upgrading it: let go.
      void opening?.then((open) => open.close());
      opening = null;
    },
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  });
  return opening;
}

export const spaceKeyId = (space: string, epoch: number): string => `${space}|${epoch}`;

export async function getDevice(): Promise<DeviceEntry | undefined> {
  return (await (await db()).get('device', 'device')) as DeviceEntry | undefined;
}

export async function putDevice(entry: DeviceEntry): Promise<void> {
  await (await db()).put('device', entry, 'device');
}

export async function getSearchKeys(): Promise<SearchKeys | undefined> {
  return (await (await db()).get('device', 'search')) as SearchKeys | undefined;
}

export async function putSearchKeys(keys: SearchKeys): Promise<void> {
  await (await db()).put('device', keys, 'search');
}

const adminPinKey = (user: string): string => `adminPin|${user}`;

export async function getAdminPin(user: string): Promise<AdminPin | undefined> {
  return (await (await db()).get('device', adminPinKey(user))) as AdminPin | undefined;
}

export async function putAdminPin(user: string, pin: AdminPin): Promise<void> {
  await (await db()).put('device', { id: pin.id, pub: pin.pub, created: pin.created }, adminPinKey(user));
}

export async function getSpaceKey(space: string, epoch: number): Promise<SpaceKeyEntry | undefined> {
  return (await db()).get('spaceKeys', spaceKeyId(space, epoch));
}

export async function putSpaceKey(entry: SpaceKeyEntry): Promise<void> {
  await (await db()).put('spaceKeys', entry, spaceKeyId(entry.space, entry.epoch));
}

/** Forget every kept key of a space (it was deleted, or its keys were refused). */
export async function deleteSpaceKeys(space: string): Promise<void> {
  const database = await db();
  const range = IDBKeyRange.bound(`${space}|`, `${space}|￿`);
  await database.delete('spaceKeys', range);
}

/** The epochs of a space this device keeps keys for, oldest first. */
export async function heldEpochs(space: string): Promise<number[]> {
  const keys = await (await db()).getAllKeys('spaceKeys', IDBKeyRange.bound(`${space}|`, `${space}|\uffff`));
  return keys
    .map((key) => Number(key.slice(space.length + 1)))
    .filter((epoch) => Number.isSafeInteger(epoch))
    .sort((a, b) => a - b);
}

export async function clearSpaceKeys(): Promise<void> {
  await (await db()).clear('spaceKeys');
}

export async function getPin(user: string): Promise<PinEntry | undefined> {
  return (await db()).get('pins', user);
}

export async function putPin(pin: PinEntry): Promise<void> {
  await (await db()).put('pins', pin, pin.user);
}

/** Delete the whole database (sign-out, device removed, account reset elsewhere). */
export async function wipeStore(): Promise<void> {
  const open = opening;
  opening = null;
  if (open) {
    try {
      (await open).close();
    } catch {
      // It never opened.
    }
  }
  await deleteDB(DB_NAME);
}
