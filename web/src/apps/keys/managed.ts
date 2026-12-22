// Whether this account is managed (docs/e2ee-admin-recovery.md §3, §7): the
// site's admin can approve a new device for it with the admin recovery kit.
// Managed accounts see neutral words instead of "only you" and "nobody can get
// it back, not even the admin", and no Start over (the server refuses it, 409
// `managed`). /api/me's flags say so before lib/e2ee has loaded; the keys
// screens also take lib/e2ee's own /api/keys/me answer.
import type { Me } from '@contracts/wire.generated';
import type { E2EELib } from '@kit/e2ee/lib';
import { useMe } from '@shell';

export function isManaged(who: Me | null | undefined, lib?: E2EELib | null): boolean {
  return who?.flags['e2eeManaged'] === true || lib?.e2ee.me.value?.managed === true;
}

export function useManaged(lib?: E2EELib | null): boolean {
  return isManaged(useMe(), lib);
}

/** Unlock methods the person sees: the admin lock (kind 'admin') is never listed. */
export function personalUnlocks<T extends { readonly kind: string }>(unlocks: readonly T[] | undefined): T[] | undefined {
  return unlocks?.filter((unlock) => unlock.kind !== 'admin');
}

/** The server's code for a refusal ("managed", "kit_wrong"), from an engine error's message or an E2EEError's code. */
export function refusalCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const { name, code, message } = error as { name?: unknown; code?: unknown; message?: unknown };
  if (name === 'E2EEError' && typeof code === 'string') return code;
  return typeof message === 'string' ? (message.split(':')[0]?.trim() ?? '') : '';
}
