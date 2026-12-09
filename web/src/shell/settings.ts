// Settings: one value per key. 'account' settings follow the person to every
// device (GET/PUT /api/settings, versioned); 'device' settings stay in this
// browser. Sections declare theirs in the manifest with a default.
//
//   const [density, setDensity] = useSetting<'comfy' | 'compact'>('mail.density');
import { signal } from '@preact/signals';
import type { SettingDef } from '@contracts/section';
import type { SettingItem, SettingsList } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import type { Http } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { onStoredChange, readStored, writeStored } from '@lib/storage';

interface Saved {
  readonly value: unknown;
  readonly version: number;
}

const defs = new Map<string, SettingDef>();
const account = signal<ReadonlyMap<string, Saved>>(new Map());
const device = signal<ReadonlyMap<string, unknown>>(new Map());
let http: Http | null = null;

const deviceKey = (key: string) => `setting.${key}`;

export function registerSettings(list: readonly SettingDef[]): void {
  const next = new Map(device.value);
  for (const def of list) {
    defs.set(def.key, def);
    if (def.scope === 'device') {
      const stored = readStored<unknown>(deviceKey(def.key));
      if (stored !== undefined) next.set(def.key, stored);
    }
  }
  device.value = next;
}

function fromList(list: SettingsList): Map<string, Saved> {
  return new Map(list.items.map((item: SettingItem) => [item.key, { value: item.value, version: item.version }]));
}

/** Load account settings (and keep using `client` to save them). */
export async function loadSettings(client: Http): Promise<void> {
  http = client;
  account.value = fromList(await client.get<SettingsList>('/api/settings'));
}

// Another tab changed a device setting.
onStoredChange((key) => {
  if (!key.startsWith('setting.')) return;
  const name = key.slice('setting.'.length);
  const next = new Map(device.value);
  next.set(name, readStored<unknown>(key));
  device.value = next;
});

export function getSetting<T>(key: string): T {
  const def = defs.get(key);
  if (def?.scope === 'device') return (device.value.has(key) ? device.value.get(key) : def.default) as T;
  const saved = account.value.get(key);
  return (saved ? saved.value : def?.default) as T;
}

function putAccount(key: string, value: unknown, saved: Saved | undefined): void {
  account.value = new Map(account.value).set(key, { value, version: saved?.version ?? 0 });
}

async function save(client: Http, key: string, value: unknown, version: number): Promise<SettingItem> {
  return client.put<SettingItem>(`/api/settings/${encodeURIComponent(key)}`, { value, version });
}

/** Change a setting. Account settings show at once and are saved in the background. */
export async function setSetting(key: string, value: unknown): Promise<void> {
  const def = defs.get(key);
  if (def?.scope === 'device') {
    device.value = new Map(device.value).set(key, value);
    writeStored(deviceKey(key), value);
    return;
  }
  const before = account.value.get(key);
  putAccount(key, value, before);
  const client = http;
  if (!client) return;
  try {
    let saved: SettingItem;
    try {
      saved = await save(client, key, value, before?.version ?? 0);
    } catch (error) {
      // Changed on another device meanwhile: this change is newer, so it wins.
      if (!isEngineError(error) || error.code !== 'conflict') throw error;
      const fresh = fromList(await client.get<SettingsList>('/api/settings', { query: { prefix: key } })).get(key);
      saved = await save(client, key, value, fresh?.version ?? 0);
    }
    account.value = new Map(account.value).set(key, { value: saved.value, version: saved.version });
  } catch {
    const now = new Map(account.value);
    if (before) now.set(key, before);
    else now.delete(key);
    account.value = now;
    toast({ message: t('core.settings.saveFailed'), tone: 'error' });
  }
}

/** A setting and a function to change it; re-renders when it changes anywhere. */
export function useSetting<T>(key: string): [T, (value: T) => void] {
  return [
    getSetting<T>(key),
    (value: T) => {
      void setSetting(key, value);
    },
  ];
}
