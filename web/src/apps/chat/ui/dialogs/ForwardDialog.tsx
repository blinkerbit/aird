// Forward one or more messages to up to 20 other chats. When some chats
// failed, the dialog stays open with each chat's result and only the failed
// ones still ticked, ready to try again.
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { reloadListSoon } from '../../data/store';
import type { DialogBaseProps, Outcome } from './base';
import { ConversationPicker } from './ConversationPicker';
import { forwardMessages, MAX_TARGETS } from './forward';

type ForwardProps = DialogBaseProps<undefined> & {
  readonly convId: string;
  readonly messageIds: readonly string[];
};

export default function ForwardDialog({ convId, messageIds, open, onDone, onClosed }: Readonly<ForwardProps>): JSX.Element {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome> | null>(null);
  const [busy, setBusy] = useState(false);
  const count = messageIds.length;
  const close = (): void => onDone(undefined);

  const send = async (): Promise<void> => {
    setBusy(true);
    const result = await forwardMessages(convId, messageIds, [...chosen]).finally(() => setBusy(false));
    reloadListSoon();
    // Earlier tries' results stay on their rows.
    const merged = new Map([...(outcomes ?? []), ...result]);
    const failed = [...result].filter(([, outcome]) => !outcome.ok).map(([id]) => id);
    if (!failed.length) {
      const sent = [...merged.values()].filter((outcome) => outcome.ok).length;
      toast({ message: t('chat.dialog.forwardDone', { count: sent }), tone: 'success' });
      close();
      return;
    }
    setOutcomes(merged);
    setChosen(new Set(failed));
    throw new Error(t('chat.dialog.forwardSome', { count: failed.length }));
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={count > 1 ? t('chat.dialog.forwardMany', { count }) : t('chat.dialog.forwardOne')}
      description={t('chat.dialog.forwardHint', { max: MAX_TARGETS })}
      variant="sheet"
      dismissable={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {outcomes ? t('chat.dialog.done') : t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="forward" busy={busy} disabled={!chosen.size} onClick={send}>
            {outcomes ? t('core.action.retry') : t('chat.dialog.forward')}
          </Button>
        </>
      }
    >
      <ConversationPicker exclude={convId} chosen={chosen} onChosen={setChosen} max={MAX_TARGETS} outcomes={outcomes} busy={busy} />
    </Dialog>
  );
}
