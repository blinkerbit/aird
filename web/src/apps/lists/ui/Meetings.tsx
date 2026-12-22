// Meetings scheduled from a list, one of its lines, or a group: they go on the
// calendar of everyone involved (and get an invite email), optionally with a
// call room. These use the Lists routes that already do all of that.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { confirmDialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import type { PlainDate, PlainTime } from '@lib/time';
import { addDays, dayOfWeek, localTimeZone, todayIn, toInstant } from '@lib/time';
import { t } from '@shell';
import { fullWhen, whenLabel } from '../data/format';
import { isSealedList } from '../data/store';
import { EVENT_TITLE_FIELD, listSpace, shown } from '../e2ee/sealed';
import { finishMeeting, sealEventTitle } from '../e2ee/write';

export type MeetingScope = { readonly kind: 'list'; readonly id: string; readonly itemId?: string } | { readonly kind: 'group'; readonly id: string };

interface Card {
  readonly id: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly repeat: string;
  readonly join: string;
  readonly itemId: string;
  readonly organizer: string;
  readonly canManage: boolean;
  readonly people: readonly string[];
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

function readCards(reply: unknown): Card[] {
  const cards = isRaw(reply) && Array.isArray(reply['cards']) ? reply['cards'].filter(isRaw) : [];
  return cards
    .map((card) => ({
      id: str(card['id']),
      title: str(card['title']),
      startsAt: str(card['starts_at']),
      endsAt: str(card['ends_at']),
      repeat: str(card['repeat_label']),
      join: str(card['join']),
      itemId: str(card['item_id']),
      organizer: str(card['organizer']),
      canManage: card['can_manage'] === true,
      people: Array.isArray(card['people']) ? card['people'].map((person) => (isRaw(person) ? str(person['display_name']) || str(person['username']) : str(person))).filter(Boolean) : [],
    }))
    .filter((card) => card.id);
}

const base = (scope: MeetingScope) => (scope.kind === 'list' ? `/api/lists/${encodeURIComponent(scope.id)}` : `/api/list-groups/${encodeURIComponent(scope.id)}`);
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
type Repeat = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly';

function repeatSpec(repeat: Repeat, date: PlainDate): Record<string, unknown> | null {
  if (repeat === 'none') return null;
  if (repeat === 'daily') return { freq: 'daily', interval: 1 };
  if (repeat === 'weekdays') return { freq: 'daily', daily_mode: 'weekday' };
  if (repeat === 'weekly') return { freq: 'weekly', interval: 1, by_day: [DAYS[dayOfWeek(date)] ?? 'MO'] };
  return { freq: 'monthly', interval: 1, monthly_mode: 'day', month_day: date.day };
}

export function Meetings({ scope, canSchedule, title }: Readonly<{ scope: MeetingScope; canSchedule: boolean; title: string }>) {
  const [cards, setCards] = useState<readonly Card[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    getEngine()
      .http.get<unknown>(scope.kind === 'list' ? `${base(scope)}/calendar` : base(scope), { signal: stop.signal })
      .then(
        (reply) => {
          const all = readCards(reply);
          setCards(scope.kind === 'list' && scope.itemId ? all.filter((card) => card.itemId === scope.itemId) : all);
          setFailed(false);
        },
        () => {
          if (!stop.signal.aborted) {
            setCards([]);
            setFailed(true);
          }
        },
      );
    return () => stop.abort();
  }, [scope.kind, scope.id, scope.kind === 'list' ? scope.itemId : '', round]);

  const reload = () => setRound((value) => value + 1);

  const cancel = async (card: Card) => {
    const ok = await confirmDialog({ title: t('lists.meetings.cancelTitle'), body: t('lists.meetings.cancelBody', { title: card.title }), confirmLabel: t('lists.meetings.cancel'), danger: true });
    if (!ok) return;
    await getEngine().http.del(`${base(scope)}/events/${encodeURIComponent(card.id)}`);
    toast({ message: t('lists.meetings.cancelled'), tone: 'success' });
    reload();
  };

  const resend = async (card: Card) => {
    await getEngine().http.post(`${base(scope)}/events/${encodeURIComponent(card.id)}/invite`, {});
    toast({ message: t('lists.meetings.resent'), tone: 'success' });
  };

  return (
    <section class="lists-meetings" aria-label={t('lists.meetings.title')}>
      <div class="lists-section-head">
        <h3 class="lists-section-title">{t('lists.meetings.title')}</h3>
        {canSchedule && !adding ? (
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(true)}>
            {t('lists.meetings.schedule')}
          </Button>
        ) : null}
      </div>
      {adding ? (
        <ScheduleForm
          scope={scope}
          title={title}
          onDone={(made) => {
            setAdding(false);
            if (made) reload();
          }}
        />
      ) : null}
      {cards === null ? <Spinner size="sm" label={t('lists.meetings.loading')} /> : null}
      {failed ? <p class="lists-quiet">{t('lists.meetings.failed')}</p> : null}
      {cards && !cards.length && !failed && !adding ? <p class="lists-quiet">{t('lists.meetings.none')}</p> : null}
      {cards?.length ? (
        <ul class="lists-meeting-list">
          {cards.map((card) => (
            <li key={card.id} class="lists-meeting">
              <Icon name="calendar-clock" size={18} />
              <div class="min-w-0 flex-1">
                <p class="truncate font-medium">{scope.kind === 'list' ? shown(listSpace(scope.id), EVENT_TITLE_FIELD, card.title) : card.title}</p>
                <p class="text-xs text-fg-muted" title={fullWhen(card.startsAt)}>
                  {whenLabel(card.startsAt)}
                  {card.repeat ? ` · ${card.repeat}` : ''}
                  {card.people.length ? ` · ${card.people.join(', ')}` : ''}
                </p>
              </div>
              {card.join ? (
                <Button size="xs" variant="soft" icon="video" onClick={() => window.open(card.join, '_blank', 'noopener')}>
                  {t('lists.meetings.join')}
                </Button>
              ) : null}
              {card.canManage ? (
                <>
                  <IconButton icon="send" label={t('lists.meetings.resend')} size="xs" variant="ghost" onClick={() => resend(card)} />
                  <IconButton icon="trash" label={t('lists.meetings.cancel')} size="xs" variant="ghost" onClick={() => cancel(card)} />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ScheduleForm({ scope, title, onDone }: Readonly<{ scope: MeetingScope; title: string; onDone: (made: boolean) => void }>) {
  const zone = localTimeZone();
  const [name, setName] = useState(title.split('\n')[0]?.slice(0, 200) ?? '');
  const [date, setDate] = useState<PlainDate | null>(() => addDays(todayIn(zone), 1));
  const [time, setTime] = useState<PlainTime | null>({ hour: 10, minute: 0 });
  const [minutes, setMinutes] = useState('30');
  const [repeat, setRepeat] = useState<Repeat>('none');
  const [call, setCall] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!name.trim()) {
      setError(t('lists.meetings.needTitle'));
      return;
    }
    if (!date || !time) {
      setError(t('lists.meetings.needTime'));
      return;
    }
    const start = toInstant(date, time, zone);
    const end = start + Number(minutes) * 60_000;
    const body: Record<string, unknown> = {
      // An end-to-end list's meeting title is sealed (calendars get "Aird list item").
      title: scope.kind === 'list' && isSealedList(scope.id) ? await sealEventTitle(scope.id, name.trim()) : name.trim(),
      starts_at: new Date(start).toISOString(),
      ends_at: new Date(end).toISOString(),
      meet: call,
    };
    if (scope.kind === 'list' && scope.itemId) body['item_id'] = scope.itemId;
    const spec = repeatSpec(repeat, date);
    if (spec) body['repeat'] = spec;
    let made: unknown;
    try {
      made = await getEngine().http.post(`${base(scope)}/events`, body);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t('lists.meetings.failedSave'));
      throw failure;
    }
    // An end-to-end list's call is an end-to-end meeting: its title is sealed in its own space next.
    const meetId = isRaw(made) && made['meet_draft'] === true ? str(made['meet_id']) : '';
    if (meetId) await finishMeeting(meetId, name.trim(), title).catch(() => toast({ message: t('lists.e2ee.meetFailed'), tone: 'error' }));
    toast({ message: t('lists.meetings.scheduled'), tone: 'success' });
    onDone(true);
  };

  return (
    <div class="lists-schedule">
      <TextField label={t('lists.meetings.name')} value={name} onValue={setName} size="sm" />
      <div class="lists-schedule-row">
        <DateField label={t('lists.meetings.date')} value={date} onValue={setDate} size="sm" />
        <TimeField label={t('lists.meetings.time')} value={time} onValue={setTime} size="sm" />
        <Select
          label={t('lists.meetings.length')}
          size="sm"
          value={minutes}
          onChange={setMinutes}
          options={['15', '30', '45', '60', '90', '120'].map((value) => ({ value, label: t('lists.meetings.minutes', { count: Number(value) }) }))}
        />
      </div>
      <Select
        label={t('lists.meetings.repeat')}
        size="sm"
        value={repeat}
        onChange={setRepeat}
        options={(['none', 'daily', 'weekdays', 'weekly', 'monthly'] as const).map((value) => ({ value, label: t(`lists.meetings.repeat.${value}`) }))}
      />
      <Check label={t('lists.meetings.call')} description={t('lists.meetings.callHint')} checked={call} onChange={setCall} size="sm" />
      <p class="text-xs text-fg-muted">{t('lists.meetings.inviteHint')}</p>
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="lists-schedule-actions">
        <Button size="sm" variant="ghost" onClick={() => onDone(false)}>
          {t('lists.cancel')}
        </Button>
        <Button size="sm" variant="primary" onClick={save}>
          {t('lists.meetings.schedule')}
        </Button>
      </div>
    </div>
  );
}
