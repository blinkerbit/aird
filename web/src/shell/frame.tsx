// The frame around every screen: navigation (a rail on tablets and desktops,
// a bottom bar on phones), status strips (offline, signed out), the side
// panel, the account menu and the outbox of unsaved changes.
import type { ComponentChildren } from 'preact';
import { useId, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso/router';
import type { SectionManifest } from '@contracts/section';
import type { Engine, OutboxItem } from '@engine';
import { getEngine, readXsrfCookie } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { Menu } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import { EmptyState, OfflineBanner } from '@kit/states';
import { THEMES } from '@kit/tokens';
import { t } from '@lib/i18n';
import { openCommandBar } from './command-state';
import { clearCachedPages } from './pwa';
import { badges, closePanel, mayUse, me, navigate, openPanel, panel, sections } from './state';
import { setTheme, theme } from './theme';

const PHONE_SLOTS = 4;

function currentEngine(): Engine | null {
  try {
    return getEngine();
  } catch {
    return null;
  }
}

function navSections(): SectionManifest[] {
  return sections.value
    .filter((section) => section.nav && mayUse(section))
    .sort((a, b) => (a.nav?.order ?? 0) - (b.nav?.order ?? 0));
}

function isCurrent(path: string, here: string): boolean {
  return here === path || here.startsWith(path.endsWith('/') ? path : `${path}/`);
}

function NavLink({ section, here, onPick }: Readonly<{ section: SectionManifest; here: string; onPick?: () => void }>) {
  const nav = section.nav;
  if (!nav) return null;
  const count = nav.badge ? (badges.value.get(nav.badge) ?? 0) : 0;
  const shown = count > 99 ? '99+' : String(count);
  const title = t(section.title);
  const current = isCurrent(nav.path, here);
  return (
    <a
      href={nav.path}
      class="shell-nav-item"
      aria-current={current ? 'page' : undefined}
      // The spoken name holds the visible text ("Chat 4" in "Chat, 4"), as WCAG 2.5.3 asks.
      aria-label={count ? t('core.a11y.withCount', { label: title, count: shown }) : undefined}
      onClick={onPick}
    >
      <span class="shell-nav-icon">
        <Icon name={section.icon} size={20} />
      </span>
      <span class="shell-nav-label">{title}</span>
      {count ? (
        <>
          {/* Keeps the name and count apart in the link's text; the flex layout drops it. */}{' '}
          <span class="shell-badge" aria-hidden="true">
            {shown}
          </span>
        </>
      ) : null}
    </a>
  );
}

function signOut(form: HTMLFormElement | null): void {
  const engine = currentEngine();
  const leave = () => {
    clearCachedPages();
    form?.requestSubmit();
  };
  if (!engine) {
    leave();
    return;
  }
  // This device keeps nothing of the person once they sign out.
  engine.wipe().then(leave, leave);
}

function accountEntries(form: { current: HTMLFormElement | null }): MenuEntry[] {
  const who = me.value;
  const entries: MenuEntry[] = [];
  if (who) entries.push({ kind: 'heading', label: who.user.displayName || who.user.username });
  entries.push(
    { id: 'profile', label: t('core.shell.profile'), icon: 'user', run: () => navigate('/profile') },
    {
      id: 'theme',
      label: t('core.shell.theme'),
      icon: 'sun',
      items: THEMES.map((one) => ({ id: `theme:${one.id}`, label: t(`core.theme.${one.id}`), checked: theme.value === one.id, run: () => setTheme(one.id) })),
    },
  );
  entries.push({ id: 'new-look', label: t('core.newLook.title'), icon: 'sparkles', run: () => navigate('/next') });
  if (who?.user.isAdmin) entries.push({ id: 'admin', label: t('core.shell.admin'), icon: 'shield', run: () => navigate('/admin') });
  entries.push(
    { id: 'help', label: t('core.shell.help'), icon: 'circle-help', run: () => navigate('/help') },
    { kind: 'separator' },
    { id: 'sign-out', label: t('core.shell.signOut'), icon: 'log-out', danger: true, run: () => signOut(form.current) },
  );
  return entries;
}

function AccountButton() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const menuId = useId();
  const who = me.value;
  const label = t('core.shell.account');
  return (
    <>
      <button
        ref={trigger}
        type="button"
        class="shell-account"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((was) => !was)}
      >
        {who ? <Avatar person={{ username: who.user.username, name: who.user.displayName, ...(who.user.avatarUrl ? { avatarUrl: who.user.avatarUrl } : {}) }} size={32} /> : <Icon name="user" size={20} />}
      </button>
      <Menu anchor={trigger.current} open={open} onClose={() => setOpen(false)} entries={accountEntries(form)} label={label} placement="right-end" />
      <form ref={form} method="post" action="/logout" hidden>
        <input type="hidden" name="_xsrf" value={readXsrfCookie()} />
      </form>
    </>
  );
}

const STATUS_TEXT = {
  pending: 'core.outbox.pending',
  sending: 'core.outbox.sending',
  failed: 'core.outbox.failed',
  conflict: 'core.outbox.conflict',
} as const;

function OutboxRow({ engine, item }: Readonly<{ engine: Engine; item: OutboxItem }>) {
  return (
    <li class="shell-outbox-row" data-status={item.status}>
      <div class="min-w-0 flex-1">
        <p class="truncate font-medium">{item.label ?? t('core.outbox.change')}</p>
        <p class="text-xs text-fg-muted">{item.status === 'failed' && item.error ? item.error.message : t(STATUS_TEXT[item.status])}</p>
      </div>
      {item.status === 'failed' ? (
        <div class="flex gap-1">
          <Button size="xs" variant="ghost" onClick={() => engine.discard(item.id)}>
            {t('core.outbox.discard')}
          </Button>
          <Button size="xs" variant="soft" onClick={() => engine.retry(item.id)}>
            {t('core.action.retry')}
          </Button>
        </div>
      ) : null}
      {item.status === 'conflict' ? (
        <div class="flex gap-1">
          <Button size="xs" variant="ghost" onClick={() => engine.discard(item.id)}>
            {t('core.outbox.useTheirs')}
          </Button>
          <Button size="xs" variant="soft" onClick={() => engine.keepMine(item.id)}>
            {t('core.outbox.keepMine')}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function OutboxList({ engine }: Readonly<{ engine: Engine }>) {
  const items = engine.outbox.value;
  if (!items.length) return <EmptyState icon="circle-check" title={t('core.outbox.empty')} />;
  return (
    <ul class="shell-outbox">
      {items.map((item) => (
        <OutboxRow key={item.id} engine={engine} item={item} />
      ))}
    </ul>
  );
}

function OutboxButton({ engine }: Readonly<{ engine: Engine }>) {
  const status = engine.status.value;
  const problems = status.failed + status.conflicts;
  if (!status.pending && !problems) return null;
  const label = problems ? t('core.outbox.problems', { count: problems }) : t('core.state.pending', { count: status.pending });
  return (
    <IconButton
      icon={problems ? 'circle-alert' : 'refresh'}
      label={label}
      variant="ghost"
      class={problems ? 'text-fg-error' : 'shell-syncing'}
      onClick={() => openPanel({ key: 'outbox', title: t('core.outbox.title'), render: () => <OutboxList engine={engine} /> })}
    />
  );
}

function Banners({ engine }: Readonly<{ engine: Engine | null }>) {
  const status = engine?.status.value;
  if (!status) return null;
  const next = encodeURIComponent(globalThis.location.pathname + globalThis.location.search);
  return (
    <>
      <OfflineBanner offline={!status.online} pending={status.pending} />
      {status.auth === 'expired' ? (
        <div role="alert" class="kit-offline">
          <Icon name="lock" size={16} />
          <span class="flex-1">{t('core.shell.signedOut')}</span>
          <a class="link font-medium" href={`/login?next=${next}`}>
            {t('core.shell.signIn')}
          </a>
        </div>
      ) : null}
    </>
  );
}

function SidePanel({ phone }: Readonly<{ phone: boolean }>) {
  const spec = panel.value;
  if (phone) {
    return (
      <Dialog open={spec !== null} onClose={() => closePanel()} title={spec?.title ?? ''} variant="sheet">
        {spec?.render()}
      </Dialog>
    );
  }
  if (!spec) return null;
  return (
    <aside
      class="shell-panel"
      aria-label={spec.title}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          closePanel();
        }
      }}
    >
      <header class="shell-panel-header">
        <h2 class="shell-panel-title">{spec.title}</h2>
        <IconButton icon="x" label={t('core.action.close')} variant="ghost" size="sm" onClick={() => closePanel()} />
      </header>
      <div class="shell-panel-body">{spec.render()}</div>
    </aside>
  );
}

function Rail({ items, here, engine }: Readonly<{ items: readonly SectionManifest[]; here: string; engine: Engine | null }>) {
  return (
    <nav class="shell-rail" aria-label={t('core.shell.nav')}>
      <ul class="shell-nav">
        {items.map((section) => (
          <li key={section.id}>
            <NavLink section={section} here={here} />
          </li>
        ))}
      </ul>
      <div class="shell-rail-end">
        <IconButton icon="search" label={t('core.command.title')} variant="ghost" onClick={() => openCommandBar()} />
        {engine ? <OutboxButton engine={engine} /> : null}
        <AccountButton />
      </div>
    </nav>
  );
}

function BottomBar({ items, here, engine }: Readonly<{ items: readonly SectionManifest[]; here: string; engine: Engine | null }>) {
  const [more, setMore] = useState(false);
  const shown = items.length > PHONE_SLOTS + 1 ? items.slice(0, PHONE_SLOTS) : items;
  const rest = items.slice(shown.length);
  const close = () => setMore(false);
  return (
    <nav class="shell-bottom" aria-label={t('core.shell.nav')}>
      {shown.map((section) => (
        <NavLink key={section.id} section={section} here={here} />
      ))}
      <button type="button" class="shell-nav-item" aria-haspopup="dialog" aria-expanded={more} onClick={() => setMore(true)}>
        <span class="shell-nav-icon">
          <Icon name="menu" size={20} />
        </span>
        <span class="shell-nav-label">{t('core.shell.more')}</span>
      </button>
      <Dialog open={more} onClose={close} title={t('core.shell.more')} variant="sheet" size="sm">
        <div class="shell-more">
          {rest.map((section) => (
            <NavLink key={section.id} section={section} here={here} onPick={close} />
          ))}
          <button
            type="button"
            class="shell-nav-item"
            onClick={() => {
              close();
              openCommandBar();
            }}
          >
            <span class="shell-nav-icon">
              <Icon name="search" size={20} />
            </span>
            <span class="shell-nav-label">{t('core.command.short')}</span>
          </button>
        </div>
        <div class="mt-2 flex items-center justify-between gap-2">
          {engine ? <OutboxButton engine={engine} /> : <span />}
          <AccountButton />
        </div>
      </Dialog>
    </nav>
  );
}

export function AppFrame({ children }: Readonly<{ children: ComponentChildren }>) {
  const size = useBreakpoint();
  const { path } = useLocation();
  const engine = currentEngine();
  const items = navSections();
  const phone = size === 'phone';
  return (
    <div class="shell" data-layout={size}>
      <a class="shell-skip" href="#main">
        {t('core.shell.skip')}
      </a>
      {phone ? null : <Rail items={items} here={path} engine={engine} />}
      <div class="shell-body">
        <Banners engine={engine} />
        <main id="main" class="shell-main" tabIndex={-1}>
          {children}
        </main>
      </div>
      <SidePanel phone={phone} />
      {phone ? <BottomBar items={items} here={path} engine={engine} /> : null}
    </div>
  );
}
