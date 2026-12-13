// Start a group: an optional name (up to 80 characters) and people I already
// chat with, as removable chips. A group holds at most 32 people, so up to 31
// besides me. Everyone added gets a chat request; I can post at once.
import type { JSX } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Picker } from '@kit/picker';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import type { DialogBaseProps } from './base';
import { contactsProvider, errorText, PersonHitView, rememberConversation, whoAmI } from './shared';

/** The server's limit is 32 people, me included. */
export const MAX_OTHERS = 31;
export const MAX_TITLE = 80;

export default function NewGroupDialog({ open, onDone, onClosed }: Readonly<DialogBaseProps<string | null>>): JSX.Element {
  const [title, setTitle] = useState('');
  const [people, setPeople] = useState<readonly SearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const picked = useRef(people);
  picked.current = people;
  const providers = useMemo(
    () => [contactsProvider(() => new Set([whoAmI(), ...picked.current.map((hit) => hit.ref.id)]))],
    [],
  );

  const choose = (next: readonly SearchHit[]): void => {
    if (next.length > MAX_OTHERS) {
      setError(t('chat.dialog.groupFull', { max: MAX_OTHERS }));
      return;
    }
    setPeople(next);
    setError(null);
  };

  const create = async (): Promise<void> => {
    try {
      const { conversation } = await chatApi.startGroup(
        title.trim(),
        people.map((hit) => hit.ref.id),
      );
      rememberConversation(conversation);
      onDone(conversation.id);
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  };

  const onCreate = (): Promise<void> => {
    if (!people.length) {
      setError(t('chat.dialog.groupNeedsPeople'));
      return Promise.reject(new Error(t('chat.dialog.groupNeedsPeople')));
    }
    return create();
  };

  return (
    <Dialog
      open={open}
      onClose={() => onDone(null)}
      onClosed={onClosed}
      title={t('chat.dialog.newGroup')}
      variant="sheet"
      dismissable={!title && !people.length}
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="users" onClick={onCreate}>
            {t('chat.dialog.createGroup')}
          </Button>
        </>
      }
    >
      <div class="chat-form">
        <TextField
          label={t('chat.dialog.groupName')}
          hint={t('chat.dialog.groupNameHint', { max: MAX_TITLE })}
          placeholder={t('chat.dialog.groupNamePlaceholder')}
          value={title}
          onValue={setTitle}
          maxLength={MAX_TITLE}
        />
        <Picker
          label={t('chat.dialog.people')}
          placeholder={t('chat.dialog.groupPeoplePlaceholder')}
          hint={t('chat.dialog.groupCount', { count: people.length, max: MAX_OTHERS })}
          providers={providers}
          value={people}
          onChange={choose}
          multiple
          minChars={0}
          limit={12}
          error={error}
          renderHit={(hit) => <PersonHitView hit={hit} />}
        />
      </div>
    </Dialog>
  );
}
