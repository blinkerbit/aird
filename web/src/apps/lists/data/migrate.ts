// The old Lists page's leftovers in this browser, adopted once (see
// @lib/legacy/lists): its unsent edits are sent, its pins join the account's
// pinned lists, and the person hears what happened.
import { getEngine } from '@engine';
import { toast } from '@kit/toast';
import { migrateOldLists } from '@lib/legacy/lists';
import { getSetting, setSetting, t } from '@shell';
import { PINNED } from './model';
import { nudge } from './store';

export async function adoptOldLists(me: string): Promise<void> {
  const report = await migrateOldLists(me, (url, body) => getEngine().http.post(url, body));
  if (report.pins.length) {
    const pinned = getSetting<readonly string[] | undefined>(PINNED) ?? [];
    const next = [...new Set([...pinned, ...report.pins])];
    if (next.length !== pinned.length) await setSetting(PINNED, next);
  }
  if (report.sent) toast({ message: t('lists.migrated.sent', { count: report.sent }), tone: 'success' });
  const lost = report.lost + report.refused;
  if (lost) toast({ message: t('lists.migrated.lost', { count: lost }), tone: 'warning', timeoutMs: 15_000 });
  // The engine hears about the lists that changed.
  if (report.lists.length) await nudge(report.lists).catch(() => undefined);
}
