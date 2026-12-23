// The Planner's rail: My tasks and Decisions at the top, then Lists or Polls
// (Lists' and Polls' own rails, with their groups, pins and filters) and the
// buttons to make one.
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { panelId, tabId, Tabs } from '@kit/tabs';
import { t } from '@shell';
import type { GroupRecord } from '../lists-bridge';
import { ListsRail, useIndex } from '../lists-bridge';
import { PollsRail, usePolls } from '../polls-bridge';
import { newFromTemplate } from './NewFromTemplate';

export type RailTab = 'lists' | 'polls';
export type Here = 'tasks' | 'decisions' | 'list' | 'poll' | null;

export interface PlannerRailProps {
  /** The rail's element id (a narrow Planner's rail button controls it). */
  readonly id?: string;
  readonly tab: RailTab;
  readonly onTab: (tab: RailTab) => void;
  readonly here: Here;
  readonly list: string | null;
  readonly poll: string | null;
  readonly onNewList: (groupId: string | null) => void;
  readonly onEditGroup: (group: GroupRecord | null) => void;
  readonly onNewPoll: () => void;
}

function Top({ here }: Readonly<{ here: Here }>) {
  return (
    <ul class="planner-rail-top">
      <li>
        <a class="planner-rail-link" href="/planner?view=tasks" aria-current={here === 'tasks' ? 'page' : undefined}>
          <Icon name="list-checks" size={16} />
          <span>{t('planner.rail.myTasks')}</span>
        </a>
      </li>
      <li>
        <a class="planner-rail-link" href="/planner?view=decisions" aria-current={here === 'decisions' ? 'page' : undefined}>
          <Icon name="vote" size={16} />
          <span>{t('planner.rail.decisions')}</span>
        </a>
      </li>
    </ul>
  );
}

function ListsPart({ list, onNewList, onEditGroup }: Readonly<Pick<PlannerRailProps, 'list' | 'onNewList' | 'onEditGroup'>>) {
  const index = useIndex();
  return (
    <>
      <div class="planner-rail-make">
        <Button size="sm" variant="secondary" icon="plus" onClick={() => onNewList(null)}>
          {t('planner.rail.newList')}
        </Button>
        <Button size="sm" variant="ghost" icon="layout-template" onClick={() => newFromTemplate()}>
          {t('planner.rail.fromTemplate')}
        </Button>
      </div>
      <ListsRail index={index} selected={list} onNewList={onNewList} onEditGroup={onEditGroup} />
    </>
  );
}

function PollsPart({ poll, onNewPoll }: Readonly<Pick<PlannerRailProps, 'poll' | 'onNewPoll'>>) {
  const polls = usePolls();
  return (
    <>
      <div class="planner-rail-make">
        <Button size="sm" variant="secondary" icon="plus" onClick={onNewPoll}>
          {t('planner.rail.newPoll')}
        </Button>
      </div>
      <PollsRail polls={polls} selected={poll} onNew={onNewPoll} />
    </>
  );
}

export function PlannerRail(props: Readonly<PlannerRailProps>) {
  const { id, tab, onTab, here } = props;
  return (
    <div class="planner-rail" id={id}>
      <Top here={here} />
      <Tabs
        idBase="planner-rail"
        items={[
          { id: 'lists', label: t('planner.rail.lists'), icon: 'list-checks' },
          { id: 'polls', label: t('planner.rail.polls'), icon: 'vote' },
        ]}
        value={tab}
        onChange={(id) => onTab(id === 'polls' ? 'polls' : 'lists')}
        label={t('planner.rail.switch')}
        variant="pill"
        size="sm"
        class="planner-rail-tabs"
      />
      <div class="planner-rail-body" role="tabpanel" id={panelId('planner-rail', tab)} aria-labelledby={tabId('planner-rail', tab)}>
        {tab === 'lists' ? <ListsPart {...props} /> : <PollsPart {...props} />}
      </div>
    </div>
  );
}
