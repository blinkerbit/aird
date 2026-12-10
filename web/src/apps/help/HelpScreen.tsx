// /help: getting around, your mailbox, mail and calendar in other apps, files
// people sent you, and support. Static words; the server fills in the support
// address and the mail servers (GET /api/account/help).
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize } from '@lib/files';
import { navigate, openCommandBar, t, useMe } from '@shell';
import { loadHelp, type HelpFacts, type HelpMail, type HelpServer } from './api';
import { registerHelpIcons } from './icons';

registerHelpIcons();

type Load = { readonly state: 'loading' } | { readonly state: 'error' } | { readonly state: 'ready'; readonly facts: HelpFacts };

function useHelp(): [Load, () => void] {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const fetchFacts = () => {
    setLoad({ state: 'loading' });
    loadHelp().then(
      (facts) => setLoad({ state: 'ready', facts }),
      () => setLoad({ state: 'error' }),
    );
  };
  useEffect(fetchFacts, []);
  return [load, fetchFacts];
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: t('help.copied'), tone: 'success' });
  } catch (error) {
    toast({ message: t('help.copyFailed', { text }), tone: 'error', timeoutMs: 12_000 });
    throw error;
  }
}

function Topic({ id, icon, title, children }: Readonly<{ id: string; icon: string; title: string; children: ComponentChildren }>) {
  return (
    <section class="help-topic" id={id} aria-labelledby={`${id}-title`}>
      <span class="help-topic-icon" aria-hidden="true">
        <Icon name={icon} size={20} />
      </span>
      <div class="help-topic-body">
        <h2 id={`${id}-title`} class="help-topic-title">
          {title}
        </h2>
        {children}
      </div>
    </section>
  );
}

/** A value people type into another app, with a button that copies it. */
function CopyRow({ label, value }: Readonly<{ label: string; value: string }>) {
  return (
    <div class="help-value">
      <dt>{label}</dt>
      <dd>
        <code>{value}</code>
        <Button size="xs" variant="ghost" icon="copy" onClick={() => copy(value)} aria-label={t('help.copyNamed', { name: label })}>
          {t('help.copy')}
        </Button>
      </dd>
    </div>
  );
}

function server(entry: HelpServer): string {
  return t(entry.security === 'ssl' ? 'help.serverSsl' : 'help.serverStarttls', { host: entry.host, port: entry.port });
}

function InternalLink({ href, children }: Readonly<{ href: string; children: ComponentChildren }>) {
  return (
    <a
      class="link link-primary"
      href={href}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/** Where a Profile page is: in the new app, or the old Profile page while Profile is off for this person. */
type ProfileLink = (page: string) => string;

function MailboxTopic({ mail, profilePage }: Readonly<{ mail: HelpMail; profilePage: ProfileLink }>) {
  return (
    <Topic id="mailbox" icon="at-sign" title={t('help.mailbox.title')}>
      {mail.address ? (
        <dl class="help-values">
          <CopyRow label={t('help.mailbox.address')} value={mail.address} />
        </dl>
      ) : (
        <p>{t('help.mailbox.none', { domain: mail.domain })}</p>
      )}
      <ul class="help-facts">
        <li>{t('help.mailbox.quota', { size: formatSize(mail.quotaBytes) })}</li>
        <li>{t('help.mailbox.sending', { count: mail.sendPerDay })}</li>
        <li>{t('help.mailbox.recovery')}</li>
      </ul>
      <p class="help-links">
        <InternalLink href={profilePage('security')}>{t('help.mailbox.setRecovery')}</InternalLink>
        <a class="link link-primary" href="/reset-password">
          {t('help.mailbox.forgot')}
        </a>
      </p>
    </Topic>
  );
}

function AppsTopic({ mail, profilePage }: Readonly<{ mail: HelpMail; profilePage: ProfileLink }>) {
  return (
    <Topic id="mail-apps" icon="mail" title={t('help.apps.title')}>
      <p>{t('help.apps.inAird')}</p>
      <p>{t('help.apps.otherApps')}</p>
      <dl class="help-values">
        {mail.address ? <CopyRow label={t('help.apps.userName')} value={mail.address} /> : null}
        <CopyRow label={t('help.apps.imap')} value={server(mail.imap)} />
        <CopyRow label={t('help.apps.smtp')} value={server(mail.smtp)} />
        <CopyRow label={t('help.apps.caldav')} value={mail.caldav} />
      </dl>
      <p class="help-note">{t('help.apps.outlook')}</p>
      <p class="help-links">
        <InternalLink href="/mail">{t('help.apps.openMail')}</InternalLink>
        <InternalLink href={profilePage('mail-apps')}>{t('help.apps.makePassword')}</InternalLink>
      </p>
    </Topic>
  );
}

function CalendarTopic({ profilePage }: Readonly<{ profilePage: ProfileLink }>) {
  return (
    <Topic id="calendar" icon="calendar" title={t('help.calendar.title')}>
      <p>{t('help.calendar.body')}</p>
      <p class="help-links">
        <InternalLink href={profilePage('mail-calendar')}>{t('help.calendar.link')}</InternalLink>
      </p>
    </Topic>
  );
}

export default function HelpScreen(_props: Readonly<RouteProps>) {
  const [load, retry] = useHelp();
  const who = useMe();
  useEffect(() => {
    document.title = `${t('help.title')} · ${t('core.app.name')}`;
  }, []);
  const facts = load.state === 'ready' ? load.facts : null;
  const mail = facts?.mail ?? null;
  const mayMail = who?.plugins['mail'] !== false;
  const profilePage: ProfileLink = (page) => (who?.uiNext['profile'] === 1 ? `/profile/${page}` : '/profile');

  return (
    <article class="help-screen" aria-labelledby="help-title">
      <header class="help-head">
        <span class="help-mark" aria-hidden="true">
          <Icon name="circle-help" size={28} />
        </span>
        <div>
          <h1 id="help-title">{t('help.title')}</h1>
          <p>{t('help.lead')}</p>
        </div>
      </header>

      <Topic id="getting-around" icon="command" title={t('help.around.title')}>
        <p>{t('help.around.commandBar')}</p>
        <p>{t('help.around.menu')}</p>
        <p class="help-links">
          <Button size="sm" variant="soft" icon="command" onClick={() => openCommandBar('')}>
            {t('help.around.openCommandBar')}
          </Button>
          <InternalLink href="/profile">{t('help.around.openProfile')}</InternalLink>
        </p>
      </Topic>

      {load.state === 'loading' ? <Skeleton lines={6} /> : null}
      {load.state === 'error' ? <ErrorState title={t('help.loadFailed')} onRetry={retry} /> : null}

      {mail ? <MailboxTopic mail={mail} profilePage={profilePage} /> : null}
      {mail ? <AppsTopic mail={mail} profilePage={profilePage} /> : null}
      {mail && mayMail ? <CalendarTopic profilePage={profilePage} /> : null}

      <Topic id="files" icon="share" title={t('help.files.title')}>
        <p>{t('help.files.body')}</p>
        <p class="help-links">
          <InternalLink href="/share">{t('help.files.link')}</InternalLink>
        </p>
      </Topic>

      {facts ? (
        <Topic id="support" icon="life-buoy" title={t('help.support.title')}>
          <p>{t('help.support.body')}</p>
          <dl class="help-values">
            <CopyRow label={t('help.support.address')} value={facts.support} />
          </dl>
          <p class="help-links">
            <a class="link link-primary" href={`mailto:${facts.support}`}>
              {t('help.support.write')}
            </a>
          </p>
        </Topic>
      ) : null}
    </article>
  );
}
