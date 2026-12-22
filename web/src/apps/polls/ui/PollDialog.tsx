// A new poll, or the organizer's edit of one: the question, its options (Enter
// adds the next one; pasting several lines makes one option each), whether
// people may pick more than one, an optional closing time, who can open it,
// tags and the short name references use ('%%lunch-friday'). The question
// takes references ('@' for people, '$$' for lists and the rest, Ctrl/⌘+K); a
// private poll's people take groups too ("Everyone in Family, now and later"
// or "Just the 4 people now"), with exceptions. Editing keeps votes wherever
// it can: a renamed option keeps its votes, a removed one loses them.
//
// With the Planner (flag 'planner') "Let people pick more than one" becomes
// the poll's kind (pick one, pick any, rank them, find a time: slots instead
// of options), with a quorum that closes it and "Show who voted". Those three
// change only until the first vote.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedClipboardEvent, TargetedKeyboardEvent } from 'preact';
import type { RefPlace } from '@contracts/refs';
import { Button, IconButton } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup, TextArea, TextField } from '@kit/field';
import { RefGuideButton, useRefInput } from '@kit/ref';
import type { PlainDate, PlainTime } from '@lib/time';
import { addDays, localTimeZone, toInstant, todayIn, zonedParts } from '@lib/time';
import { navigate, t } from '@shell';
import { UserTagField, useUserTags } from '@shell/parts/tags';
import type { PollKind, PollRecord } from '../data/model';
import { LABEL_MAX, linesOf, MAX_OPTIONS, MIN_OPTIONS, ms, newOptionId, pollPeople, QUESTION_MAX, QUORUM_MAX, slugFrom, soloPeople, tally } from '../data/model';
import type { PollOptionInput, PollPatch } from '../data/store';
import { createPoll, refusal, updatePoll } from '../data/store';
import { chatNames } from './chats';
import type { PeopleValue } from './PeopleField';
import { groupsPatch, PeopleField, peopleParts, peopleValue, sameSet } from './PeopleField';
import { usePlanner } from './PollView';
import type { SlotInput } from './SlotsField';
import { checkSlots, slotsOf, SlotsField } from './SlotsField';

export interface PollDialogProps {
  readonly open: boolean;
  /** null: a new poll. */
  readonly poll: PollRecord | null;
  readonly me: string;
  readonly onClose: () => void;
}

export function PollDialog(props: Readonly<PollDialogProps>) {
  const { open, poll, onClose } = props;
  return (
    <Dialog open={open} onClose={onClose} title={poll ? t('polls.editTitle') : t('polls.new.title')} size="md" variant="sheet" dismissable={false}>
      {open ? <PollForm key={poll?.id ?? 'new'} {...props} /> : null}
    </Dialog>
  );
}

interface Deadline {
  readonly on: boolean;
  readonly date: PlainDate | null;
  readonly time: PlainTime | null;
}

const zone = localTimeZone();
const blank = (): PollOptionInput => ({ id: newOptionId(), label: '' });

function deadlineOf(poll: PollRecord | null): Deadline {
  const at = ms(poll?.closesAt);
  if (at === null) return { on: false, date: addDays(todayIn(zone), 1), time: { hour: 17, minute: 0 } };
  const { date, time } = zonedParts(at, zone);
  return { on: true, date, time };
}

function closesAtOf(deadline: Deadline): string | null {
  if (!deadline.on || !deadline.date) return null;
  return new Date(toInstant(deadline.date, deadline.time ?? { hour: 17, minute: 0 }, zone)).toISOString();
}

/** The options to send (blank rows dropped), or why they don't make a poll. */
function checkOptions(options: readonly PollOptionInput[]): { readonly options: PollOptionInput[]; readonly error: string | null } {
  const kept = options.map((option) => ({ id: option.id, label: option.label.trim() })).filter((option) => option.label);
  const seen = new Set<string>();
  for (const option of kept) {
    const key = option.label.toLocaleLowerCase();
    if (seen.has(key)) return { options: kept, error: t('polls.form.sameOption', { label: option.label }) };
    seen.add(key);
  }
  return { options: kept, error: kept.length < MIN_OPTIONS ? t('polls.form.needOptions') : null };
}

const optionKey = (option: { readonly id: string; readonly label: string; readonly startsAt?: string | null; readonly endsAt?: string | null }) => `${option.id}\n${option.label}\n${ms(option.startsAt) ?? ''}\n${ms(option.endsAt) ?? ''}`;

type Patch = { -readonly [K in keyof PollPatch]: PollPatch[K] };

/** The Planner's fields that changed (the kind, the quorum, "Show who voted"). */
function plannerChanges(poll: PollRecord, next: PollPatch): Patch {
  const patch: Patch = {};
  if (next.kind !== undefined && next.kind !== poll.kind) patch.kind = next.kind;
  if (next.quorum !== undefined && next.quorum !== poll.quorum) patch.quorum = next.quorum;
  if (next.showVoters !== undefined && next.showVoters !== poll.showVoters) patch.showVoters = next.showVoters;
  return patch;
}

/** What changed between the poll and the form (edits send only that). */
function changes(poll: PollRecord, next: PollPatch & { readonly options: readonly PollOptionInput[] }): PollPatch {
  const patch: Patch = plannerChanges(poll, next);
  if (next.question !== poll.question) patch.question = next.question;
  const before = poll.options.map(optionKey).join('\n\n');
  if (next.options.map(optionKey).join('\n\n') !== before) patch.options = next.options;
  if (next.multi !== poll.multi) patch.multi = next.multi;
  if (next.visibility !== poll.visibility) patch.visibility = next.visibility;
  // Only the people invited one by one are edited here: the server keeps the chats' people.
  if (next.visibility === 'private' && (next.people ?? []).join('\n') !== soloPeople(poll).join('\n')) patch.people = next.people;
  if (next.groups && next.except && (!sameSet(next.groups, poll.groups.map((group) => group.id)) || !sameSet(next.except, poll.except))) {
    patch.groups = next.groups;
    patch.except = next.except;
  }
  if (next.closesAt !== poll.closesAt && ms(next.closesAt) !== ms(poll.closesAt)) patch.closesAt = next.closesAt ?? null;
  if (next.slug !== undefined && next.slug !== poll.slug) patch.slug = next.slug;
  if (next.tagIds) patch.tagIds = next.tagIds;
  return patch;
}

function OptionsField({ options, onChange }: Readonly<{ options: readonly PollOptionInput[]; onChange: (next: PollOptionInput[]) => void }>) {
  const fields = useRef(new Map<string, HTMLInputElement>());
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (focus) fields.current.get(focus)?.focus();
  }, [focus, options.length]);

  const edit = (id: string, label: string) => onChange(options.map((option) => (option.id === id ? { ...option, label } : option)));
  const insertAfter = (id: string, labels: readonly string[]) => {
    const at = options.findIndex((option) => option.id === id);
    const made = labels.map((label) => ({ id: newOptionId(), label }));
    const next = [...options.slice(0, at + 1), ...made, ...options.slice(at + 1)].slice(0, MAX_OPTIONS);
    onChange(next);
    setFocus(made.at(-1)?.id ?? null);
  };
  const onKey = (option: PollOptionInput, event: TargetedKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    const at = options.findIndex((entry) => entry.id === option.id);
    const following = options[at + 1];
    if (following) setFocus(following.id);
    else if (option.label.trim() && options.length < MAX_OPTIONS) insertAfter(option.id, ['']);
  };
  const onPaste = (option: PollOptionInput, event: TargetedClipboardEvent<HTMLInputElement>) => {
    const lines = linesOf(event.clipboardData?.getData('text/plain') ?? '');
    if (lines.length < 2) return;
    event.preventDefault();
    const [first = '', ...rest] = lines;
    const at = options.findIndex((entry) => entry.id === option.id);
    const made = rest.map((label) => ({ id: newOptionId(), label }));
    onChange([...options.slice(0, at), { ...option, label: option.label + first }, ...made, ...options.slice(at + 1)].slice(0, MAX_OPTIONS));
  };

  return (
    <fieldset class="polls-form-options">
      <legend class="polls-form-legend">{t('polls.form.options')}</legend>
      <ol class="polls-form-option-list">
        {options.map((option, index) => (
          <li key={option.id} class="polls-form-option">
            <TextField
              label={t('polls.form.option', { n: index + 1 })}
              hideLabel
              placeholder={t('polls.form.option', { n: index + 1 })}
              value={option.label}
              onValue={(label) => edit(option.id, label)}
              maxLength={LABEL_MAX}
              size="sm"
              class="flex-1"
              ref={(element: HTMLInputElement | null) => {
                if (element) fields.current.set(option.id, element);
                else fields.current.delete(option.id);
              }}
              onKeyDown={(event: TargetedKeyboardEvent<HTMLInputElement>) => onKey(option, event)}
              onPaste={(event: TargetedClipboardEvent<HTMLInputElement>) => onPaste(option, event)}
            />
            <IconButton
              icon="x"
              size="sm"
              variant="ghost"
              label={t('polls.form.removeOption', { n: index + 1 })}
              disabled={options.length <= MIN_OPTIONS}
              onClick={() => onChange(options.filter((entry) => entry.id !== option.id))}
            />
          </li>
        ))}
      </ol>
      <Button size="sm" variant="ghost" icon="plus" disabled={options.length >= MAX_OPTIONS} onClick={() => insertAfter(options.at(-1)?.id ?? '', [''])}>
        {t('polls.form.addOption')}
      </Button>
      <p class="polls-form-hint">{t('polls.form.optionsHint')}</p>
    </fieldset>
  );
}

function DeadlineField({ deadline, onChange }: Readonly<{ deadline: Deadline; onChange: (next: Deadline) => void }>) {
  return (
    <div class="polls-form-deadline">
      <Check label={t('polls.form.closes')} description={t('polls.form.closesHint')} checked={deadline.on} onChange={(on) => onChange({ ...deadline, on })} variant="switch" />
      {deadline.on ? (
        <div class="polls-form-when">
          <DateField label={t('polls.form.closeDate')} value={deadline.date} onValue={(date) => onChange({ ...deadline, date })} size="sm" />
          <TimeField label={t('polls.form.closeTime')} value={deadline.time} onValue={(time) => onChange({ ...deadline, time })} size="sm" />
        </div>
      ) : null}
    </div>
  );
}

const KINDS: readonly PollKind[] = ['single', 'multi', 'ranked', 'time'];

interface PlannerFields {
  readonly kind: PollKind;
  readonly quorumOn: boolean;
  readonly quorum: string;
  readonly showVoters: boolean;
}

function plannerFieldsOf(poll: PollRecord | null): PlannerFields {
  return { kind: poll?.kind ?? 'single', quorumOn: poll?.quorum != null, quorum: String(poll?.quorum ?? 5), showVoters: poll?.showVoters ?? false };
}

/** The quorum to send (null: none), or why it isn't one. */
function quorumOf(fields: PlannerFields): { readonly quorum: number | null; readonly error: string | null } {
  if (!fields.quorumOn) return { quorum: null, error: null };
  const value = Number(fields.quorum.trim());
  return Number.isInteger(value) && value >= 1 && value <= QUORUM_MAX ? { quorum: value, error: null } : { quorum: null, error: t('polls.form.quorumBad', { max: QUORUM_MAX }) };
}

/** How many may be picked: with the Planner the kind says it (multi mirrors kind === 'multi'), else the switch. */
function kindPatch(planned: PlannerFields | null, multi: boolean, quorum: number | null): PollPatch {
  if (!planned) return { multi };
  return { multi: planned.kind === 'multi', kind: planned.kind, quorum, showVoters: planned.showVoters };
}

/** The kind, the quorum and "Show who voted"; fixed once someone has voted. */
function PlannerKindFields({ fields, voted, onChange }: Readonly<{ fields: PlannerFields; voted: boolean; onChange: (next: PlannerFields) => void }>) {
  return (
    <>
      <RadioGroup
        label={t('polls.form.kind')}
        value={fields.kind}
        onChange={(kind) => onChange({ ...fields, kind })}
        options={KINDS.map((kind) => ({
          value: kind,
          label: t(`polls.form.kind.${kind}`),
          description: t(`polls.form.kind.${kind}Hint`),
          // Single and multiple choice swap at any time (as before); the rest only until the first vote.
          disabled: voted && kind !== fields.kind && !(['single', 'multi'].includes(kind) && ['single', 'multi'].includes(fields.kind)),
        }))}
      />
      <div class="polls-form-deadline">
        <Check
          variant="switch"
          label={t('polls.form.quorum')}
          description={voted ? t('polls.form.fixedAfterVote') : t('polls.form.quorumHint')}
          checked={fields.quorumOn}
          disabled={voted}
          onChange={(quorumOn) => onChange({ ...fields, quorumOn })}
        />
        {fields.quorumOn ? (
          <div class="polls-form-when">
            <TextField label={t('polls.form.quorumCount')} type="number" inputMode="numeric" min={1} max={QUORUM_MAX} value={fields.quorum} onValue={(quorum) => onChange({ ...fields, quorum })} disabled={voted} size="sm" />
          </div>
        ) : null}
      </div>
      <Check
        variant="switch"
        label={t('polls.form.showVoters')}
        description={voted ? t('polls.form.fixedAfterVote') : t('polls.form.showVotersHint')}
        checked={fields.showVoters}
        disabled={voted}
        onChange={(showVoters) => onChange({ ...fields, showVoters })}
      />
    </>
  );
}

function Warnings({ poll, multi }: Readonly<{ poll: PollRecord | null; multi: boolean }>) {
  if (!poll) return null;
  const { voters } = tally(poll);
  if (!voters) return null;
  return (
    <div class="polls-form-warn" role="note">
      <p>{t('polls.form.votedWarning', { count: voters })}</p>
      {poll.multi && !multi ? <p>{t('polls.form.singleWarning')}</p> : null}
    </div>
  );
}

function PollForm({ poll, me, onClose }: Readonly<PollDialogProps>) {
  const planner = usePlanner();
  const [planned, setPlanned] = useState<PlannerFields>(() => plannerFieldsOf(poll));
  const [slots, setSlots] = useState<SlotInput[]>(() => slotsOf(poll));
  const voted = poll ? tally(poll).voters > 0 : false;
  const time = planner && planned.kind === 'time';
  // The Planner's kind, quorum and "Show who voted" (null with it off: the multi switch).
  const kindFields = planner ? planned : null;
  const [question, setQuestion] = useState(poll?.question ?? '');
  const [options, setOptions] = useState<PollOptionInput[]>(() =>
    // A time poll's slots stay with `slots`: switching it to another kind starts the options afresh.
    poll && !(planner && poll.kind === 'time') ? poll.options.map((option) => ({ id: option.id, label: option.label })) : [blank(), blank()],
  );
  const [multi, setMulti] = useState(poll?.multi ?? false);
  const [deadline, setDeadline] = useState<Deadline>(() => deadlineOf(poll));
  const [visibility, setVisibility] = useState<'public' | 'private'>(poll?.visibility ?? 'public');
  const [people, setPeople] = useState<PeopleValue>(() => peopleValue(poll ? soloPeople(poll) : [], poll?.groups ?? [], poll?.except ?? []));
  const [slug, setSlug] = useState(poll?.slug ?? '');
  const [error, setError] = useState<string | null>(null);
  const tags = useUserTags(poll?.tagIds ?? []);
  // References in the question: a pick asks "Give people here access?" for the people the poll goes to.
  const questionBox = useRef<HTMLTextAreaElement>(null);
  const place = useMemo<RefPlace>(
    () => ({
      kind: 'polls.poll',
      id: poll?.id ?? 'new',
      title: question.trim() || t('polls.untitled'),
      people: () => {
        if (visibility !== 'private') return [];
        const saved = poll ? pollPeople(poll) : [me];
        return [...saved, ...peopleParts(people).usernames];
      },
      canShare: () => true,
    }),
    [poll, question, visibility, people, me],
  );
  const refs = useRefInput(questionBox, { place });

  const fail = (message: string): never => {
    setError(message);
    throw new Error(message);
  };

  const save = async () => {
    const text = question.trim();
    if (!text) fail(t('polls.form.needQuestion'));
    const checked = time ? checkSlots(slots) : checkOptions(options);
    if (checked.error) fail(checked.error);
    const quorum = quorumOf(kindFields ?? plannerFieldsOf(null));
    if (quorum.error) fail(quorum.error);
    const closesAt = closesAtOf(deadline);
    const closingChanged = ms(closesAt) !== ms(poll?.closesAt ?? null);
    if (closesAt && closingChanged && Date.parse(closesAt) <= Date.now()) fail(t('polls.form.pastClose'));
    // A public poll: nobody one by one, no groups.
    const shared = visibility === 'private' ? people : peopleValue([]);
    const parts = peopleParts(shared);
    const groups = groupsPatch(shared, poll?.groups ?? [], poll?.except ?? []);
    const next = {
      question: text,
      options: checked.options,
      ...kindPatch(kindFields, multi, quorum.quorum),
      visibility,
      people: parts.usernames,
      ...groups,
      closesAt,
      ...(slug.trim() ? { slug: slug.trim() } : {}),
      ...(tags.send ? { tagIds: await tags.ids() } : {}),
    };
    try {
      if (poll === null) {
        const outcome = await createPoll(next).done;
        const id = outcome.created['poll'];
        onClose();
        if (id) navigate(`/polls?id=${encodeURIComponent(id)}`);
        return;
      }
      const patch = changes(poll, next);
      if (Object.keys(patch).length) await updatePoll(poll.id, patch).queued;
      onClose();
    } catch (failure) {
      setError(refusal(failure));
      throw failure;
    }
  };

  return (
    <form
      class="polls-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save().catch(() => undefined);
      }}
    >
      <TextArea ref={questionBox} label={t('polls.form.question')} hint={t('polls.form.questionHint')} value={question} onValue={setQuestion} rows={2} maxRows={5} maxLength={QUESTION_MAX} required autoFocus labelAction={<RefGuideButton onOpen={refs.openGuide} />} />
      {refs.ui}
      {planner ? <PlannerKindFields fields={planned} voted={voted} onChange={setPlanned} /> : null}
      {time ? <SlotsField slots={slots} onChange={setSlots} /> : <OptionsField options={options} onChange={setOptions} />}
      {planner ? null : <Check label={t('polls.form.multi')} description={t('polls.form.multiHint')} checked={multi} onChange={setMulti} variant="switch" />}
      <DeadlineField deadline={deadline} onChange={setDeadline} />
      <RadioGroup
        label={t('polls.form.who')}
        value={visibility}
        onChange={setVisibility}
        options={[
          { value: 'public', label: t('polls.form.public'), description: t('polls.form.publicHint') },
          { value: 'private', label: t('polls.form.private'), description: t('polls.form.privateHint') },
        ]}
      />
      {visibility === 'private' ? (
        <>
          <PeopleField
            label={poll?.chats.length ? t('polls.form.peopleOwn') : t('polls.form.people')}
            hint={t('polls.form.peopleHint')}
            placeholder={t('polls.people.placeholder')}
            me={me}
            value={people}
            onChange={setPeople}
          />
          {poll?.chats.length ? <p class="polls-form-hint">{t('polls.form.chats', { chats: chatNames(poll.chats) })}</p> : null}
        </>
      ) : null}
      <UserTagField tags={tags} hint={t('polls.form.tagsHint')} />
      <TextField label={t('polls.form.slug')} hint={t('polls.form.slugHint')} placeholder={slugFrom(question) || t('polls.form.slugPlaceholder')} value={slug} onValue={setSlug} maxLength={40} size="sm" />
      <Warnings poll={poll} multi={planner ? planned.kind === 'multi' : multi} />
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="polls-form-actions">
        <Button variant="ghost" onClick={onClose}>
          {t('polls.cancel')}
        </Button>
        <Button variant="primary" type="button" onClick={save}>
          {poll ? t('polls.save') : t('polls.new.create')}
        </Button>
      </div>
    </form>
  );
}
