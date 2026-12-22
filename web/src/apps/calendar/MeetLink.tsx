// The editor's meeting link, with "Add Aird Meet": a meeting room for this
// event, its join link put in the field. Not offered when the link already is
// one, or when Meet isn't there for this person.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { TextField } from '@kit/field';
import { toast } from '@kit/toast';
import { t, useMe } from '@shell';
import { useCal } from './context';
import { failureText } from './data';
import { draftSpan } from './draft';
import type { Draft } from './draft';
import { addMeet, airdMeetSlug, meetMissing } from './meet';

export interface MeetLinkFieldProps {
  readonly draft: Draft;
  readonly set: (patch: Partial<Draft>) => void;
}

export function MeetLinkField({ draft, set }: Readonly<MeetLinkFieldProps>) {
  const cal = useCal();
  const me = useMe();
  const [added, setAdded] = useState(false);
  const isMeet = airdMeetSlug(draft.link) !== null;
  const offer = !isMeet && !meetMissing.value && me?.plugins['meet'] !== false;

  const add = async () => {
    const span = draftSpan(draft, cal.zone);
    try {
      const link = await addMeet(draft.title.trim() || t('calendar.meet.defaultTitle'), span.start, span.end);
      set({ link });
      setAdded(true);
    } catch (error) {
      toast({ message: meetMissing.peek() ? t('calendar.meet.unavailable') : t('calendar.meet.failed', { reason: failureText(error) }), tone: 'error' });
      throw error;
    }
  };

  return (
    <div class="cal-meet-link">
      <div class="cal-meet-link-row">
        <TextField
          class="min-w-0 flex-1"
          label={t('calendar.editor.link')}
          icon="video"
          type="url"
          value={draft.link}
          onValue={(link) => set({ link })}
          placeholder="https://"
        />
        {offer ? (
          <Button icon="video" onClick={add} onError={() => undefined}>
            {t('calendar.meet.add')}
          </Button>
        ) : null}
      </div>
      {added && isMeet ? (
        <p class="text-fg-muted text-sm" role="status">
          {t('calendar.meet.added')}
        </p>
      ) : null}
    </div>
  );
}
