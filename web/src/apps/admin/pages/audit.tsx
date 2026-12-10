// The audit log a page at a time, filtered by person and action, and the
// access-policy decisions, with new ones added as they happen over the old
// page's socket. The CSV export is the old address, opened as a download.
import { useEffect, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import type { TagColor } from '@contracts/wire.generated';
import { openSocket } from '@engine';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { t } from '@shell';
import { SettingsGroup } from '@shell/parts/settings';
import { loadAudit, loadDecisions, type AuditPage as AuditData, type Decision, type DecisionFrame, type Decisions } from '../api';
import { EngineNote, whenText } from '../common';

const PAGE = 100;

export function AuditPage() {
  const [tab, setTab] = useState('actions');
  return (
    <>
      <Tabs
        idBase="admin-audit"
        label={t('admin.audit.tabs')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'actions', label: t('admin.audit.actions'), icon: 'scroll-text' },
          { id: 'decisions', label: t('admin.audit.decisions'), icon: 'scale' },
        ]}
      />
      <TabPanel idBase="admin-audit" id="actions" active={tab === 'actions'}>
        {tab === 'actions' ? <ActionLog /> : null}
      </TabPanel>
      <TabPanel idBase="admin-audit" id="decisions" active={tab === 'decisions'}>
        {tab === 'decisions' ? <DecisionLog /> : null}
      </TabPanel>
    </>
  );
}

function ActionLog() {
  const [data, setData] = useState<AuditData | null>(null);
  const [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const [user, setUser] = useState('');
  const [action, setAction] = useState('');
  const load = () => {
    setFailed(false);
    loadAudit({ limit: PAGE, offset, ...(user.trim() ? { user: user.trim() } : {}), ...(action ? { action } : {}) }).then(setData, () => setFailed(true));
  };
  useEffect(load, [offset, action]);

  return (
    <SettingsGroup
      title={t('admin.audit.title')}
      hint={t('admin.audit.hint')}
      actions={
        <a class="btn btn-ghost btn-sm kit-btn" href="/admin/audit?format=csv" download>
          <Icon name="download" size={16} />
          {t('admin.audit.csv')}
        </a>
      }
    >
      <form
        class="settings-row admin-inline-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (offset) setOffset(0);
          else load();
        }}
      >
        <TextField label={t('admin.audit.person')} value={user} onValue={setUser} size="sm" maxLength={200} />
        <Select
          label={t('admin.audit.action')}
          size="sm"
          value={action}
          onChange={(next) => {
            setAction(next);
            setOffset(0);
          }}
          options={[{ value: '', label: t('admin.audit.anyAction') }, ...(data?.actions ?? []).map((name) => ({ value: name, label: name }))]}
        />
        <Button type="submit" size="sm" variant="secondary" icon="search">
          {t('admin.audit.filter')}
        </Button>
      </form>
      {failed ? <ErrorState title={t('admin.audit.loadFailed')} onRetry={load} /> : null}
      {!data && !failed ? <Skeleton lines={8} /> : null}
      {data ? (
        <>
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>{t('admin.audit.when')}</th>
                  <th>{t('admin.audit.person')}</th>
                  <th>{t('admin.audit.action')}</th>
                  <th>{t('admin.audit.details')}</th>
                  <th>{t('admin.audit.ip')}</th>
                </tr>
              </thead>
              <tbody>
                {data.entries.map((entry) => (
                  <tr key={entry.id}>
                    <td class="admin-nowrap">{whenText(entry.at)}</td>
                    <td>{entry.username}</td>
                    <td>
                      <code>{entry.action}</code>
                    </td>
                    <td class="admin-details">{entry.details}</td>
                    <td class="admin-nowrap">{entry.ip}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.entries.length ? null : <p class="settings-row settings-hint">{t('admin.audit.none')}</p>}
          <Pager offset={data.offset} limit={data.limit} total={data.total} onOffset={setOffset} />
        </>
      ) : null}
    </SettingsGroup>
  );
}

function Pager({ offset, limit, total, onOffset }: Readonly<{ offset: number; limit: number; total: number | null; onOffset: (offset: number) => void }>) {
  const last = total === null ? offset + limit : Math.min(total, offset + limit);
  return (
    <div class="settings-row admin-pager">
      <span class="settings-hint">{total === null ? t('admin.audit.rangeOpen', { from: offset + 1, to: last }) : t('admin.audit.range', { from: total ? offset + 1 : 0, to: last, total })}</span>
      <Button size="sm" variant="ghost" icon="chevron-left" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))}>
        {t('admin.audit.newer')}
      </Button>
      <Button size="sm" variant="ghost" iconRight="chevron-right" disabled={total === null ? false : offset + limit >= total} onClick={() => onOffset(offset + limit)}>
        {t('admin.audit.older')}
      </Button>
    </div>
  );
}

/** The old page kept the newest 200 decisions that came in live; so does this. */
const LIVE_MAX = 200;

type Feed = 'connecting' | 'live' | 'retrying' | 'off';

interface LiveRow {
  readonly key: string;
  readonly row: Decision;
}

function fromFrame(frame: DecisionFrame): Decision {
  return {
    id: 0,
    at: Number.isFinite(frame.decided_at) ? new Date(frame.decided_at * 1000).toISOString() : null,
    username: frame.username,
    action: frame.action,
    resource: frame.resource ?? '',
    decision: frame.decision === 'permit' ? 'permit' : 'deny',
    reason: frame.reason ?? '',
    policyId: frame.policy_id,
    policyName: frame.policy_name,
    ip: frame.ip ?? '',
  };
}

/** Decisions as they happen, while `on` (the policy engine is on and this tab is open). */
function useLiveDecisions(on: boolean) {
  const [rows, setRows] = useState<readonly LiveRow[]>([]);
  const [feed, setFeed] = useState<Feed>('connecting');
  useEffect(() => {
    if (!on) return undefined;
    let count = 0;
    setFeed('connecting');
    const socket = openSocket<DecisionFrame | null, never>('/ws/policy-decisions', {
      onOpen: () => setFeed('live'),
      // 1008: the server refused who we are; the socket stops for good.
      onClose: ({ retrying }) => setFeed(retrying ? 'retrying' : 'off'),
      onMessage: (frame) => {
        if (frame?.type !== 'policy_decision') return;
        count += 1;
        const item = { key: `live-${count}`, row: fromFrame(frame) };
        setRows((list) => [item, ...list].slice(0, LIVE_MAX));
      },
    });
    return () => socket.close();
  }, [on]);
  return { rows, feed, clear: () => setRows([]) };
}

const FEED: Record<Feed, { readonly label: MessageKey; readonly color: TagColor }> = {
  connecting: { label: 'admin.audit.feedConnecting', color: 'neutral' },
  live: { label: 'admin.audit.feedLive', color: 'green' },
  retrying: { label: 'admin.audit.feedRetrying', color: 'amber' },
  off: { label: 'admin.audit.feedOff', color: 'red' },
};

function DecisionLog() {
  const [data, setData] = useState<Decisions | null>(null);
  const [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const [decision, setDecision] = useState('');
  const live = useLiveDecisions(data?.engine ?? false);
  const load = () => {
    setFailed(false);
    loadDecisions({ limit: PAGE, offset, ...(decision ? { decision } : {}) }).then(
      (next) => {
        // Recorded decisions include the ones that came in live; unrecorded ones stay until the tab closes.
        if (next.storing) live.clear();
        setData(next);
      },
      () => setFailed(true),
    );
  };
  useEffect(load, [offset, decision]);
  const fresh = offset === 0 ? live.rows.filter((item) => !decision || item.row.decision === decision) : [];
  const feed = FEED[live.feed];

  return (
    <SettingsGroup
      title={t('admin.audit.decisionsTitle')}
      hint={t('admin.audit.decisionsHint')}
      actions={
        <>
          {data?.engine ? (
            <span class="admin-feed" role="status">
              <Chip size="sm" label={t(feed.label)} color={feed.color} />
            </span>
          ) : null}
          <Button size="sm" variant="ghost" icon="refresh" onClick={load}>
            {t('admin.refresh')}
          </Button>
        </>
      }
    >
      <EngineNote />
      {data && !data.storing ? <p class="settings-row settings-hint">{t('admin.audit.notStoring')}</p> : null}
      <div class="settings-row">
        <Select
          label={t('admin.audit.decision')}
          size="sm"
          value={decision}
          onChange={(next) => {
            setDecision(next);
            setOffset(0);
          }}
          options={[
            { value: '', label: t('admin.audit.anyDecision') },
            { value: 'permit', label: t('admin.audit.permit') },
            { value: 'deny', label: t('admin.audit.deny') },
          ]}
        />
      </div>
      {failed ? <ErrorState title={t('admin.audit.loadFailed')} onRetry={load} /> : null}
      {!data && !failed ? <Skeleton lines={6} /> : null}
      {data ? (
        <>
          <ul class="settings-list">
            {fresh.map((item) => (
              <DecisionRow key={item.key} row={item.row} fresh />
            ))}
            {data.decisions.map((row) => (
              <DecisionRow key={row.id} row={row} />
            ))}
          </ul>
          {data.decisions.length || fresh.length ? null : <p class="settings-row settings-hint">{t('admin.audit.noDecisions')}</p>}
          <Pager offset={data.offset} limit={data.limit} total={data.decisions.length < data.limit ? data.offset + data.decisions.length : null} onOffset={setOffset} />
        </>
      ) : null}
    </SettingsGroup>
  );
}

function DecisionRow({ row, fresh = false }: Readonly<{ row: Decision; fresh?: boolean }>) {
  return (
    <li class={fresh ? 'settings-item admin-decision-new' : 'settings-item'}>
      <Chip size="sm" label={row.decision === 'permit' ? t('admin.audit.permit') : t('admin.audit.deny')} color={row.decision === 'permit' ? 'green' : 'red'} />
      <div class="settings-item-main">
        <span>
          {row.username} · <code>{row.action}</code> {row.resource ? <code>{row.resource}</code> : null}
        </span>
        <span class="settings-item-sub">{[whenText(row.at), row.policyName ?? '', row.reason, row.ip].filter(Boolean).join(' · ')}</span>
      </div>
    </li>
  );
}
