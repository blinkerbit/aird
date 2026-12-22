// "Add to list" for an email or a chat message: pick one of the lists you can
// add lines to, and a line referencing it goes at the end (an email as its
// '>>' reference, a chat message as its link), optionally with a due time
// that reminds you. When the list is shared, the usual questions follow
// ("Let people here see it?" for your own email).
import { useMemo, useRef, useState } from 'preact/hooks';
import type { RefOption, RefToken } from '@contracts/refs';
import type { EntityRef } from '@contracts/wire.generated';
import { CAPABILITIES, getEngine } from '@engine';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog, openDialog } from '@kit/dialog';
import { Check, SearchField, TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { accessQuestions, RefGuideButton, useRefInput } from '@kit/ref';
import { toast } from '@kit/toast';
import { nameFor } from '@lib/refs';
import type { PlainDate, PlainTime } from '@lib/time';
import { addDays, localTimeZone, toInstant, todayIn } from '@lib/time';
import { navigate, t } from '@shell';
import type { ListRecord } from '../data/model';
import { newItemId, sortItems, toItem } from '../data/model';
import { keyBetween } from '../data/order';
import { changeItems, refusal, useIndex } from '../data/store';
import { linePlace } from './outline/place';

/** What a line about `source` says, and the reference in it (null for a plain link). */
export interface LineSource {
  readonly text: string;
  readonly option: RefOption | null;
  readonly token: RefToken | null;
}

const zone = localTimeZone();

/** The person's own mail account ('' when Mail isn't there). */
async function primaryMailAccount(): Promise<string> {
  try {
    const session = await getEngine().jmapSession();
    return session.primaryAccounts[CAPABILITIES.mail] ?? '';
  } catch {
    return '';
  }
}

/** The line's starting text: an email's reference (the registry names it), or a chat message's title and link. */
export async function lineSource(ref: EntityRef, origin: string = globalThis.location.origin): Promise<LineSource> {
  const title = (ref.title ?? '').trim();
  if (ref.kind === 'mail.email') {
    // Your own mailbox's mail is named without its account, as '>>' names it (one name per email).
    const account = ref.accountId && ref.accountId !== (await primaryMailAccount()) ? ref.accountId : '';
    const option: RefOption = { kind: 'mail', id: ref.id, title, personal: true, ...(account ? { accountId: account } : {}) };
    const named = await nameFor({ kind: 'mail', id: ref.id, title, ...(account ? { accountId: account } : {}) });
    return { text: named.token, option, token: { kind: named.kind, name: named.name } };
  }
  const url = ref.url ?? '';
  const link = url.startsWith('/') ? origin + url : url;
  const words = title.split('\n')[0]?.slice(0, 200) ?? '';
  return { text: [words, link].filter(Boolean).join(' '), option: null, token: null };
}

/** Where a new line goes: after the list's last line (asked for now, so it lands at the end). */
async function endOf(listId: string): Promise<string> {
  const reply = await getEngine().http.post<{ list?: readonly Readonly<Record<string, unknown>>[] }>('/api/next/lists/get', { type: 'ListItem', account: listId, ids: null });
  const items = sortItems((reply.list ?? []).map((raw) => toItem(raw, listId)));
  return keyBetween(items[items.length - 1]?.order ?? null, null);
}

export interface AddedLine {
  readonly listId: string;
  readonly itemId: string;
}

/** Put the line at the end of the list; with `due`, it reminds you then. */
export async function addLine(list: ListRecord, text: string, due: string | null): Promise<AddedLine> {
  const order = await endOf(list.id);
  const itemId = newItemId();
  const handle = changeItems(list.id, {
    create: { [itemId]: { text, kind: 'checkbox', depth: 0, order, ...(due ? { dueAt: due, remindAt: due } : {}) } },
    label: t('lists.change.add'),
  });
  await handle.queued;
  return { listId: list.id, itemId };
}

interface FormProps {
  readonly source: LineSource;
  readonly onDone: (added: AddedLine | null) => void;
}

function ListChoice({ list, chosen, onChoose }: Readonly<{ list: ListRecord; chosen: boolean; onChoose: () => void }>) {
  return (
    <li>
      <button type="button" class="lists-add-to-row" aria-pressed={chosen} onClick={onChoose}>
        <Icon name={chosen ? 'circle-check' : 'list-checks'} size={16} />
        <span class="min-w-0 flex-1 truncate">{list.title || t('lists.untitled')}</span>
        {list.mine ? null : <span class="text-xs text-fg-muted">{list.organizer}</span>}
      </button>
    </li>
  );
}

function AddForm({ source, onDone }: Readonly<FormProps>) {
  const index = useIndex();
  const [find, setFind] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [text, setText] = useState(source.text);
  const [remind, setRemind] = useState(false);
  const [date, setDate] = useState<PlainDate | null>(() => addDays(todayIn(zone), 1));
  const [time, setTime] = useState<PlainTime | null>({ hour: 9, minute: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const mayAdd = useMemo(() => index.lists.filter((list) => list.canEdit), [index.lists]);
  const shown = useMemo(() => {
    const wanted = find.trim().toLowerCase();
    return wanted ? mayAdd.filter((list) => list.title.toLowerCase().includes(wanted)) : mayAdd;
  }, [mayAdd, find]);
  const list = mayAdd.find((entry) => entry.id === chosen) ?? null;
  const place = useMemo(() => (list ? linePlace(list, 'new') : null), [list]);
  const refs = useRefInput(box, { place });

  const add = async () => {
    if (!list) {
      setError(t('lists.addTo.pickList'));
      return;
    }
    if (!text.trim()) {
      setError(t('lists.addTo.needText'));
      return;
    }
    const due = remind && date ? new Date(toInstant(date, time ?? { hour: 9, minute: 0 }, zone)).toISOString() : null;
    if (due && Date.parse(due) <= Date.now()) {
      setError(t('lists.addTo.pastDue'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const added = await addLine(list, text.trim(), due);
      onDone(added);
      toast({ message: t('lists.addTo.done', { title: list.title || t('lists.untitled') }), tone: 'success', action: { label: t('lists.addTo.open'), run: () => openAdded(added) } });
      // Others can see the list: offer them what the line points at (your own email: a read-only copy).
      if (source.option && source.token && text.includes(`>>${source.token.name}`)) void accessQuestions(linePlace(list, added.itemId), source.option, source.token);
    } catch (failure) {
      setBusy(false);
      setError(refusal(failure));
    }
  };

  return (
    <form
      class="lists-add-to"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <SearchField label={t('lists.addTo.find')} hideLabel placeholder={t('lists.addTo.find')} value={find} onValue={setFind} size="sm" autoFocus />
      {index.status === 'loading' && !index.lists.length ? <p class="lists-quiet">{t('lists.addTo.loading')}</p> : null}
      {index.status !== 'loading' && !shown.length ? <p class="lists-quiet">{mayAdd.length ? t('lists.find.none') : t('lists.addTo.noLists')}</p> : null}
      <ul class="lists-add-to-lists" aria-label={t('lists.addTo.lists')}>
        {shown.slice(0, 50).map((entry) => (
          <ListChoice key={entry.id} list={entry} chosen={entry.id === chosen} onChoose={() => setChosen(entry.id)} />
        ))}
      </ul>
      <TextArea ref={box} label={t('lists.addTo.text')} value={text} onValue={setText} rows={2} maxRows={6} labelAction={<RefGuideButton onOpen={refs.openGuide} />} />
      {refs.ui}
      <Check label={t('lists.addTo.remind')} description={t('lists.addTo.remindHint')} checked={remind} onChange={setRemind} variant="switch" />
      {remind ? (
        <div class="lists-schedule-row">
          <DateField label={t('lists.item.dueDate')} value={date} onValue={setDate} size="sm" />
          <TimeField label={t('lists.item.dueTime')} value={time} onValue={setTime} size="sm" />
        </div>
      ) : null}
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="lists-form-actions">
        <Button variant="ghost" onClick={() => onDone(null)}>
          {t('lists.cancel')}
        </Button>
        <Button variant="primary" type="submit" busy={busy} disabled={!list}>
          {t('lists.addTo.add')}
        </Button>
      </div>
    </form>
  );
}

/** Ask where to add a line about `ref`; resolves with the new line, or null when cancelled. */
export async function addToList(ref: EntityRef): Promise<AddedLine | null> {
  let source: LineSource;
  try {
    source = await lineSource(ref);
  } catch {
    // No short name for the email (offline, or it's gone): its link stands in.
    source = { text: [ref.title ?? '', ref.url ? globalThis.location.origin + ref.url : ''].filter(Boolean).join(' '), option: null, token: null };
  }
  const added = await openDialog<AddedLine>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('lists.addTo.title')} size="sm" variant="sheet">
      <AddForm source={source} onDone={slot.done} />
    </Dialog>
  ));
  return added;
}

/** Open the line just added (the toast's "Open"). */
export function openAdded(added: AddedLine): void {
  navigate(`/lists?id=${encodeURIComponent(added.listId)}&note=${encodeURIComponent(added.itemId)}`);
}
