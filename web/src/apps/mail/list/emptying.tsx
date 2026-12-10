// Emptying: a banner over Trash and Junk (and over the views of every trash or
// junk folder) to delete what's there for good, and "Empty this folder" for
// any other folder, which moves its mail to Trash (and can be undone).
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { allIds, emptyFolder } from '../data/folders';
import type { ListPlan } from '../data/list';
import type { MailboxSet } from '../data/mailboxes';
import { mailboxName } from '../data/mailboxes';
import { moveTo, type Done } from '../data/mutate';
import { forget, remember } from '../state/context';
import { plural } from '../i18n';

/** Say what was done, with Undo on the toast and in Ctrl+Z's history (pressing one takes it out of the other). */
export function announce(label: string, done: Done, message: string): void {
  done.done.catch(() => undefined); // the outbox shows what failed
  remember(label, done);
  toast({
    message,
    tone: 'success',
    undo: async () => {
      forget(done);
      await done.undo();
    },
  });
}

/** Several changes as one, for the toast's Undo and Ctrl+Z. */
export function together(dones: readonly Done[]): Done {
  const until = dones.map((done) => done.until).filter((at): at is number => at !== undefined);
  return {
    handles: dones.flatMap((done) => done.handles),
    count: dones.reduce((sum, done) => sum + done.count, 0),
    undo: async () => {
      for (const done of [...dones].reverse()) await done.undo();
    },
    done: Promise.all(dones.map((done) => done.done)).then((outcomes) => outcomes.flat()),
    ...(until.length ? { until: Math.min(...until) } : {}),
  };
}

/** The folders the list shows that can be emptied for good: Trash or Junk, in one account or every one. */
function forGood(plan: ListPlan | null): { account: string; folder: string }[] {
  if (!plan || plan.searching || (plan.role !== 'trash' && plan.role !== 'junk')) return [];
  return plan.parts.flatMap((part) => (part.folder ? [{ account: part.account, folder: part.folder }] : []));
}

const CONFIRM_TITLE = {
  trash: { one: 'mail.emptying.trashTitle', every: 'mail.emptying.everyTrashTitle' },
  junk: { one: 'mail.emptying.junkTitle', every: 'mail.emptying.everyJunkTitle' },
} as const;

/** Delete everything in Trash (or Junk) for good, after asking. Undo has a few seconds. */
export async function emptyForGood(plan: ListPlan | null, count: number): Promise<boolean> {
  const places = forGood(plan);
  if (!places.length || !plan) return false;
  const trash = plan.role === 'trash';
  const every = places.length > 1;
  const ok = await confirmDialog({
    title: t(CONFIRM_TITLE[trash ? 'trash' : 'junk'][every ? 'every' : 'one']),
    body: plural('mail.emptying.confirm', count),
    confirmLabel: t('mail.emptying.confirmLabel'),
    danger: true,
  });
  if (!ok) return false;
  const label = t(trash ? 'mail.emptying.trashLabel' : 'mail.emptying.junkLabel');
  const done = together(await Promise.all(places.map((place) => emptyFolder(place.account, place.folder, label))));
  if (done.count) announce(label, done, plural('mail.emptying.done', done.count));
  return true;
}

/** The banner over Trash and Junk. */
export function EmptyBanner({ plan, total }: Readonly<{ plan: ListPlan | null; total: number }>) {
  const [busy, setBusy] = useState(false);
  const places = forGood(plan);
  if (!places.length || !total || !plan) return null;
  const trash = plan.role === 'trash';
  const every = places.length > 1;
  let button: 'mail.emptying.emptyTrash' | 'mail.emptying.emptyJunk' | 'mail.emptying.everyTrash' | 'mail.emptying.everyJunk' = trash ? 'mail.emptying.emptyTrash' : 'mail.emptying.emptyJunk';
  if (every) button = trash ? 'mail.emptying.everyTrash' : 'mail.emptying.everyJunk';
  return (
    <div class="mail-empty-banner">
      <Icon name={trash ? 'trash-2' : 'shield-alert'} size={16} />
      <span class="mail-empty-banner-text">{t(trash ? 'mail.emptying.trashNote' : 'mail.emptying.junkNote')}</span>
      <Button
        size="sm"
        variant="ghost"
        class="mail-empty-banner-button"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await emptyForGood(plan, total);
          } catch {
            toast({ message: t('mail.emptying.failed'), tone: 'error' });
          } finally {
            setBusy(false);
          }
        }}
      >
        {t(button)}
      </Button>
    </div>
  );
}

/** A folder the view menu can empty into Trash: one folder of one account, not Trash or Junk (they empty for good). */
export function emptiable(plan: ListPlan | null, sets: ReadonlyMap<string, MailboxSet>): { account: string; folder: string; name: string } | null {
  const part = plan && !plan.searching && plan.parts.length === 1 ? plan.parts[0] : undefined;
  if (!part?.folder || plan?.role === 'trash' || plan?.role === 'junk') return null;
  const set = sets.get(part.account);
  const box = set?.byId.get(part.folder);
  if (!box || !set?.byRole.get('trash')) return null;
  return { account: part.account, folder: part.folder, name: mailboxName(box) };
}

/** Move everything in a folder to Trash, after asking (Undo puts it back). */
export async function emptyToTrash(plan: ListPlan | null, sets: ReadonlyMap<string, MailboxSet>): Promise<boolean> {
  const target = emptiable(plan, sets);
  const set = target ? sets.get(target.account) : undefined;
  const trash = set?.byRole.get('trash');
  if (!target || !set || !trash) return false;
  const ids = await allIds(target.account, { inMailbox: target.folder });
  if (!ids.length) {
    toast({ message: t('mail.emptying.alreadyEmpty', { folder: target.name }), tone: 'info' });
    return false;
  }
  const ok = await confirmDialog({
    title: t('mail.emptying.folderTitle', { folder: target.name }),
    body: plural('mail.emptying.folderConfirm', ids.length, { folder: target.name }),
    confirmLabel: t('mail.emptying.folderLabel'),
    danger: true,
  });
  if (!ok) return false;
  const label = t('mail.emptying.folderLabel');
  const done = await moveTo({ account: target.account, ids, conversations: false, folder: target.folder }, trash.id, label, set.byId, { remember: true });
  announce(label, done, plural('mail.emptying.folderDone', done.count, { folder: target.name }));
  return true;
}
