// Sections above the rest of a list: Back from snooze, Pinned, Unread, and the
// Inbox's kinds of mail (Invitations, People, Bills & receipts, Newsletters,
// then Updates). Their headings fold, and the Inbox's carry "Archive all".
// If the server can't sort mail into kinds (it refuses a header filter), the
// Inbox goes back to one list and says so.
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import type { QueryView, QuerySpec } from '@engine';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { Icon } from '@kit/icons';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import { asksMentions, isCategory, mentionsByKeyword, type ListPlan, type ListSettings, type Section } from '../data/list';
import { plural } from '../i18n';
import type { GridHeaderItem } from './MailGrid';
import { keysOf } from './everything';
import { knownPeople } from './people';

/** Headings of sections, by section (date groups use mail.group.<key>). */
export const SECTION_LABEL: Readonly<Record<string, MessageKey>> = {
  snoozed: 'mail.group.snoozed',
  pinned: 'mail.group.pinned',
  unread: 'mail.group.unread',
  invitations: 'mail.group.invitations',
  people: 'mail.group.people',
  bills: 'mail.group.bills',
  newsletters: 'mail.group.newsletters',
  updates: 'mail.group.updates',
  rest: 'mail.group.rest',
};

/** The server refused to sort the Inbox into kinds of mail this session. */
export const categoriesFailed = signal(false);

/** The list settings as the list uses them: People needs the known addresses; kinds of mail stay off after the server refused them. */
export function effectiveSettings(base: ListSettings): ListSettings {
  if (!base.inboxSections) return base;
  if (categoriesFailed.value) return { ...base, inboxSections: false };
  return { ...base, people: knownPeople() };
}

interface SlotLike {
  readonly section: Section | null;
}

/** A kind-of-mail section (or Updates, which leaves them out) that the server refused. */
export function categoryFailure(plan: ListPlan | null, slots: readonly SlotLike[], views: readonly QueryView[]): boolean {
  if (!plan?.sections.some(isCategory)) return false;
  return slots.some((slot, index) => (isCategory(slot.section) || slot.section === 'rest') && views[index]?.status === 'error');
}

/** Headings with "Archive all": the Inbox's kinds of mail, and Updates after them (not Back from snooze, Pinned or Unread). */
export function archivable(item: GridHeaderItem, plan: ListPlan | null): boolean {
  if (item.level !== 'section' || !item.count || plan?.role !== 'inbox' || plan.searching) return false;
  return isCategory(item.section) || (item.section === 'rest' && plan.sections.some(isCategory));
}

/** Archive everything in one section (up to 5,000), after asking. `archive` runs the Archive action on row keys. */
export async function archiveSection(label: string, specs: readonly QuerySpec[], conversations: boolean, archive: (keys: readonly string[]) => Promise<boolean>): Promise<boolean> {
  let keys: string[];
  try {
    keys = await keysOf(specs);
  } catch {
    toast({ message: t('mail.sections.archiveFailed'), tone: 'error' });
    return false;
  }
  if (!keys.length) return false;
  const what = plural(conversations ? 'mail.noun.conversation' : 'mail.noun.message', keys.length);
  const ok = await confirmDialog({
    title: t('mail.sections.archiveTitle', { section: label }),
    body: t('mail.sections.archiveBody', { what, section: label }),
    confirmLabel: t('mail.sections.archiveAll'),
  });
  return ok ? archive(keys) : false;
}

/** A section or date heading: fold arrow, name, count, and "Archive all" where it applies. */
export function SectionHeading({ item, onArchiveAll }: Readonly<{ item: GridHeaderItem; onArchiveAll?: () => void }>) {
  return (
    <span class="mail-header-label">
      <span class={cx('mail-fold', item.folded && 'mail-fold-closed')} aria-hidden="true">
        ▾
      </span>
      <span>{item.label}</span>
      {item.count === null ? null : <span class="mail-header-count">{item.count}</span>}
      {onArchiveAll ? (
        // The heading's menu (menu key, Shift+F10, right-click) offers the same for the keyboard.
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          class="mail-header-action"
          title={t('mail.sections.archiveAllIn', { section: item.label })}
          onClick={(event) => {
            event.stopPropagation();
            onArchiveAll();
          }}
        >
          <Icon name="archive" size={14} />
          <span>{t('mail.sections.archiveAll')}</span>
        </button>
      ) : null}
    </span>
  );
}

/**
 * is:mentioned refused by the server (its header condition, which Stalwart
 * may not take): from now on it searches by the keyword Aird's server sets.
 * True while it switches (the list shows no error meanwhile).
 */
export function useMentionsFallback(query: string, views: readonly Pick<QueryView, 'status'>[]): boolean {
  const broken = !mentionsByKeyword.value && asksMentions(query) && views.some((view) => view.status === 'error');
  useEffect(() => {
    if (broken) mentionsByKeyword.value = true;
  }, [broken]);
  return broken;
}

/** Why "Mentions me" finds only mail Aird marked. */
export function MentionsNotice({ query }: Readonly<{ query: string }>) {
  if (!mentionsByKeyword.value || !asksMentions(query)) return null;
  return (
    <div class="mail-problems" role="status">
      {t('mail.filter.mentionsFallback')}
    </div>
  );
}

/** Why the Inbox shows as one list though sections are on. */
export function SectionsNotice({ plan }: Readonly<{ plan: ListPlan | null }>) {
  if (!categoriesFailed.value || plan?.role !== 'inbox' || plan.searching) return null;
  return (
    <div class="mail-problems" role="status">
      {t('mail.sections.unavailable')}
    </div>
  );
}
