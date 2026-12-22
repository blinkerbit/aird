// The public types of lib/e2ee (docs/e2ee-api.md §2). Kept apart from the code
// so screens and sections can import them without loading any crypto.
import type { ReadonlySignal } from '@preact/signals';

/**
 * disabled: flag off. off: not turned on. locked: on, but this device has no
 * keys yet. pending: this device is waiting for approval. on: ready.
 */
export type E2EEState = 'disabled' | 'off' | 'locked' | 'pending' | 'on';

/** A public bundle as the server stores it (docs/e2ee-format.md §2). */
export interface Bundle {
  readonly v: 1;
  readonly user: string;
  readonly gen: number;
  readonly enc: string;
  readonly ed: string;
  readonly pq: string;
  readonly created: number;
}

export interface HybridSig {
  readonly ed: string;
  readonly pq: string;
}

export interface SignedBundle {
  readonly bundle: Bundle;
  readonly self: HybridSig;
  readonly prev?: HybridSig;
}

/** A wrap (docs/e2ee-format.md §1.2). */
export interface Wrap {
  readonly v: 1;
  readonly kid: string;
  readonly kem: string;
  readonly iv: string;
  readonly w: string;
}

/** 'admin': the admin lock of a managed account (docs/e2ee-format.md §3.2), wrapped to the server's recovery key. */
export type UnlockKind = 'recovery' | 'passphrase' | 'passkey' | 'admin';

/** An unlock method (docs/e2ee-format.md §3). */
export interface Unlock {
  readonly v: 1;
  readonly kind: UnlockKind;
  readonly id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly pub: string;
  readonly wrap: Wrap;
  /**
   * hsign(account gen keys, 'unlock', {v, user, kind, id, params, pub}): lets a
   * rotating device refuse an unlock method the server slipped in
   * (docs/build-notes/e2ee-built-B.md "Format additions").
   */
  readonly sig?: HybridSig;
}

/**
 * The server's admin recovery key (docs/e2ee-format.md §3.2): made from the
 * admin's offline kit, stored as {record, sig: hsign(by's gen keys, 'admin-key', record)}.
 */
export interface AdminKeyRecord {
  readonly v: 1;
  /** kid(pub), 22 characters. */
  readonly id: string;
  /** b64u of the 1216-byte X-Wing public key. */
  readonly pub: string;
  readonly created: number;
  /** The admin who made it. */
  readonly by: string;
  /** by's account generation when they signed it. */
  readonly gen: number;
}

export interface AdminKey {
  readonly record: AdminKeyRecord;
  readonly sig: HybridSig;
}

/** A device record (docs/e2ee-format.md §3). */
export interface DeviceRecord {
  readonly v: 1;
  readonly user: string;
  readonly id: string;
  readonly enc: string;
  readonly ed: string;
  readonly name: string;
  readonly platform: 'web' | 'android';
  readonly created: number;
}

/** A device as GET /api/keys/me lists it. */
export interface DeviceInfo {
  readonly id: string;
  readonly state: 'pending' | 'active' | 'removed';
  readonly record?: DeviceRecord;
  readonly cert?: HybridSig | null;
  readonly name?: string;
  readonly platform?: string;
  readonly created?: number;
  readonly approvedAt?: number | null;
  readonly approvedBy?: string | null;
  readonly lastSeen?: number | null;
  readonly place?: string;
  readonly this?: boolean;
  /** This device's AMK wrap (served to the device itself; docs/build-notes/e2ee-built-B.md "Requests"). */
  readonly wrap?: Wrap | null;
}

/** The sealed keyring as the server stores it. */
export interface SealedKeyring {
  readonly v: 1;
  readonly iv: string;
  readonly ct: string;
}

/** GET /api/keys/me (docs/e2ee-api.md §1.3). */
export interface MeInfo {
  readonly state: 'off' | 'on';
  readonly gen?: number;
  readonly keyring?: SealedKeyring;
  readonly bundles?: readonly SignedBundle[];
  readonly unlocks?: readonly Unlock[];
  readonly devices?: readonly DeviceInfo[];
  readonly thisDevice?: {
    readonly id: string;
    readonly state: 'pending' | 'active' | 'removed';
    /** The AMK wrap for this device once approved (docs/build-notes/e2ee-built-B.md "Requests"). */
    readonly wrap?: Wrap | null;
  } | null;
  readonly rotateNeeded?: boolean;
  readonly require?: boolean;
  readonly migrations?: Readonly<Record<string, string>>;
  /** Admin recovery is on for this server and this account is one of the managed ones. */
  readonly managed?: boolean;
  /** Only when managed and the server has a current recovery key. */
  readonly adminRecovery?: {
    readonly key: AdminKey;
    /** This account has an admin lock for this key id. */
    readonly has: boolean;
  };
}

/** A device waiting to be approved, as findPending() found and checked it. */
export interface PendingDevice {
  readonly id: string;
  readonly user: string;
  readonly name: string;
  readonly platform: string;
  readonly created: number;
  /** b64u of the full 32-byte fingerprint, recomputed from the record the server served. */
  readonly fingerprint: string;
  readonly record: DeviceRecord;
}

/**
 * A managed account opened with the admin recovery kit (openRecovery): its
 * pending devices, and approving one. close() wipes the account's keys.
 */
export interface Recovery {
  readonly user: string;
  /** Devices waiting for approval, newest first, each with its fingerprint recomputed here. */
  readonly pending: readonly PendingDevice[];
  /** The pending device a QR code or six words name, fingerprint-checked as findPending; null when none. */
  find(input: { qr?: string; words?: string[] }): PendingDevice | null;
  /** Sign its cert with the person's newest keys and wrap their AMK for it. */
  approve(device: PendingDevice): Promise<void>;
  /** Wipe the AMK and the keys (approve refuses after). */
  close(): void;
}

export type SpaceError = 'no_key' | 'not_member' | 'key_change';

export interface SpaceStatus {
  readonly e2e: boolean;
  readonly ready: boolean;
  readonly waiting: readonly string[];
  readonly epoch: number;
  readonly error?: SpaceError;
}

/** Sealed push and notification text (docs/e2ee-format.md §8). */
export interface SealedPush {
  readonly v: 1;
  readonly space: string;
  readonly e: number;
  readonly iv: string;
  readonly ct: string;
}

export interface SpaceHandle {
  readonly id: string;
  readonly status: ReadonlySignal<SpaceStatus>;
  refresh(): Promise<void>;
  /** Make epoch 1 when ready; true if e2e now. */
  ensure(): Promise<boolean>;
  /** Newest epoch; rotates first if needed. */
  seal(field: string, text: string): Promise<string>;
  /** Any epoch (follows prevCt). */
  open(field: string, sealed: string): Promise<string>;
  sealJSON(field: string, v: unknown): Promise<string>;
  openJSON<T>(field: string, s: string): Promise<T>;
  sealPush(n: { title: string; body: string; url?: string }): Promise<SealedPush>;
  /** A notification sealed with sealPush, opened and checked as the service worker does (url only a site path). */
  openPush(sealed: SealedPush): Promise<{ title: string; body: string; url?: string }>;
  /** Container key for attachments. */
  fileKey(epoch?: number): Promise<CryptoKey>;
  callKey(room: string): Promise<Uint8Array>;
}

export interface SearchDoc {
  readonly id: string;
  readonly space: string;
  readonly kind: string;
  readonly title?: string;
  readonly text: string;
  readonly at: number;
  readonly url: string;
}

export interface SearchHit extends SearchDoc {
  /** How many of the query's tokens matched. */
  readonly score: number;
}

export interface EncryptedFile {
  readonly header: Promise<Uint8Array>;
  /** Ciphertext size. */
  readonly size: number;
  /** Ciphertext bytes [start, end) for the ranged uploader. */
  slice(start: number, end: number): Promise<Uint8Array>;
  readonly fileKey: Promise<CryptoKey>;
}

/** Someone whose keys changed since this device last saw them (format §4). */
export interface KeyChange {
  readonly user: string;
  /** When this device noticed, ms. */
  readonly at: number;
  /** 'reset': they started over; 'broken': their key log didn't add up; 'changed': another change. */
  readonly kind?: 'reset' | 'broken' | 'changed';
}
