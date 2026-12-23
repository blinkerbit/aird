// One poll: its question, the options with how many people picked each, and
// your vote. A vote shows at once (single choice: one click; multiple choice:
// picks are sent a moment after the last click) and can be taken back while
// the poll is open. Votes are anonymous; everyone who can open the poll sees
// the counts. References in the question show as chips; a mention of you in
// it is read when the poll is opened.
//
// With the Planner (flag 'planner'): ranked polls (Ranked.tsx) with their
// count so far while open, time polls whose slots show who is free
// (Slots.tsx), a quorum, named voters, and the decision with what to do with
// it, plus "Remind" (Outcome.tsx).
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import type { MenuEntry } from '@kit/menu';
import { MenuButton } from '@kit/menu';
import { EmptyState, Skeleton } from '@kit/states';
import { RefText } from '@kit/ref';
import { toast } from '@kit/toast';
import { copyReference } from '@lib/refs';
import { formatLocale } from '@lib/time';
import { navigate, t, useMe } from '@shell';
import type { BusyMap } from '../data/busy';
import { fullWhen, whenLabel } from '../data/format';
import type { PollRecord, Tally } from '../data/model';
import { isClosed, ms, optionText, pick, picksMany, quorumLeft, soloPeople, tally } from '../data/model';
import { readPollMention, usePollMentions } from '../data/mentions';
import { deletePoll, isSealedPoll, updatePoll, usePollRecord, vote } from '../data/store';
import { PollBadge, PollLocked } from '../e2ee/ui';
import { ChatChips } from './chats';
import { ChatShare } from './ChatShare';
import { LiveCount, Outcome, RemindButton } from './Outcome';
import { RankedBallot } from './Ranked';
import { busyPeople, SlotPeople, useSlotBusy, VotersLine } from './Slots';

/** The Planner is on for the reader. */
export function usePlanner(): boolean {
  return useMe()?.flags['planner'] === true;
}

/** Multiple choice: picks go out this long after the last click. */
const SEND_MS = 800;
/** setTimeout's longest wait. */
const MAX_WAIT_MS = 2_000_000_000;

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id));

/** Now, again when `at` passes (a poll closing while it is open on screen). */
export function useNow(at: number | null): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at === null || at <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(at - now + 50, MAX_WAIT_MS));
    return () => clearTimeout(timer);
  }, [at, now]);
  return now;
}

function copy(text: string, message: string): void {
  void navigator.clipboard.writeText(text).then(
    () => toast({ message, tone: 'success' }),
    () => undefined,
  );
}

interface OptionRowProps {
  readonly row: Tally;
  readonly closed: boolean;
  readonly multi: boolean;
  readonly onPick: () => void;
  /** What the option says (a time poll's slot), when not its label. */
  readonly label?: string;
  /** Under the button: who is free then, who picked it. */
  readonly extra?: ComponentChildren;
}

function OptionRow({ row, closed, multi, onPick, label = row.option.label, extra }: Readonly<OptionRowProps>) {
  const percent = Math.round(row.share * 100);
  return (
    <li>
      <button
        type="button"
        class="polls-option"
        aria-pressed={row.mine}
        aria-label={t('polls.option.aria', { label, count: row.votes, percent })}
        disabled={closed}
        data-mine={row.mine ? '' : undefined}
        data-leading={row.leading ? '' : undefined}
        data-multi={multi ? '' : undefined}
        style={{ '--share': String(row.share) }}
        onClick={onPick}
      >
        <span class="polls-option-bar" aria-hidden="true" />
        <span class="polls-option-mark" aria-hidden="true" />
        {/* The spaces keep the visible words apart, so they read as the start of the button's name. */}
        <span class="polls-option-label">{label}</span>{' '}
        <span class="polls-option-count" aria-hidden="true">
          {t('polls.option.count', { count: row.votes })}{' '}
          <span class="polls-option-percent">{percent}%</span>
        </span>
      </button>
      {extra ? <div class="polls-option-extra">{extra}</div> : null}
    </li>
  );
}

/** Under the votes: how many voted, whether votes are named, and how many more close it. */
function VotedLine({ poll, voters, planner }: Readonly<{ poll: PollRecord; voters: number; planner: boolean }>) {
  const left = planner ? quorumLeft(poll, voters) : null;
  return (
    <span>
      {t('polls.voted', { count: voters })} · {planner && poll.showVoters ? t('polls.named') : t('polls.anonymous')}
      {left !== null && !poll.decided ? <> · {t('polls.quorum.left', { count: left })}</> : null}
    </span>
  );
}

function hintOf(poll: PollRecord, planner: boolean): string {
  if (planner && poll.kind === 'time') return t('polls.hint.time');
  return picksMany(poll) ? t('polls.hint.multi') : t('polls.hint.single');
}

export function Ballot({ poll, closed }: Readonly<{ poll: PollRecord; closed: boolean }>) {
  const planner = usePlanner();
  if (planner && poll.kind === 'ranked') return <RankedBallot poll={poll} closed={closed} footer={(voters) => <VotedLine poll={poll} voters={voters} planner />} />;
  return <ChoiceBallot poll={poll} closed={closed} planner={planner} />;
}

/** A time poll's slots ask about the people's calendars. */
function useBusyFor(poll: PollRecord, on: boolean): { readonly people: readonly string[]; readonly busy: BusyMap | null } {
  const me = useMe()?.user.username ?? '';
  const people = on ? busyPeople(poll, me) : [];
  return { people, busy: useSlotBusy(poll, people, on) };
}

function ChoiceBallot({ poll, closed, planner }: Readonly<{ poll: PollRecord; closed: boolean; planner: boolean }>) {
  const many = picksMany(poll);
  const time = planner && poll.kind === 'time';
  const slots = useBusyFor(poll, time);
  const locale = formatLocale();
  // Picks clicked and not yet shown by the engine (multiple choice waits a moment before sending).
  const [draft, setDraft] = useState<readonly string[] | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef<readonly string[] | null>(null);
  const picks = draft ?? poll.myVotes;

  useEffect(() => {
    if (draft && !timer.current && sameSet(draft, poll.myVotes)) setDraft(null);
  }, [draft, poll.myVotes]);

  const send = (next: readonly string[]) => {
    timer.current = undefined;
    latest.current = null;
    vote(poll.id, next).done.then(
      () => setDraft((current) => (current === next ? null : current)),
      () => setDraft(null),
    );
  };
  // Picks waiting to go out leave with the poll (another poll opened, the screen closed).
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (latest.current) send(latest.current);
    },
    [poll.id],
  );

  const takeBack = () => {
    if (timer.current) clearTimeout(timer.current);
    latest.current = null;
    const none: readonly string[] = [];
    setDraft(none);
    send(none);
  };

  const choose = (optionId: string) => {
    const next = pick(poll, picks, optionId);
    setDraft(next);
    if (timer.current) clearTimeout(timer.current);
    if (!many) {
      send(next);
      return;
    }
    latest.current = next;
    timer.current = setTimeout(() => send(next), SEND_MS);
  };

  const { rows, voters } = tally(poll, picks);
  const extraOf = (row: Tally) => {
    const busy = time && slots.busy ? <SlotPeople option={row.option} people={slots.people} busy={slots.busy} /> : null;
    const named = planner && poll.showVoters ? <VotersLine names={row.option.voters ?? []} /> : null;
    return busy || named ? (
      <>
        {busy}
        {named}
      </>
    ) : undefined;
  };
  return (
    <section class="polls-ballot" aria-label={t('polls.ballot')} data-kind={planner ? poll.kind : undefined}>
      {closed ? null : <p class="polls-hint">{hintOf(poll, planner)}</p>}
      <ul class="polls-options">
        {rows.map((row) => (
          <OptionRow
            key={row.option.id}
            row={row}
            closed={closed}
            multi={many}
            onPick={() => choose(row.option.id)}
            label={time ? optionText(row.option, locale) : row.option.label}
            extra={extraOf(row)}
          />
        ))}
      </ul>
      <footer class="polls-ballot-foot">
        <VotedLine poll={poll} voters={voters} planner={planner} />
        {!closed && picks.length ? (
          <Button size="sm" variant="ghost" icon="undo" onClick={takeBack}>
            {t('polls.takeBack')}
          </Button>
        ) : null}
      </footer>
    </section>
  );
}

function pollMenu(poll: PollRecord, closed: boolean, share: () => void): MenuEntry[] {
  const link = `${globalThis.location.origin}/polls?id=${encodeURIComponent(poll.id)}`;
  const entries: MenuEntry[] = [{ id: 'link', label: t('polls.menu.copyLink'), icon: 'link', run: () => copy(link, t('polls.copied.link')) }];
  if (poll.slug) {
    const mention = () =>
      void copyReference({ kind: 'poll', name: poll.slug.toLowerCase() }, poll.question).then(
        () => toast({ message: t('polls.copied.mention'), tone: 'success' }),
        () => undefined,
      );
    entries.push({ id: 'slug', label: t('polls.menu.copyMention'), icon: 'at-sign', run: mention });
  }
  if (poll.canShare) entries.push({ id: 'chat', label: t('polls.menu.chat'), icon: 'message', run: share });
  if (!poll.canEdit) return entries;
  const remove = async () => {
    const ok = await confirmDialog({ title: t('polls.delete.title'), body: t('polls.delete.body'), confirmLabel: t('polls.delete.confirm'), danger: true });
    if (!ok) return;
    deletePoll(poll.id);
    navigate('/polls');
  };
  return [
    ...entries,
    closed
      ? { id: 'reopen', label: t('polls.menu.reopen'), icon: 'lock-open', run: () => updatePoll(poll.id, { closesAt: null }, t('polls.change.reopen')) }
      : { id: 'close', label: t('polls.menu.close'), icon: 'lock', run: () => updatePoll(poll.id, { closesAt: new Date().toISOString() }, t('polls.change.close')) },
    { kind: 'separator' },
    { id: 'delete', label: t('polls.menu.delete'), icon: 'trash', danger: true, run: remove },
  ];
}

const KIND_LABEL = { single: 'polls.single', multi: 'polls.multi', ranked: 'polls.ranked', time: 'polls.time' } as const;

/** The Planner's facts: the quorum, named votes, decided. */
function PlannerFacts({ poll }: Readonly<{ poll: PollRecord }>) {
  return (
    <>
      {poll.quorum === null ? null : <Chip size="sm" icon="users" label={t('polls.quorum.chip', { count: poll.quorum })} />}
      {poll.showVoters ? <Chip size="sm" icon="eye" label={t('polls.namedChip')} /> : null}
      {poll.decided ? <Chip size="sm" icon="flag" label={t('polls.decided')} /> : null}
    </>
  );
}

export function Facts({ poll, closed, now }: Readonly<{ poll: PollRecord; closed: boolean; now: number }>) {
  const planner = usePlanner();
  const oldKind = poll.multi ? 'multi' : 'single';
  const kind = planner ? poll.kind : oldKind;
  // Decided says closed already.
  const closedChip = closed && !(planner && poll.decided);
  return (
    <div class="polls-facts">
      <Chip size="sm" icon={poll.visibility === 'public' ? 'globe' : 'lock'} label={poll.visibility === 'public' ? t('polls.public') : t('polls.private')} />
      <ChatChips chats={poll.chats} />
      <Chip size="sm" icon={kind === 'time' ? 'calendar-clock' : 'vote'} label={t(KIND_LABEL[kind])} />
      {planner ? <PlannerFacts poll={poll} /> : null}
      {closedChip ? <Chip size="sm" icon="lock" label={t('polls.closed')} /> : null}
      {!closed && poll.closesAt ? <Chip size="sm" icon="clock" label={t('polls.closes', { when: whenLabel(poll.closesAt, now) })} title={fullWhen(poll.closesAt)} /> : null}
      {poll.tags.map((tag) => (
        <Chip key={tag.name} size="sm" icon="hash" label={tag.label || tag.name} />
      ))}
    </div>
  );
}

export interface PollViewProps {
  readonly id: string;
  readonly onEdit: (poll: PollRecord) => void;
}

export function PollView({ id, onEdit }: Readonly<PollViewProps>) {
  const poll = usePollRecord(id);
  const now = useNow(ms(poll?.closesAt));
  const planner = usePlanner();
  const [sharing, setSharing] = useState(false);
  // A mention of you in the question: read now, the dot stays while the poll is open.
  const mentions = usePollMentions();
  const [mentioned, setMentioned] = useState(false);
  useEffect(() => {
    if (readPollMention(id)) setMentioned(true);
  }, [id, mentions]);

  if (poll === null) {
    return (
      <EmptyState
        icon="vote"
        title={t('polls.gone.title')}
        body={t('polls.gone.body')}
        action={
          <Button variant="secondary" icon="arrow-left" onClick={() => navigate('/polls')}>
            {t('polls.back')}
          </Button>
        }
      />
    );
  }
  if (poll === undefined) {
    return (
      <div class="polls-view" aria-busy="true">
        <Skeleton lines={6} />
      </div>
    );
  }
  const closed = isClosed(poll, now);
  // The chats show as chips; this line names the people invited one by one.
  const solo = soloPeople(poll);
  return (
    <article class="polls-view" aria-labelledby={`poll-${poll.id}`}>
      <header class="polls-view-head">
        <Button class="polls-back" variant="ghost" size="sm" icon="arrow-left" onClick={() => navigate('/polls')}>
          {t('polls.back')}
        </Button>
        <div class="polls-view-tools">
          {poll.canEdit ? (
            <Button size="sm" variant="secondary" icon="pencil" onClick={() => onEdit(poll)}>
              {t('polls.edit')}
            </Button>
          ) : null}
          <MenuButton label={t('polls.menu.label')} icon="more" entries={pollMenu(poll, closed, () => setSharing(true))} />
        </div>
      </header>
      <h2 id={`poll-${poll.id}`} class="polls-question">
        <RefText text={poll.question} />
        {mentioned ? <span class="polls-mention-dot" role="img" aria-label={t('polls.mention.poll')} title={t('polls.mention.poll')} /> : null}
        <PollBadge poll={poll} onMakePrivate={() => updatePoll(poll.id, { visibility: 'private' }).done.then(() => undefined)} />
      </h2>
      <PollLocked locked={isSealedPoll(poll.id) && poll.question === t('polls.e2ee.lockedQuestion')} />
      <p class="polls-by">{poll.mine ? t('polls.byYou') : t('polls.by', { name: poll.organizer })}</p>
      <Facts poll={poll} closed={closed} now={now} />
      {planner ? <Outcome poll={poll} /> : null}
      {planner && !closed ? <LiveCount poll={poll} /> : null}
      <Ballot key={poll.id} poll={poll} closed={closed} />
      {planner && poll.mine && !closed ? (
        <div class="polls-view-remind">
          <RemindButton poll={poll} />
        </div>
      ) : null}
      {solo.length ? <p class="polls-people">{t('polls.sharedWith', { names: solo.join(', ') })}</p> : null}
      <ChatShare open={sharing} pollId={poll.id} question={poll.question} onClose={() => setSharing(false)} />
    </article>
  );
}
