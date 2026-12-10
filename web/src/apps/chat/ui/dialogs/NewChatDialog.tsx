// Start a direct chat: find someone (at least 2 characters), and picking them
// opens the chat. An existing chat with them comes back as it is; a new one is
// a chat request they accept. The server's refusals show under the field.
import type { JSX } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Picker } from '@kit/picker';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import type { DialogBaseProps } from './base';
import { errorText, peopleProvider, PersonHitView, rememberConversation, whoAmI } from './shared';

export default function NewChatDialog({ open, onDone, onClosed }: Readonly<DialogBaseProps<string | null>>): JSX.Element {
  const [picked, setPicked] = useState<readonly SearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const providers = useMemo(() => [peopleProvider(() => new Set([whoAmI()]))], []);

  const start = async (username: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const { conversation } = await chatApi.startDirect(username);
      rememberConversation(conversation);
      onDone(conversation.id);
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    } finally {
      setBusy(false);
    }
  };

  const startPicked = (): Promise<void> => {
    const hit = picked[0];
    return hit ? start(hit.ref.id) : Promise.resolve();
  };

  const choose = (value: readonly SearchHit[]): void => {
    setPicked(value);
    setError(null);
    const hit = value[0];
    // Picking someone is the decision: open the chat at once.
    if (hit) start(hit.ref.id).catch(() => undefined);
  };

  return (
    <Dialog
      open={open}
      onClose={() => onDone(null)}
      onClosed={onClosed}
      title={t('chat.dialog.newChat')}
      description={t('chat.dialog.newChatHint')}
      variant="sheet"
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="message" busy={busy} disabled={!picked.length} onClick={startPicked}>
            {t('chat.dialog.startChat')}
          </Button>
        </>
      }
    >
      <Picker
        label={t('chat.dialog.findPeople')}
        placeholder={t('chat.dialog.findPeoplePlaceholder')}
        hint={t('chat.dialog.findPeopleHint')}
        providers={providers}
        value={picked}
        onChange={choose}
        minChars={2}
        limit={12}
        error={error}
        renderHit={(hit) => <PersonHitView hit={hit} />}
      />
    </Dialog>
  );
}
