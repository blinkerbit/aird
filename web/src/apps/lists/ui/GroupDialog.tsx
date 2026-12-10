// A group of lists: its name and the people it is shared with. Sharing a group
// lets its people open the lists filed in it.
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Picker } from '@kit/picker';
import { t } from '@shell';
import type { GroupRecord } from '../data/model';
import { accountsProvider, personHit } from '../data/people';
import { createGroup, refusal, updateGroup } from '../data/store';
import { Meetings } from './Meetings';

export function GroupDialog({ open, group, me, onClose }: Readonly<{ open: boolean; group: GroupRecord | null; me: string; onClose: () => void }>) {
  return (
    <Dialog open={open} onClose={onClose} title={group ? t('lists.group.settings') : t('lists.group.new')} size="md" variant="sheet" dismissable={false}>
      {open ? <GroupForm key={group?.id ?? 'new'} group={group} me={me} onClose={onClose} /> : null}
    </Dialog>
  );
}

function GroupForm({ group, me, onClose }: Readonly<{ group: GroupRecord | null; me: string; onClose: () => void }>) {
  const mine = group === null || group.mine;
  const [name, setName] = useState(group?.name ?? '');
  const [people, setPeople] = useState<readonly SearchHit[]>(() => (group?.participants ?? []).map((person) => personHit(person)));
  const [error, setError] = useState<string | null>(null);
  // One array for as long as the people stay the same: a new one restarts the Picker's search.
  const providers = useMemo(() => [accountsProvider(() => [me, ...people.map((hit) => hit.ref.id)])], [me, people]);

  const save = async () => {
    if (!name.trim()) {
      setError(t('lists.group.needName'));
      throw new Error('name');
    }
    const participants = people.map((hit) => hit.ref.id);
    try {
      if (group === null) await createGroup({ name: name.trim(), participants }).queued;
      else await updateGroup(group.id, { name: name.trim(), participants }).queued;
      onClose();
    } catch (failure) {
      setError(refusal(failure));
      throw failure;
    }
  };

  return (
    <div class="lists-form">
      {mine ? (
        <>
          <TextField label={t('lists.group.name')} value={name} onValue={setName} required maxLength={80} autoFocus />
          <Picker label={t('lists.group.people')} hint={t('lists.group.peopleHint')} placeholder={t('lists.people.placeholder')} providers={providers} multiple minChars={2} value={people} onChange={setPeople} />
        </>
      ) : (
        <p class="text-sm text-fg-muted">{t('lists.group.shared', { owner: group?.owner ?? '' })}</p>
      )}
      {group ? <Meetings scope={{ kind: 'group', id: group.id }} canSchedule title={group.name} /> : null}
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="lists-form-actions">
        <Button variant="ghost" onClick={onClose}>
          {mine ? t('lists.cancel') : t('lists.done')}
        </Button>
        {mine ? (
          <Button variant="primary" onClick={save}>
            {group ? t('lists.save') : t('lists.group.create')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
