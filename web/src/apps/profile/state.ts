// What every Profile page reads: the account overview (GET /api/account).
import { signal } from '@preact/signals';
import { loadOverview, type AccountOverview } from './api';

export const overview = signal<AccountOverview | null>(null);
export const overviewFailed = signal(false);
let pending: Promise<void> | null = null;

/** Load (or reload) the overview; pages call it after changing something it shows. */
export function refreshOverview(): Promise<void> {
  pending ??= loadOverview()
    .then(
      (data) => {
        overview.value = data;
        overviewFailed.value = false;
      },
      () => {
        if (!overview.value) overviewFailed.value = true;
      },
    )
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Tests start each case from nothing. */
export function resetProfileState(): void {
  overview.value = null;
  overviewFailed.value = false;
  pending = null;
}
