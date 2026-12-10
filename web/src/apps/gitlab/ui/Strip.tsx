// The top of the page: its title, where you are (crumbs and "Choose folder"),
// and the strip that says what the folder is linked to, whether there is a
// token, the newest pipeline and how old the cached tickets are.
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { navigate, pickFolder, t } from '@shell';
import type { Pipeline } from '../data/api';
import { ciTone, hostLabel, projectUrl } from '../data/format';
import { cleanPath, crumbsOf, filesHref, type Tab } from '../data/paths';
import { OutLink, PlaceLink, When } from './bits';
import { errorReason } from './errors';
import type { FolderModel, PageActions } from './model';
import { retryOf } from './resource';

export interface HeaderProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  readonly tab: Tab;
}

export function Header({ model, actions, tab }: HeaderProps) {
  const crumbs = crumbsOf(model.path);
  const choose = async () => {
    const picked = await pickFolder({ title: t('gitlab.folder.chooseTitle'), confirmLabel: t('gitlab.folder.chooseConfirm'), start: model.path });
    if (picked !== null) actions.go({ path: cleanPath(picked), open: null, mr: null });
  };
  const menu: MenuEntry[] = [
    {
      id: 'link',
      label: model.binding ? t('gitlab.link.settings') : t('gitlab.link.open'),
      icon: 'link',
      disabled: !model.canWrite || !model.status.data,
      run: actions.openLink,
    },
    { id: 'token', label: model.tokenReady ? t('gitlab.token.change') : t('gitlab.token.add'), icon: 'key-round', disabled: !model.status.data, run: actions.openToken },
    { kind: 'separator' },
    { id: 'files', label: t('gitlab.folder.openInFiles'), icon: 'folder-open', run: () => navigate(filesHref(model.path, true)) },
  ];
  return (
    <header class="gitlab-header">
      <div class="gitlab-header-top">
        <div class="gitlab-heading">
          <h1 class="gitlab-title">
            <Icon name="git-merge" size={22} />
            <span>{t('gitlab.title')}</span>
          </h1>
          <p class="gitlab-lead">{t('gitlab.lead')}</p>
        </div>
        <div class="gitlab-header-actions">
          <Button
            size="sm"
            icon="folder-open"
            onClick={() => {
              void choose();
            }}
          >
            {t('gitlab.folder.choose')}
          </Button>
          <MenuButton entries={menu} label={t('gitlab.more')} size="sm" variant="ghost" />
        </div>
      </div>
      <nav class="gitlab-crumbs" aria-label={t('gitlab.folder.crumbs')}>
        <ol>
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            const name = crumb.path ? crumb.name : t('gitlab.folder.home');
            return (
              <li key={crumb.path} class="gitlab-crumb-item">
                {index > 0 ? <Icon name="chevron-right" size={14} class="gitlab-crumb-sep" /> : null}
                {last ? (
                  <span class="gitlab-crumb" aria-current="page">
                    {crumb.path ? null : <Icon name="home" size={14} />}
                    {name}
                  </span>
                ) : (
                  <PlaceLink class="gitlab-crumb" href={actions.href({ path: crumb.path, tab, open: null, mr: null })} onGo={() => actions.go({ path: crumb.path, open: null, mr: null })}>
                    {crumb.path ? null : <Icon name="home" size={14} />}
                    {name}
                  </PlaceLink>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
    </header>
  );
}

const CI_WORDS = new Set(['success', 'failed', 'running', 'pending', 'canceled', 'skipped', 'manual', 'created', 'scheduled', 'preparing', 'waiting_for_resource']);

/** A pipeline status in words: "passed", "failed", "running"… */
export function ciWords(status: string): string {
  const value = status.toLowerCase();
  return CI_WORDS.has(value) ? t(`gitlab.ci.state.${value}`) : status.replaceAll('_', ' ');
}

/** A coloured dot and the pipeline's status. */
export function CiStatus({ status }: Readonly<{ status: string }>) {
  return (
    <span class="gitlab-ci">
      <span class="gitlab-ci-dot" data-tone={ciTone(status)} aria-hidden="true" />
      <span>{ciWords(status)}</span>
    </span>
  );
}

function PipelineFact({ pipeline, now }: Readonly<{ pipeline: Pipeline; now: number }>) {
  return (
    <div class="gitlab-fact">
      <Icon name="git-branch" size={16} />
      <span class="gitlab-fact-label">{t('gitlab.ci.label')}</span>
      <OutLink href={pipeline.webUrl} class="gitlab-fact-link">
        <CiStatus status={pipeline.status} /> <span class="gitlab-ref">#{pipeline.iid ?? pipeline.id}</span>
      </OutLink>
      {pipeline.ref ? <span class="gitlab-fact-muted">{pipeline.ref}</span> : null}
      <span class="gitlab-fact-muted">
        <When iso={pipeline.updatedAt} now={now} />
      </span>
    </div>
  );
}

function CiFact({ model, now }: Readonly<{ model: FolderModel; now: number }>) {
  const ci = model.ci;
  if (ci.data === undefined && ci.status !== 'error') {
    return (
      <div class="gitlab-fact" role="status">
        <span class="loading loading-spinner loading-xs" aria-hidden="true" />
        <span class="gitlab-fact-muted">{t('gitlab.ci.loading')}</span>
      </div>
    );
  }
  if (ci.data === undefined) {
    return (
      <div class="gitlab-fact" data-tone="error" title={errorReason(ci.error)}>
        <Icon name="circle-alert" size={16} />
        <span>{t('gitlab.ci.failed')}</span>
        <IconButton icon="refresh" label={t('gitlab.ci.retry')} size="xs" onClick={retryOf(ci)} />
      </div>
    );
  }
  if (ci.data === null) {
    return (
      <div class="gitlab-fact">
        <Icon name="circle-dashed" size={16} />
        <span class="gitlab-fact-muted">{t('gitlab.ci.none')}</span>
      </div>
    );
  }
  return <PipelineFact pipeline={ci.data} now={now} />;
}

function TicketsFact({ model, actions, refreshing, now }: Readonly<{ model: FolderModel; actions: PageActions; refreshing: boolean; now: number }>) {
  const cache = model.issues.data?.cache ?? null;
  let words = t('gitlab.tickets.label');
  if (cache?.refreshedAt) words = t('gitlab.tickets.cached', { count: cache.issueCount });
  else if (cache) words = t('gitlab.tickets.never');
  return (
    <div class="gitlab-fact">
      <Icon name="circle-dot" size={16} />
      <span>{words}</span>
      {cache?.refreshedAt ? (
        <span class="gitlab-fact-muted">
          <When iso={cache.refreshedAt} now={now} />
        </span>
      ) : null}
      <Button size="xs" variant="ghost" icon="refresh" busy={refreshing} onClick={actions.refreshTickets}>
        {refreshing ? t('gitlab.tickets.refreshing') : t('gitlab.tickets.refresh')}
      </Button>
    </div>
  );
}

export interface StripProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  readonly refreshing: boolean;
  readonly now: number;
  readonly tab: Tab;
}

/** What the folder is linked to and what is missing; nothing until the status has loaded. */
export function StatusStrip({ model, actions, refreshing, now, tab }: StripProps) {
  const binding = model.binding;
  if (!model.status.data) return null;
  if (!binding) {
    return (
      <div class="gitlab-strip" data-state="unlinked">
        <div class="gitlab-fact">
          <Icon name="unlink" size={16} />
          <span>{t('gitlab.strip.unlinked')}</span>
        </div>
        {model.canWrite ? (
          <Button
            size="sm"
            variant="primary"
            icon="link"
            onClick={() => {
              void actions.openLink();
            }}
          >
            {t('gitlab.link.open')}
          </Button>
        ) : null}
      </div>
    );
  }
  const above = binding.folder === model.path ? null : binding.folder;
  return (
    <div class="gitlab-strip">
      <div class="gitlab-fact">
        <Icon name="link" size={16} />
        <OutLink href={projectUrl(binding.host, binding.codeProject) ?? ''} class="gitlab-fact-link gitlab-fact-strong">
          {binding.codeProject}
        </OutLink>
        <span class="gitlab-fact-muted">{hostLabel(binding.host)}</span>
        {binding.issuesProject === binding.codeProject ? null : <span class="gitlab-fact-muted">{t('gitlab.strip.issuesFrom', { project: binding.issuesProject })}</span>}
        {above === null ? null : (
          <PlaceLink class="gitlab-fact-link" href={actions.href({ path: above, tab, open: null, mr: null })} onGo={() => actions.go({ path: above, open: null, mr: null })}>
            {t('gitlab.strip.setOn', { folder: actions.folderName(above) })}
          </PlaceLink>
        )}
        {model.canWrite ? (
          <IconButton
            icon="pencil"
            label={t('gitlab.link.settings')}
            size="xs"
            onClick={() => {
              void actions.openLink();
            }}
          />
        ) : null}
      </div>
      {model.tokenReady ? null : (
        <div class="gitlab-fact" data-tone="warning">
          <Icon name="key-round" size={16} />
          <span>{t('gitlab.strip.noToken')}</span>
          <Button
            size="xs"
            variant="soft"
            onClick={() => {
              void actions.openToken();
            }}
          >
            {t('gitlab.token.add')}
          </Button>
        </div>
      )}
      {model.ready ? <CiFact model={model} now={now} /> : null}
      {model.ready ? <TicketsFact model={model} actions={actions} refreshing={refreshing} now={now} /> : null}
    </div>
  );
}
