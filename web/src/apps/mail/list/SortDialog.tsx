// Custom sort: up to three levels (sort by this, then by that), each with its
// direction, for the Inbox only or for every folder. Saved in mail.sort_levels
// with mail.sort set to 'custom'; data/list.ts turns the levels into JMAP sort
// comparators.
import { useState } from 'preact/hooks';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Check, Select, type ChoiceOption } from '@kit/field';
import { toast } from '@kit/toast';
import type { MessageKey } from '@contracts/ui';
import { getSetting, setSetting, t } from '@shell';
import type { SortLevel } from '../settings/defs';
import { KEYWORD } from '../data/types';

export const MAX_LEVELS = 3;

type Field = 'none' | 'receivedAt' | 'sentAt' | 'from' | 'to' | 'subject' | 'size' | 'unread' | 'starred';
type Order = 'up' | 'down';

const FIELD_LABEL: Readonly<Record<Field, MessageKey>> = {
  none: 'mail.sortLevels.none',
  receivedAt: 'mail.sortLevels.received',
  sentAt: 'mail.sortLevels.sent',
  from: 'mail.sortLevels.from',
  to: 'mail.sortLevels.to',
  subject: 'mail.sortLevels.subject',
  size: 'mail.sortLevels.size',
  unread: 'mail.sortLevels.unread',
  starred: 'mail.sortLevels.starred',
};

/** How each direction reads for a field: "Newest first", "A to Z", "Largest first", "First". */
function orderLabels(field: Field): Readonly<Record<Order, MessageKey>> {
  switch (field) {
    case 'receivedAt':
    case 'sentAt':
      return { up: 'mail.sortLevels.oldest', down: 'mail.sortLevels.newest' };
    case 'size':
      return { up: 'mail.sortLevels.smallest', down: 'mail.sortLevels.largest' };
    case 'unread':
    case 'starred':
      return { up: 'mail.sortLevels.first', down: 'mail.sortLevels.last' };
    default:
      return { up: 'mail.sortLevels.az', down: 'mail.sortLevels.za' };
  }
}

interface Row {
  readonly field: Field;
  readonly order: Order;
}

/** Newest and largest first, unread and starred first, names A to Z. */
const defaultOrder = (field: Field): Order => (field === 'receivedAt' || field === 'sentAt' || field === 'size' ? 'down' : 'up');

/** A saved level as the dialog shows it. Unread first is $seen ascending; starred first is $flagged descending. */
export function rowOf(level: SortLevel): Row {
  if (level.property === 'hasKeyword') {
    const starred = level.keyword === KEYWORD.flagged;
    const first = starred ? !level.isAscending : level.isAscending;
    return { field: starred ? 'starred' : 'unread', order: first ? 'up' : 'down' };
  }
  return { field: level.property, order: level.isAscending ? 'up' : 'down' };
}

/** The dialog's rows as levels to save (rows set to "none" are left out). */
export function levelsOf(rows: readonly Row[]): SortLevel[] {
  const out: SortLevel[] = [];
  for (const row of rows) {
    if (row.field === 'none') continue;
    if (row.field === 'unread') out.push({ property: 'hasKeyword', keyword: KEYWORD.seen, isAscending: row.order === 'up' });
    else if (row.field === 'starred') out.push({ property: 'hasKeyword', keyword: KEYWORD.flagged, isAscending: row.order !== 'up' });
    else out.push({ property: row.field, isAscending: row.order === 'up' });
  }
  return out.slice(0, MAX_LEVELS);
}

function startRows(): Row[] {
  const saved = (getSetting<readonly SortLevel[]>('mail.sort_levels') ?? []).slice(0, MAX_LEVELS).map(rowOf);
  const rows = saved.length ? saved : [{ field: 'receivedAt' as const, order: 'down' as const }];
  while (rows.length < MAX_LEVELS) rows.push({ field: 'none', order: 'down' });
  return rows;
}

export function SortDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const [rows, setRows] = useState<Row[]>(startRows);
  const [everywhere, setEverywhere] = useState(getSetting<boolean>('mail.sort_everywhere') === true);
  const [busy, setBusy] = useState(false);
  const fields = (Object.keys(FIELD_LABEL) as Field[]).map((field): ChoiceOption<Field> => ({ value: field, label: t(FIELD_LABEL[field]) }));
  const change = (at: number, patch: Partial<Row>) => setRows(rows.map((row, index) => (index === at ? { ...row, ...patch } : row)));
  const levels = levelsOf(rows);
  const save = async () => {
    setBusy(true);
    try {
      await setSetting('mail.sort_levels', levels);
      await setSetting('mail.sort_everywhere', everywhere);
      await setSetting('mail.sort', levels.length ? 'custom' : 'newest');
      toast({ message: t('mail.sortLevels.saved'), tone: 'success' });
      onClose();
    } catch {
      toast({ message: t('mail.sortLevels.failed'), tone: 'error' });
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      size="md"
      title={t('mail.sortLevels.title')}
      description={t('mail.sortLevels.hint')}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.tabs.cancel')}
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {t('mail.sortLevels.apply')}
          </Button>
        </>
      }
    >
      <ol class="mail-sort-levels">
        {rows.map((row, at) => {
          const labels = orderLabels(row.field);
          // A level after a "none" sorts nothing: it waits for the one before it.
          const off = at > 0 && rows.slice(0, at).some((before) => before.field === 'none');
          return (
            <li key={at} class="mail-sort-level">
              <Select<Field>
                label={t(at === 0 ? 'mail.sortLevels.sortBy' : 'mail.sortLevels.thenBy')}
                value={off ? 'none' : row.field}
                onChange={(field) => change(at, { field, order: defaultOrder(field) })}
                options={at === 0 ? fields.filter((option) => option.value !== 'none') : fields}
              />
              {row.field === 'none' || off ? null : (
                <Select<Order>
                  label={t('mail.sortLevels.order')}
                  value={row.order}
                  onChange={(order) => change(at, { order })}
                  options={[
                    { value: 'up', label: t(labels.up) },
                    { value: 'down', label: t(labels.down) },
                  ]}
                />
              )}
            </li>
          );
        })}
      </ol>
      <Check label={t('mail.sortLevels.everywhere')} description={t('mail.sortLevels.everywhereHint')} checked={everywhere} onChange={setEverywhere} />
    </Dialog>
  );
}
