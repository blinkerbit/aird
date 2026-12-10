// Mail settings at /mail/settings/<page>: the pages listed on the left and the
// open one beside them; on phones the list first, then the page with a way
// back. Every change saves at once (see rows.tsx).
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { ErrorState, Skeleton } from '@kit/states';
import { navigate, t } from '@shell';
import { loadSession, useMailAccounts, type MailAccount } from '../data/accounts';
import { MailLoaders } from '../data/loaders';
import { MailDialogs } from '../pickers/host';
import { ListPage, ReadingPage, WritingPage } from './pages/basics';
import { IdentitiesPage } from './pages/identities';
import { ImportExportPage } from './pages/io';
import { NotificationsPage } from './pages/notifications';
import { RulesPage } from './pages/rules';
import { MaskedPage, SendersPage } from './pages/senders';
import { TagsPage } from './pages/tags';
import { TemplatesPage } from './pages/templates';
import { VacationPage } from './pages/vacation';
import { SavedNote } from './rows';
import { registerMailIcons } from '../icons';

registerMailIcons();

export interface PageProps {
  readonly accounts: readonly MailAccount[];
  readonly query: Readonly<Record<string, string>>;
}

interface PageDef {
  readonly id: string;
  readonly icon: string;
  readonly Page: ComponentType<PageProps>;
}

export const SETTINGS_PAGES: readonly PageDef[] = [
  { id: 'list', icon: 'list', Page: ListPage },
  { id: 'reading', icon: 'mail-open', Page: ReadingPage },
  { id: 'writing', icon: 'square-pen', Page: WritingPage },
  { id: 'addresses', icon: 'at-sign', Page: IdentitiesPage },
  { id: 'templates', icon: 'file-text', Page: TemplatesPage },
  { id: 'rules', icon: 'filter', Page: RulesPage },
  { id: 'vacation', icon: 'sun', Page: VacationPage },
  { id: 'senders', icon: 'shield', Page: SendersPage },
  { id: 'masked', icon: 'eye-off', Page: MaskedPage },
  { id: 'tags', icon: 'tag', Page: TagsPage },
  { id: 'notifications', icon: 'bell', Page: NotificationsPage },
  { id: 'io', icon: 'hard-drive', Page: ImportExportPage },
];

const pageUrl = (id: string) => `/mail/settings/${id}`;

function PageLink({ page, current }: Readonly<{ page: PageDef; current: boolean }>) {
  return (
    <a
      href={pageUrl(page.id)}
      class={`mail-settings-nav-link${current ? ' is-current' : ''}`}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        event.preventDefault();
        navigate(pageUrl(page.id));
      }}
    >
      <Icon name={page.icon} size={18} />
      <span>{t(`mail.settings.page.${page.id}`)}</span>
      <Icon name="chevron-right" size={16} class="mail-settings-nav-chevron" />
    </a>
  );
}

export default function SettingsScreen({ params, query }: Readonly<RouteProps>) {
  const size = useBreakpoint();
  const { accounts } = useMailAccounts();
  const [failed, setFailed] = useState(false);
  const phone = size === 'phone';
  const chosen = SETTINGS_PAGES.find((page) => page.id === params.page) ?? null;
  const current = chosen ?? (phone ? null : SETTINGS_PAGES[0]);

  useEffect(() => {
    loadSession().catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    const title = t('mail.settings.title');
    document.title = current ? [t(`mail.settings.page.${current.id}`), title].join(' · ') : title;
  }, [current?.id]);

  const nav = (
    <nav class="mail-settings-nav" aria-label={t('mail.settings.pages')}>
      {SETTINGS_PAGES.map((page) => (
        <PageLink key={page.id} page={page} current={page.id === current?.id} />
      ))}
    </nav>
  );

  let body;
  if (failed) body = <ErrorState title={t('mail.error.sessionFailed')} onRetry={() => location.reload()} />;
  else if (!accounts.length) body = <Skeleton lines={8} />;
  else if (current) body = <current.Page accounts={accounts} query={query} />;

  return (
    <div class="mail-settings">
      <MailLoaders accounts={accounts} />
      <MailDialogs />
      <header class="mail-settings-head">
        {phone && chosen ? (
          <IconButton icon="arrow-left" label={t('mail.settings.allPages')} variant="ghost" onClick={() => navigate('/mail/settings')} />
        ) : (
          <IconButton icon="arrow-left" label={t('mail.settings.backToMail')} variant="ghost" onClick={() => navigate('/mail')} />
        )}
        <h1 class="mail-settings-title">{current ? t(`mail.settings.page.${current.id}`) : t('mail.settings.title')}</h1>
        <SavedNote />
        {phone ? null : (
          <Button size="sm" variant="ghost" icon="mail" class="mail-settings-back" onClick={() => navigate('/mail')}>
            {t('mail.settings.backToMail')}
          </Button>
        )}
      </header>
      <div class={`mail-settings-body${phone ? ' is-phone' : ''}`}>
        {phone && chosen ? null : nav}
        {current ? (
          <section class="mail-settings-page" aria-label={t(`mail.settings.page.${current.id}`)}>
            {body}
          </section>
        ) : null}
      </div>
    </div>
  );
}
