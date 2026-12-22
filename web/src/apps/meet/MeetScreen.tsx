// Meet (/meet): your meetings on one side, the open one (/meet?id=…) on the
// other. On phones the open meeting takes the screen; Back returns to the list.
// New meeting starts one for now; Schedule puts one in your calendar.
import { useId } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { Panes } from '@kit/layout';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { Meeting } from './data/api';
import { meetingHref } from './data/format';
import { useDialog, useMeName, useMeetings, useNow } from './ui/hooks';
import { MeetDetail } from './ui/MeetDetail';
import { MeetDialog } from './ui/MeetDialog';
import type { When } from './ui/MeetDialog';
import { MeetList } from './ui/MeetList';

export default function MeetScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  const selected = query['id'] || null;
  const me = useMeName();
  const now = useNow();
  const meetings = useMeetings();
  const creator = useDialog<When>();
  const fallback = meetings.items.find((meeting) => meeting.id === selected) ?? null;
  const create = () => creator.show('now');
  const schedule = () => creator.show('schedule');

  const created = (meeting: Meeting, message: string) => {
    creator.hide();
    toast({ message, tone: 'success' });
    void meetings.reload();
    if (meeting.id) navigate(meetingHref(meeting.id));
  };
  const deleted = () => {
    void meetings.reload();
    navigate('/meet', { replace: true });
  };
  // Clear past meetings took the open one off the list.
  const cleared = (ids: readonly string[]) => {
    if (selected && ids.includes(selected)) navigate('/meet', { replace: true });
  };

  return (
    <section class="meet-screen" aria-labelledby={headingId}>
      <header class="meet-header">
        <h1 id={headingId} class="meet-title">
          {t('meet.title')}
        </h1>
        <div class="meet-header-actions">
          <Button icon="calendar-clock" onClick={schedule}>
            {t('meet.schedule')}
          </Button>
          <Button variant="primary" icon="plus" onClick={create}>
            {t('meet.new')}
          </Button>
        </div>
      </header>
      <Panes
        class="meet-panes"
        list={<MeetList state={meetings} selected={selected} me={me} now={now} onCreate={create} onCleared={cleared} />}
        detail={
          selected ? (
            <MeetDetail
              key={selected}
              id={selected}
              fallback={fallback}
              me={me}
              now={now}
              onListChanged={() => void meetings.reload()}
              onDeleted={deleted}
            />
          ) : null
        }
        empty={<EmptyState icon="video" title={t('meet.pick')} body={t('meet.pickBody')} />}
      />
      {creator.key ? (
        <MeetDialog key={creator.key} open={creator.open} existing={null} when={creator.value ?? 'now'} me={me} onClose={creator.hide} onSaved={created} />
      ) : null}
    </section>
  );
}
