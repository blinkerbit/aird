// The one place the new UI touches browser storage and cookies (the engine
// keeps its own database). Every call survives storage being blocked, full or
// unavailable: reads give undefined, writes report false.
//
// New keys are JSON under the 'aird.next.' prefix. Keys the old UI shares
// (aird.chat.*, aird_theme, … — see the storage registry) are read and written
// exactly as they are, with the *Raw functions.

const PREFIX = 'aird.next.';

export type StorageArea = 'local' | 'session';

function area(kind: StorageArea): Storage | null {
  try {
    return kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
  } catch {
    return null; // blocked (privacy settings, sandboxed frames)
  }
}

/** A JSON value saved under aird.next.<key>, or undefined. */
export function readStored<T>(key: string, kind: StorageArea = 'local'): T | undefined {
  try {
    const raw = area(kind)?.getItem(PREFIX + key);
    return raw === null || raw === undefined ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function writeStored(key: string, value: unknown, kind: StorageArea = 'local'): boolean {
  try {
    const store = area(kind);
    if (!store) return false;
    store.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false; // full
  }
}

export function removeStored(key: string, kind: StorageArea = 'local'): void {
  try {
    area(kind)?.removeItem(PREFIX + key);
  } catch {
    // nothing to do
  }
}

/** A key the old UI also uses, as the plain string it stores. */
export function readRaw(key: string, kind: StorageArea = 'local'): string | null {
  try {
    return area(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeRaw(key: string, value: string | null, kind: StorageArea = 'local'): boolean {
  try {
    const store = area(kind);
    if (!store) return false;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Told when another tab changes one of our keys (the key without its prefix). */
export function onStoredChange(listener: (key: string) => void): () => void {
  const handle = (event: StorageEvent) => {
    if (event.key?.startsWith(PREFIX)) listener(event.key.slice(PREFIX.length));
  };
  globalThis.addEventListener('storage', handle);
  return () => {
    globalThis.removeEventListener('storage', handle);
  };
}

export function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** Set a first-party cookie for the whole site (Lax, Secure on https). */
export function writeCookie(name: string, value: string, days = 365): void {
  if (typeof document === 'undefined') return;
  const expires = new Date(Date.now() + days * 864e5).toUTCString();
  const secure = globalThis.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${name}=${encodeURIComponent(value)}; expires=${expires}; path=/; SameSite=Lax${secure}`;
}
