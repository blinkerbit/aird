// Normal chat encryption, kept as it is in aird/static/js/chat-e2e.js (P-256,
// HKDF 'aird-chat-e2e-v1', AES-GCM with the conversation id as additional data,
// {v:1,iv,ct} messages and {v:1,kid,epk,iv,ct} key wraps). Importing it boots
// it once per page: it loads or makes this person's key, publishes it, and
// answers other devices' chat_e2e_need_key on the page's socket. Not once its
// store is marked gone for this person (apps/chat/e2ee/old-store): then only
// initE2E starts it.
//
// The engine keeps its keys in IndexedDB 'aird-chat-e2e' (stores identity and
// convKeys) and sets globalThis.AirdChatE2E; this wrapper is its typed face.
import '@legacy/chat-e2e.js';

/** An encrypted chat body: AES-GCM over the text, base64 parts. */
export interface Envelope {
  readonly v: 1;
  readonly iv: string;
  readonly ct: string;
}

/** A fetch-like JSON caller the engine uses for /api/chat/…/e2e. */
export type E2EApi = (path: string, init?: RequestInit) => Promise<Record<string, unknown>>;

export interface KeyBackupBundle {
  readonly v: 1;
  readonly kind: 'aird-chat-e2e-identity';
  readonly username: string;
  readonly exported_at: string;
  readonly publicJwk: JsonWebKey;
  readonly privateJwk: JsonWebKey;
  readonly kid: string;
}

interface AirdChatE2E {
  init(user: string, api?: E2EApi): Promise<JsonWebKey>;
  ensureConversation(api: E2EApi | null, convId: string, memberNames: readonly string[]): Promise<CryptoKey | null>;
  syncConversation(api: E2EApi | null, convId: string, memberNames: readonly string[]): Promise<CryptoKey | null>;
  warmKey(convId: string): Promise<CryptoKey>;
  requestKeyShare(convId: string): void;
  hasConvKey(convId: string): boolean;
  rawKey?(convId: string): Promise<Uint8Array | null>;
  encrypt(convId: string, plaintext: string): Promise<Envelope>;
  decrypt(convId: string, payload: unknown): Promise<string>;
  extractMentions(text: string, members: readonly string[]): string[];
  ready(): boolean;
  signText(text: string): Promise<string>;
  exportBackup(): Promise<KeyBackupBundle>;
  importBackup(bundle: unknown, user?: string): Promise<unknown>;
  hasStoredIdentity(user: string): Promise<boolean>;
  downloadBackup(): Promise<KeyBackupBundle>;
  backupFilename(user?: string): string;
  publishIdentity(api?: E2EApi): Promise<unknown>;
}

function engine(): AirdChatE2E | null {
  const found = (globalThis as { AirdChatE2E?: AirdChatE2E }).AirdChatE2E;
  return found && typeof found.encrypt === 'function' ? found : null;
}

/** Whether this browser can do chat encryption at all (Web Crypto needs a secure context). */
export function e2eSupported(): boolean {
  return engine() !== null && typeof globalThis.crypto?.subtle !== 'undefined';
}

function need(): AirdChatE2E {
  const found = engine();
  if (!found) throw new Error('Chat encryption is not available on this page.');
  return found;
}

// The first key waits until the always-on layer is ready for it. There it
// loads the OneDrive restore, which chat-e2e.js tries before it makes a new
// key, so a fresh browser gets its key back rather than a new one that
// replaces the published key. It never waits longer than FIRST_KEY_WAIT_MS,
// so a page without that layer still gets a key.
const FIRST_KEY_WAIT_MS = 4000;
let firstKey: Promise<void> | null = null;
let openFirstKey: (() => void) | null = null;

function firstKeyGate(): Promise<void> {
  firstKey ??= new Promise<void>((resolve) => {
    openFirstKey = resolve;
    setTimeout(resolve, FIRST_KEY_WAIT_MS);
  });
  return firstKey;
}

/** The always-on layer is ready for this page's key (see initE2E). */
export function firstKeyMayStart(): void {
  void firstKeyGate();
  openFirstKey?.();
}

/** Load or make this person's chat key (once per page; later calls share the first). */
export function initE2E(user: string): Promise<JsonWebKey> {
  return firstKeyGate().then(() => need().init(user));
}

export function e2eReady(): boolean {
  return engine()?.ready() ?? false;
}

/** Make sure this conversation's key exists here and is shared with its members. */
export function ensureConversationKey(convId: string, members: readonly string[]): Promise<CryptoKey | null> {
  return need().ensureConversation(null, convId, members);
}

export function hasConversationKey(convId: string): boolean {
  return engine()?.hasConvKey(convId) ?? false;
}

/**
 * The conversation's stored 32-byte key (a copy), or null: it becomes epoch 0
 * of the chat's end-to-end space (docs/e2ee-format.md §6.4, apps/chat/e2ee/legacy.ts).
 */
export async function rawConversationKey(convId: string): Promise<Uint8Array | null> {
  const found = engine();
  if (!found?.rawKey) return null;
  return found.rawKey(convId);
}

/**
 * With end-to-end encryption on, the recovery kit replaces the key file: the
 * engine then refuses to export the key without a passphrase.
 */
export function blockKeyExport(blocked: boolean): void {
  (globalThis as { __AIRD_E2EE_ON__?: boolean }).__AIRD_E2EE_ON__ = blocked;
}

export function keyExportBlocked(): boolean {
  return (globalThis as { __AIRD_E2EE_ON__?: boolean }).__AIRD_E2EE_ON__ === true;
}

/** Ask the members' other devices for this conversation's key (chat_e2e_need_key). */
export function requestKeyShare(convId: string): void {
  engine()?.requestKeyShare(convId);
}

export function encryptText(convId: string, text: string): Promise<Envelope> {
  return need().encrypt(convId, text);
}

export function decryptText(convId: string, envelope: unknown): Promise<string> {
  return need().decrypt(convId, envelope);
}

export function isEnvelope(value: unknown): value is Envelope {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<Envelope>;
  return v.v === 1 && typeof v.iv === 'string' && typeof v.ct === 'string';
}

export function mentionsIn(text: string, members: readonly string[]): string[] {
  return engine()?.extractMentions(text, members) ?? [];
}

export function exportKeyBackup(): Promise<KeyBackupBundle> {
  return need().exportBackup();
}

export function importKeyBackup(bundle: unknown, user: string): Promise<unknown> {
  return need().importBackup(bundle, user);
}

export function hasStoredIdentity(user: string): Promise<boolean> {
  return engine()?.hasStoredIdentity(user) ?? Promise.resolve(false);
}

/** Saves the key file (and records aird.chat.e2e.backupAt, as the old page does). */
export function downloadKeyBackup(): Promise<KeyBackupBundle> {
  return need().downloadBackup();
}

export function keyBackupFilename(user: string): string {
  return engine()?.backupFilename(user) ?? `aird-chat-e2e-key-${user}.json`;
}
