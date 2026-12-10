// What several Admin pages read: the Overview's settings (GET /api/admin/settings),
// which also says whether LDAP is on and whether the access-policy engine is.
import { signal } from '@preact/signals';
import { loadSettings, errorDetail, type AdminSettings } from './api';

export const settings = signal<AdminSettings | null>(null);
export const settingsFailed = signal(false);
/** The server said this person is not an admin. */
export const notAdmin = signal(false);
let pending: Promise<void> | null = null;

export function refreshSettings(): Promise<void> {
  pending ??= loadSettings()
    .then(
      (data) => {
        settings.value = data;
        settingsFailed.value = false;
        notAdmin.value = false;
      },
      (error: unknown) => {
        if (errorDetail(error) === 'admin_only') notAdmin.value = true;
        else if (!settings.value) settingsFailed.value = true;
      },
    )
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Whether a flag is on, as last loaded (false before the first load). */
export function flagOn(name: string): boolean {
  return settings.value?.flags.find((flag) => flag.name === name)?.on ?? false;
}

/** Tests start each case from nothing. */
export function resetAdminState(): void {
  settings.value = null;
  settingsFailed.value = false;
  notAdmin.value = false;
  pending = null;
}
