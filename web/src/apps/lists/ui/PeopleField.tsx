// A people field that takes groups too: Aird accounts one by one, and groups
// you're in (a group chat, an access tag, an organization group). A group just
// picked asks how to add it: "Everyone in Family, now and later" keeps the
// group (people who join later get access, people who leave lose it), "Just
// the 4 people now" puts its people in one by one instead. With a group on
// the field, Except names people who never get access through it.
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Button } from '@kit/button';
import { Picker } from '@kit/picker';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { PeopleGroup } from '../data/model';
import { accountsProvider, groupHit, groupPeople, groupSize, groupsProvider, isGroupHit, personHit } from '../data/people';

export interface PeopleValue {
  /** People and groups, in the order picked. */
  readonly people: readonly SearchHit[];
  readonly except: readonly SearchHit[];
}

export function peopleValue(names: readonly string[], groups: readonly PeopleGroup[] = [], except: readonly string[] = []): PeopleValue {
  return { people: [...names.map((name) => personHit(name)), ...groups.map((group) => groupHit(group))], except: except.map((name) => personHit(name)) };
}

/** What a people field holds, as the server takes it. */
export function peopleParts(value: PeopleValue): { readonly usernames: string[]; readonly groups: string[]; readonly except: string[] } {
  return {
    usernames: value.people.filter((hit) => !isGroupHit(hit)).map((hit) => hit.ref.id),
    groups: value.people.filter(isGroupHit).map((hit) => hit.ref.id),
    except: value.people.some(isGroupHit) ? value.except.map((hit) => hit.ref.id) : [],
  };
}

/** The same entries, in any order. */
export function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((entry) => right.has(entry));
}

/** Whether the groups or exceptions differ from what was saved (only then are they sent). */
export function groupsChanged(value: PeopleValue, groups: readonly PeopleGroup[] = [], except: readonly string[] = []): boolean {
  const parts = peopleParts(value);
  return !sameSet(parts.groups, groups.map((group) => group.id)) || !sameSet(parts.except, except);
}

/** The groups and exceptions to send, when they changed from what was saved; otherwise nothing. */
export function groupsPatch(value: PeopleValue, groups: readonly PeopleGroup[] = [], except: readonly string[] = []): { groups?: string[]; except?: string[] } {
  if (!groupsChanged(value, groups, except)) return {};
  const parts = peopleParts(value);
  return { groups: parts.groups, except: parts.except };
}

/** A group just picked: everyone in it now and later, or the people in it now. */
function GroupChoice({ hit, busy, onGroup, onPeople }: Readonly<{ hit: SearchHit; busy: boolean; onGroup: () => void; onPeople: () => void }>) {
  const name = hit.ref.title ?? hit.title;
  return (
    <div class="lists-group-choice" role="group" aria-label={t('lists.groups.choose', { name })}>
      <p class="lists-group-choice-text">{t('lists.groups.choose', { name })}</p>
      <div class="lists-group-choice-actions">
        <Button size="sm" variant="secondary" icon="users" onClick={onGroup}>
          {t('lists.groups.everyone', { name })}
        </Button>
        <Button size="sm" variant="ghost" icon="user" busy={busy} onClick={onPeople}>
          {t('lists.groups.justNow', { count: Math.max(0, groupSize(hit) - 1) })}
        </Button>
      </div>
    </div>
  );
}

export interface PeopleFieldProps {
  readonly label: string;
  readonly hint?: string;
  readonly placeholder: string;
  readonly me: string;
  readonly value: PeopleValue;
  readonly onChange: (value: PeopleValue) => void;
  /** Names that can't be picked (the owner). */
  readonly skip?: readonly string[];
}

export function PeopleField({ label, hint, placeholder, me, value, onChange, skip = [] }: Readonly<PeopleFieldProps>) {
  // Groups picked here that still wait for "everyone" or "just these people".
  const [asking, setAsking] = useState<readonly string[]>([]);
  const [expanding, setExpanding] = useState(false);
  const { people, except } = value;
  // One array for as long as the people stay the same: a new one restarts the Picker's search.
  const providers = useMemo(() => {
    const taken = () => [me, ...skip, ...people.map((hit) => hit.ref.id)];
    return [accountsProvider(taken), groupsProvider(taken)];
  }, [me, people, skip.join('\n')]);
  const exceptProviders = useMemo(() => [accountsProvider(() => [me, ...except.map((hit) => hit.ref.id)])], [me, except]);
  const pending = people.find((hit) => asking.includes(hit.ref.id));
  const hasGroups = people.some(isGroupHit);

  const pick = (next: readonly SearchHit[]) => {
    const before = new Set(people.map((hit) => hit.ref.id));
    const added = next.filter((hit) => isGroupHit(hit) && !before.has(hit.ref.id)).map((hit) => hit.ref.id);
    setAsking((list) => [...list.filter((id) => next.some((hit) => hit.ref.id === id)), ...added]);
    onChange({ people: next, except });
  };
  const keepGroup = (id: string) => setAsking((list) => list.filter((entry) => entry !== id));
  const justThesePeople = async (hit: SearchHit) => {
    setExpanding(true);
    try {
      const names = (await groupPeople(hit.ref.id)).filter((name) => name.toLowerCase() !== me.toLowerCase());
      const have = new Set(people.map((entry) => entry.ref.id.toLowerCase()));
      const kept = people.filter((entry) => entry.ref.id !== hit.ref.id);
      onChange({ people: [...kept, ...names.filter((name) => !have.has(name.toLowerCase())).map((name) => personHit(name))], except });
      keepGroup(hit.ref.id);
    } catch {
      toast({ message: t('lists.groups.expandFailed'), tone: 'error' });
    } finally {
      setExpanding(false);
    }
  };

  return (
    <>
      <Picker label={label} {...(hint ? { hint } : {})} placeholder={placeholder} providers={providers} multiple minChars={2} value={people} onChange={pick} />
      {pending ? <GroupChoice hit={pending} busy={expanding} onGroup={() => keepGroup(pending.ref.id)} onPeople={() => void justThesePeople(pending)} /> : null}
      {hasGroups ? (
        <Picker
          label={t('lists.groups.except')}
          hint={t('lists.groups.exceptHint')}
          placeholder={placeholder}
          providers={exceptProviders}
          multiple
          minChars={2}
          value={except}
          onChange={(next) => onChange({ people, except: next })}
        />
      ) : null}
    </>
  );
}
