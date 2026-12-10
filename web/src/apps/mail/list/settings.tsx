// List settings that need more than a switch: the custom sort, the Inbox's
// layout (one list, sections or tabs), which views across accounts the sidebar
// offers, and reorganising archived mail. Settings → List and Reading show them.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Check, Select } from '@kit/field';
import { toast } from '@kit/toast';
import type { MessageKey } from '@contracts/ui';
import { setSetting, t, useSetting } from '@shell';
import { mailboxSets } from '../state/context';
import { inboxLayout, setInboxLayout, type InboxLayout } from '../state/prefs';
import { ask } from '../pickers/host';
import type { ArchiveMode, SortLevel } from '../settings/defs';
import type { Done } from '../data/mutate';
import { plural } from '../i18n';
import { SortDialog, rowOf } from './SortDialog';
import { reorganiseArchive } from './archive';
import { announce, together } from './emptying';

/** Views across accounts the sidebar can offer (Unread and Starred it always shows); All mail only when asked for. */
export const COMBINED = ['inboxes', 'sent', 'drafts', 'trash', 'archive', 'junk', 'all'] as const;
export type CombinedView = (typeof COMBINED)[number];

const LAYOUTS: readonly { readonly value: InboxLayout; readonly label: MessageKey; readonly hint: MessageKey }[] = [
  { value: 'plain', label: 'mail.layout.plain', hint: 'mail.layout.plainHint' },
  { value: 'sections', label: 'mail.layout.sections', hint: 'mail.layout.sectionsHint' },
  { value: 'tabs', label: 'mail.layout.tabs', hint: 'mail.layout.tabsHint' },
];

const FIELD: Readonly<Record<string, MessageKey>> = {
  receivedAt: 'mail.sortLevels.received',
  sentAt: 'mail.sortLevels.sent',
  from: 'mail.sortLevels.from',
  to: 'mail.sortLevels.to',
  subject: 'mail.sortLevels.subject',
  size: 'mail.sortLevels.size',
  unread: 'mail.sortLevels.unread',
  starred: 'mail.sortLevels.starred',
};

/** "Sender, then Received date": the custom sort's levels in words. */
export function levelsSummary(levels: readonly SortLevel[]): string {
  return levels.map((level) => t(FIELD[rowOf(level).field] ?? 'mail.sortLevels.received')).join(t('mail.sortLevels.then'));
}

export function openSortDialog(): Promise<null> {
  return ask<null>((done) => <SortDialog onClose={() => done(null)} />);
}

/** Custom sort, the Inbox layout and the views across accounts (Settings → List). */
export function ListExtraSettings() {
  const [levels] = useSetting<readonly SortLevel[] | undefined>('mail.sort_levels');
  const [sort] = useSetting<string | undefined>('mail.sort');
  const [combined] = useSetting<readonly string[] | undefined>('mail.combined');
  const shown = combined ?? COMBINED.slice(0, 6);
  const layout = inboxLayout();
  const custom = sort === 'custom' && !!levels?.length;
  return (
    <>
      <div class="mail-settings-row mail-settings-row-actions">
        <div>
          <span class="mail-settings-label">{t('mail.sortLevels.title')}</span>
          <p class="mail-settings-hint">{custom ? levelsSummary(levels ?? []) : t('mail.sortLevels.off')}</p>
        </div>
        <Button size="sm" variant="ghost" icon="arrow-up-down" onClick={() => void openSortDialog()}>
          {t(custom ? 'mail.sortLevels.change' : 'mail.sortLevels.set')}
        </Button>
      </div>
      <div class="mail-settings-row">
        <Select<InboxLayout>
          label={t('mail.layout.label')}
          hint={t(LAYOUTS.find((item) => item.value === layout)?.hint ?? 'mail.layout.plainHint')}
          value={layout}
          onChange={setInboxLayout}
          options={LAYOUTS.map((item) => ({ value: item.value, label: t(item.label) }))}
        />
      </div>
      <fieldset class="mail-settings-row mail-settings-checks">
        <legend class="mail-settings-label">{t('mail.combined.label')}</legend>
        <p class="mail-settings-hint">{t('mail.combined.hint')}</p>
        {COMBINED.map((kind) => (
          <Check
            key={kind}
            label={t(`mail.view.${kind}`)}
            checked={shown.includes(kind)}
            onChange={(on) => void setSetting('mail.combined', on ? COMBINED.filter((item) => item === kind || shown.includes(item)) : shown.filter((item) => item !== kind))}
          />
        ))}
      </fieldset>
    </>
  );
}

/** Move archived mail into the scheme chosen now (Settings → Reading, beside the archive setting). */
export function ReorganiseArchive() {
  const [mode] = useSetting<ArchiveMode | undefined>('mail.archive_mode');
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const run = async () => {
    const scheme = mode ?? 'single';
    setProgress({ done: 0, total: 0 });
    const dones: Done[] = [];
    try {
      for (const set of mailboxSets.value.values()) {
        const done = await reorganiseArchive(set, scheme, (count, total) => setProgress({ done: count, total }));
        if (done?.count) dones.push(done);
      }
      const count = dones.reduce((sum, done) => sum + done.count, 0);
      if (!count) {
        toast({ message: t('mail.archiving.nothing'), tone: 'info' });
        return;
      }
      announce(t('mail.archiving.label'), together(dones), plural('mail.archiving.done', count));
    } catch {
      toast({ message: t('mail.archiving.failed'), tone: 'error' });
    } finally {
      setProgress(null);
    }
  };
  let status = t('mail.archiving.hint');
  if (progress) status = progress.total ? t('mail.archiving.progress', { done: progress.done, total: progress.total }) : t('mail.archiving.finding');
  return (
    <div class="mail-settings-row mail-settings-row-actions">
      <div>
        <span class="mail-settings-label">{t('mail.archiving.title')}</span>
        <p class="mail-settings-hint" aria-live="polite">
          {status}
        </p>
      </div>
      <Button size="sm" variant="ghost" icon="folder-tree" busy={!!progress} onClick={run}>
        {t('mail.archiving.run')}
      </Button>
    </div>
  );
}
