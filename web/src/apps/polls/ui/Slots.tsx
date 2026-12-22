// A time poll's slots (the Planner): under each slot, who of the poll's
// people is free or busy then, from their calendars (data/busy.ts: busy blocks
// only, never what the events are). People the server can't say about show as
// unknown. And, on polls that show who voted, the names of who picked it.
import { useEffect, useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import type { BusyMap, BusyMark } from '../data/busy';
import { BUSY_PEOPLE, fetchPollBusy, markOf, slotsSpan } from '../data/busy';
import type { PollOption, PollRecord } from '../data/model';
import { pollPeople } from '../data/model';
import { t } from '@shell';

/** Whose calendars to ask about: a private poll's people, else the organizer and the named voters. */
export function busyPeople(poll: PollRecord, me: string): string[] {
  const names = new Map<string, string>();
  const add = (name: string) => {
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  };
  if (poll.visibility === 'private') pollPeople(poll).forEach(add);
  else add(poll.organizer);
  for (const option of poll.options) (option.voters ?? []).forEach(add);
  add(me);
  return [...names.values()].slice(0, BUSY_PEOPLE);
}

/** Busy times of `people` across the poll's slots; null until known (or when the server can't say). */
export function useSlotBusy(poll: PollRecord, people: readonly string[], on: boolean): BusyMap | null {
  const [busy, setBusy] = useState<BusyMap | null>(null);
  const span = on ? slotsSpan(poll.options) : null;
  const key = span ? `${poll.id}|${people.join(',')}|${span.from}|${span.to}` : '';
  useEffect(() => {
    if (!span || !people.length) {
      setBusy(null);
      return;
    }
    const stop = new AbortController();
    fetchPollBusy(people, span.from, span.to, stop.signal).then(
      (map) => {
        if (!stop.signal.aborted) setBusy(map);
      },
      () => {
        if (!stop.signal.aborted) setBusy(null);
      },
    );
    return () => stop.abort();
  }, [key]);
  return busy;
}

const MARK_ORDER: readonly BusyMark[] = ['free', 'busy', 'unknown'];

/** "2 free, 1 busy" and the people's pictures, each with a free/busy mark. */
export function SlotPeople({ option, people, busy }: Readonly<{ option: PollOption; people: readonly string[]; busy: BusyMap }>) {
  const marks = people.map((name) => ({ name, mark: markOf(busy, name, option) }));
  const by = (mark: BusyMark) => marks.filter((entry) => entry.mark === mark).map((entry) => entry.name);
  const free = by('free');
  const taken = by('busy');
  const unknown = by('unknown');
  if (!free.length && !taken.length) return null;
  const sorted = [...marks].sort((a, b) => MARK_ORDER.indexOf(a.mark) - MARK_ORDER.indexOf(b.mark));
  const said = [
    free.length ? t('polls.slots.freeNames', { names: free.join(', ') }) : '',
    taken.length ? t('polls.slots.busyNames', { names: taken.join(', ') }) : '',
    unknown.length ? t('polls.slots.unknownNames', { names: unknown.join(', ') }) : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <span class="polls-slot-people" title={said}>
      <span class="polls-slot-faces" aria-hidden="true">
        {sorted.slice(0, 6).map((entry) => (
          <span key={entry.name} class="polls-slot-face" data-mark={entry.mark}>
            <Avatar person={{ username: entry.name, name: entry.name, avatarUrl: `/api/avatar/${encodeURIComponent(entry.name)}` }} size={18} label="" />
          </span>
        ))}
        {sorted.length > 6 ? <span class="polls-slot-more">+{sorted.length - 6}</span> : null}
      </span>
      <span class="polls-slot-sum" aria-hidden="true">
        {t('polls.slots.sum', { free: free.length, busy: taken.length })}
      </span>
      <span class="sr-only">{said}</span>
    </span>
  );
}

/** Who picked an option, on polls that show who voted. */
export function VotersLine({ names }: Readonly<{ names: readonly string[] }>) {
  if (!names.length) return null;
  return <span class="polls-voters">{t('polls.votersLine', { names: names.join(', ') })}</span>;
}
