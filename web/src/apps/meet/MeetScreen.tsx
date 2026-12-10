// Meet (/meet): your meetings on one side, the open one (/meet?id=…) on the
// other. On phones the open meeting takes the screen; Back returns to the list.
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
import { MeetList } from './ui/MeetList';

export default function MeetScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  const selected = query['id'] || null;
  const me = useMeName();
  const now = useNow();
  const meetings = useMeetings();
  const creator = useDialog<null>();
  const fallback = meetings.items.find((meeting) => meeting.id === selected) ?? null;
  const create = () => creator.show(null);

  const created = (meeting: Meeting) => {
    creator.hide();
    toast({ message: t('meet.createdToast', { title: meeting.title || t('meet.untitled') }), tone: 'success' });
    void meetings.reload();
    if (meeting.id) navigate(meetingHref(meeting.id));
  };
  const deleted = () => {
    void meetings.reload();
    navigate('/meet', { replace: true });
  };

  return (
    <section class="meet-screen" aria-labelledby={headingId}>
      <header class="meet-header">
        <h1 id={headingId} class="meet-title">
          {t('meet.title')}
        </h1>
        <Button variant="primary" icon="plus" onClick={create}>
          {t('meet.new')}
        </Button>
      </header>
      <Panes
        class="meet-panes"
        list={<MeetList state={meetings} selected={selected} me={me} now={now} onCreate={create} />}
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
        <MeetDialog key={creator.key} open={creator.open} existing={null} me={me} onClose={creator.hide} onSaved={created} />
      ) : null}
    </section>
  );
}
