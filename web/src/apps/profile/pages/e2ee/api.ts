// The two device calls lib/e2ee doesn't make for the card: the full device
// list (GET /api/keys/devices, with last seen and place) and renaming one
// (PATCH /api/keys/devices/<id>), docs/e2ee-api.md §1.3. Both go through
// lib/e2ee's keysRequest, which names this device in X-Aird-Device (§1.2) and
// signs writes with its key (format §3.0), as the server asks of every write.
import type { E2EELib } from '@kit/e2ee/lib';

/** A device as GET /api/keys/devices lists it (times in ms). */
export interface KeyDevice {
  readonly id: string;
  readonly state: 'pending' | 'active' | 'removed';
  readonly name: string;
  readonly platform: string;
  readonly created?: number | null;
  readonly approvedAt?: number | null;
  /** Another device's id, or 'self:<kind>' when it unlocked itself (recovery, passphrase, passkey). */
  readonly approvedBy?: string | null;
  readonly lastSeen?: number | null;
  /** Rough place from the address ("Bengaluru, India"), when the server can tell. */
  readonly place?: string;
  readonly this?: boolean;
}

export async function loadDevices(lib: E2EELib): Promise<KeyDevice[]> {
  const body = await lib.keysRequest<KeyDevice[] | { devices?: KeyDevice[] }>('GET', '/api/keys/devices');
  const list = Array.isArray(body) ? body : (body.devices ?? []);
  return list.filter((device) => device.state !== 'removed');
}

export function renameDevice(lib: E2EELib, id: string, name: string): Promise<unknown> {
  return lib.keysRequest('PATCH', `/api/keys/devices/${encodeURIComponent(id)}`, { name });
}
