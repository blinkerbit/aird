// What can be done to a meeting from its page: end the call for everyone and
// delete it (the organiser), or remove it from your own list (everyone else).
// Deleting a meeting a calendar event holds asks first whether to tell the
// guests, as Calendar does.
import { useState } from 'preact/hooks';
import type { IconName, MessageKey } from '@contracts/ui';
import { Button } from '@kit/button';
import { confirmDialog, Dialog, openDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { CalendarOutcome, Meeting } from '../data/api';
import { deleteMeeting, endCall, hideMeeting } from '../data/api';
import { errorReason } from './errors';

type Tell = 'tell' | 'quiet';

interface ChoiceProps {
  readonly icon: IconName;
  readonly label: string;
  readonly hint: string;
  readonly danger?: boolean;
  readonly onClick: () => void;
}

function Choice({ icon, label, hint, danger, onClick }: Readonly<ChoiceProps>) {
  return (
    <button type="button" class="meet-choice" data-tone={danger ? 'danger' : undefined} onClick={onClick}>
      <Icon name={icon} size={18} class="meet-choice-icon" />
      <span class="meet-choice-text">
        <span class="font-medium">{label}</span>
        <span class="text-sm text-fg-muted">{hint}</span>
      </span>
    </button>
  );
}

/** Delete a meeting a calendar event holds: tell the guests, don't, or cancel (null). */
export function askTellGuests(title: string): Promise<Tell | null> {
  const question = t('meet.deleteConfirm', { title });
  return openDialog<Tell>((slot) => (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={question}
      description={t('meet.deleteEventBody')}
      size="sm"
      footer={
        <Button variant="ghost" onClick={() => slot.done(null)}>
          {t('core.action.cancel')}
        </Button>
      }
    >
      <div class="meet-choices" role="group" aria-label={question}>
        <Choice icon="mail" label={t('meet.deleteTell')} hint={t('meet.deleteTellHint')} danger onClick={() => slot.done('tell')} />
        <Choice icon="trash" label={t('meet.deleteQuiet')} hint={t('meet.deleteQuietHint')} onClick={() => slot.done('quiet')} />
      </div>
    </Dialog>
  ));
}

/** Whether to delete, and whether to tell the guests (null: cancelled). */
export async function askDelete(meeting: Meeting, title: string): Promise<{ notify: boolean } | null> {
  if (meeting.calendarEvent) {
    const answer = await askTellGuests(title);
    return answer === null ? null : { notify: answer === 'tell' };
  }
  const ok = await confirmDialog({ title: t('meet.deleteConfirm', { title }), body: t('meet.deleteConfirmBody'), confirmLabel: t('meet.delete'), danger: true });
  return ok ? { notify: false } : null;
}

const DELETED: Readonly<Record<'tell' | 'quiet' | 'plain', MessageKey>> = {
  tell: 'meet.deletedToldToast',
  quiet: 'meet.deletedEventToast',
  plain: 'meet.deletedToast',
};

/** Says what deleting did, and when the calendar step failed. */
export function reportDeleted(title: string, outcome: CalendarOutcome, notify: boolean): void {
  if (outcome === 'failed') {
    toast({
      message: t('meet.deletedCalendarFailed', { title }),
      tone: 'warning',
      timeoutMs: 10_000,
      action: { label: t('meet.openCalendar'), run: () => navigate('/calendar') },
    });
    return;
  }
  let key = DELETED.plain;
  if (outcome === 'deleted') key = notify ? DELETED.tell : DELETED.quiet;
  toast({ message: t(key, { title }), tone: 'success' });
}

export type MeetingBusy = 'end' | 'delete' | 'hide' | null;

export interface MeetingActionsInput {
  readonly meeting: Meeting;
  readonly reload: () => Promise<void>;
  readonly onListChanged: () => void;
  /** It left this person's list. */
  readonly onDeleted: () => void;
}

export function useMeetingActions({ meeting, reload, onListChanged, onDeleted }: MeetingActionsInput) {
  const [busy, setBusy] = useState<MeetingBusy>(null);
  const title = meeting.title || t('meet.untitled');
  const failed = (key: MessageKey, error: unknown) => toast({ message: t(key, { reason: errorReason(error) }), tone: 'error' });

  const end = async () => {
    const ok = await confirmDialog({ title: t('meet.endCallConfirm'), body: t('meet.endCallConfirmBody', { title }), confirmLabel: t('meet.endCallShort'), danger: true });
    if (!ok) return;
    setBusy('end');
    try {
      await endCall(meeting.id);
      toast({ message: t('meet.callEndedToast'), tone: 'success' });
      onListChanged();
      await reload();
    } catch (error) {
      failed('meet.endCallFailed', error);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const asked = await askDelete(meeting, title);
    if (!asked) return;
    setBusy('delete');
    try {
      reportDeleted(title, await deleteMeeting(meeting.id, asked.notify), asked.notify);
      onDeleted();
    } catch (error) {
      failed('meet.deleteFailed', error);
      setBusy(null);
    }
  };

  const hide = async () => {
    setBusy('hide');
    try {
      await hideMeeting(meeting.id);
      toast({ message: t('meet.hiddenToast', { title }), tone: 'success' });
      onDeleted();
    } catch (error) {
      failed('meet.hideFailed', error);
      setBusy(null);
    }
  };

  return { busy, end, remove, hide };
}
