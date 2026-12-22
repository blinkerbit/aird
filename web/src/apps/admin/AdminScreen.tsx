// Admin at /admin/<page>, in the shell's settings frame (the same model as
// Profile's and Mail's settings). Every change is saved the moment it's made
// and says so. Old addresses keep working: /admin is the overview,
// /admin/users/create and /admin/users/edit/<id> open those forms, and
// /admin/plugins?p=<id> opens that plugin.
import type { ComponentType } from 'preact';
import { useEffect } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { t, useMe } from '@shell';
import { SettingsFrame } from '@shell/parts/settings';
import type { AdminSettings } from './api';
import { registerAdminIcons } from './icons';
import { AttributesPage } from './pages/attributes';
import { AuditPage } from './pages/audit';
import { InvitesPage } from './pages/invites';
import { LdapPage } from './pages/ldap';
import { MailboxesPage } from './pages/mailboxes';
import { FeaturesPage } from './pages/features';
import { OverviewPage } from './pages/overview';
import { PathsPage } from './pages/paths';
import { PluginsPage } from './pages/plugins';
import { PoliciesPage } from './pages/policies';
import { SecurityPage } from './pages/security';
import { SharesPage } from './pages/shares';
import { TagsPage } from './pages/tags';
import { UsersPage } from './pages/users';
import { notAdmin, refreshSettings, settings, settingsFailed } from './state';

registerAdminIcons();

export interface AdminPageProps {
  readonly settings: AdminSettings;
  /** From the address: /admin/<page>/<action>/<id>. */
  readonly action: string | null;
  readonly id: string | null;
  readonly query: Readonly<Record<string, string>>;
}

interface PageDef {
  readonly id: string;
  readonly icon: string;
  readonly Page: ComponentType<AdminPageProps>;
  readonly when?: (data: AdminSettings) => boolean;
}

export const ADMIN_PAGES: readonly PageDef[] = [
  { id: 'overview', icon: 'layout-dashboard', Page: OverviewPage },
  { id: 'users', icon: 'users', Page: UsersPage },
  { id: 'features', icon: 'user-cog', Page: FeaturesPage },
  { id: 'invites', icon: 'mail-plus', Page: InvitesPage },
  { id: 'mailboxes', icon: 'inbox', Page: MailboxesPage },
  { id: 'plugins', icon: 'puzzle', Page: PluginsPage },
  { id: 'audit', icon: 'scroll-text', Page: AuditPage },
  { id: 'network-shares', icon: 'network', Page: SharesPage },
  { id: 'paths', icon: 'folder-tree', Page: PathsPage },
  { id: 'tags', icon: 'tags', Page: TagsPage },
  { id: 'policies', icon: 'scale', Page: PoliciesPage },
  { id: 'user-attributes', icon: 'id-card', Page: AttributesPage },
  // End-to-end encryption (./pages/security), while its flag is on.
  { id: 'security', icon: 'shield', Page: SecurityPage, when: (data) => data.flags.some((flag) => flag.name === 'e2ee' && flag.on) },
  { id: 'ldap', icon: 'server', Page: LdapPage, when: (data) => data.ldap },
];

export default function AdminScreen({ params, query }: Readonly<RouteProps>) {
  const me = useMe();
  const data = settings.value;
  const isAdmin = !notAdmin.value && (me?.user.isAdmin ?? true);

  useEffect(() => {
    if (isAdmin) void refreshSettings();
  }, [isAdmin]);

  if (!isAdmin) {
    return (
      <section class="admin-screen admin-only">
        <EmptyState icon="shield" title={t('admin.only.title')} body={t('admin.only.body')} />
      </section>
    );
  }

  const pages = ADMIN_PAGES.filter((page) => !page.when || (data ? page.when(data) : false));
  const render = (id: string) => {
    if (!data) {
      if (settingsFailed.value) return <ErrorState title={t('admin.loadFailed')} onRetry={() => void refreshSettings()} />;
      return <Skeleton lines={8} />;
    }
    const page = pages.find((item) => item.id === id);
    return page ? <page.Page settings={data} action={params.action ?? null} id={params.id ?? null} query={query} /> : null;
  };

  return (
    <SettingsFrame
      title={t('admin.title')}
      base="/admin"
      pages={pages.map((page) => ({ id: page.id, icon: page.icon, label: t(`admin.page.${page.id}`) }))}
      page={params.page ?? null}
      render={render}
      class="admin-screen"
    />
  );
}
