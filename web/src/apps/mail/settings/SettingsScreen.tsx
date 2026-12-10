// Mail settings at /mail/settings/<page>, in the shell's settings frame (the
// pages listed on the left, the open one beside them; on phones the list
// first). Every change saves at once (see settings-ui.tsx in the shell).
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { SettingsFrame } from '@shell/parts/settings';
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

export default function SettingsScreen({ params, query }: Readonly<RouteProps>) {
  const { accounts } = useMailAccounts();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    loadSession().catch(() => setFailed(true));
  }, []);

  const render = (id: string) => {
    const page = SETTINGS_PAGES.find((item) => item.id === id);
    if (failed) return <ErrorState title={t('mail.error.sessionFailed')} onRetry={() => location.reload()} />;
    if (!accounts.length || !page) return <Skeleton lines={8} />;
    return <page.Page accounts={accounts} query={query} />;
  };

  return (
    <SettingsFrame
      title={t('mail.settings.title')}
      base="/mail/settings"
      pages={SETTINGS_PAGES.map((page) => ({ id: page.id, icon: page.icon, label: t(`mail.settings.page.${page.id}`) }))}
      page={params.page ?? null}
      render={render}
      exit={{ url: '/mail', label: t('mail.settings.backToMail'), icon: 'mail' }}
      class="mail-settings"
      extra={
        <>
          <MailLoaders accounts={accounts} />
          <MailDialogs />
        </>
      }
    />
  );
}
