// The bar of drafts put aside ("continue draft"), and what a popped-out
// window shows once its message is sent or closed: a short note, then the
// window closes itself (after Undo has had its time).
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { getSetting, navigate, t } from '@shell';
import { draftValue } from '../state/compose-route';
import type { MailRoute } from '../state/route';
import { minimised, openComposer, soloOutcome, unminimise } from '../state/windows';

/** Drafts put aside with Minimise; one press continues one. */
export function DraftBar({ route }: Readonly<{ route: MailRoute }>) {
  const list = minimised.value;
  if (!list.length) return null;
  return (
    <section class="mail-draft-bar" aria-label={t('mail.window.bar')}>
      {list.map((item) => {
        const title = item.subject || t('mail.compose.newTitle');
        return (
          <div key={`${item.account}\n${item.id}`} class="mail-draft-chip">
            <button type="button" class="mail-draft-open" title={item.to ? t('mail.window.draftTo', { to: item.to }) : undefined} onClick={() => openComposer(draftValue(item.account, item.id), route)}>
              <Icon name="square-pen" size={16} />
              <span class="mail-draft-title">{title}</span>
              <span class="sr-only">{t('mail.window.continue')}</span>
            </button>
            <IconButton icon="x" size="xs" variant="ghost" label={t('mail.window.forget', { subject: title })} onClick={() => unminimise(item.account, item.id)} />
          </div>
        );
      })}
    </section>
  );
}

const OUTCOME = { sent: 'mail.window.sent', scheduled: 'mail.window.scheduled', saved: 'mail.window.saved', discarded: 'mail.window.discarded' } as const;

/** A popped-out window with nothing left open: say so, then close it once Undo has had its time. */
export function SoloDone() {
  const [refused, setRefused] = useState(false);
  const outcome = soloOutcome.value;
  const closeWindow = () => {
    globalThis.close();
    // Browsers keep a window open that the page didn't open itself.
    setTimeout(() => setRefused(!globalThis.closed), 400);
  };
  useEffect(() => {
    const seconds = Math.max(Number(getSetting<number>('mail.undo_send')) || 0, 6) + 3;
    const timer = setTimeout(closeWindow, seconds * 1000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div class="mail-solo-done" role="status">
      <Icon name="circle-check" size={32} />
      <p class="mail-solo-done-title">{t(outcome ? OUTCOME[outcome] : 'mail.window.done')}</p>
      <p class="text-fg-muted">{refused ? t('mail.window.cantClose') : t('mail.window.closing')}</p>
      <div class="flex flex-wrap justify-center gap-2">
        {refused ? (
          <Button variant="primary" icon="inbox" onClick={() => navigate('/mail')}>
            {t('mail.window.toMail')}
          </Button>
        ) : (
          <Button variant="primary" icon="x" onClick={closeWindow}>
            {t('mail.window.close')}
          </Button>
        )}
      </div>
    </div>
  );
}
