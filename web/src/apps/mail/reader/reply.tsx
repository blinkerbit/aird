// Replying from the reader. Under the conversation: Reply, Reply all and
// Forward, or a quick reply box that opens the composer. With docked replies
// on (tablets and desktops), a reply opens right there under the messages,
// not in place of them: it is the same Composer, mounted in the reader.
import { useEffect, useRef } from 'preact/hooks';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { breakpoint } from '@kit/layout';
import { reducedMotion } from '@kit/motion';
import { getSetting, t } from '@shell';
import type { MailboxSet } from '../data/mailboxes';
import { useMailAccounts } from '../data/accounts';
import { composeValue, readCompose, type ComposeMode } from '../state/compose-route';
import { go, type MailRoute } from '../state/route';
import { openComposer } from '../state/windows';
import { ComposerSlot as Composer } from '../compose/Slot';

const DOCKABLE: ReadonlySet<ComposeMode> = new Set(['reply', 'replyAll', 'forward']);

/**
 * Whether the open composer is a reply docked in the reader (MailScreen then
 * keeps the reader, and the reader shows the composer under the messages).
 */
export function dockedReply(route: MailRoute): boolean {
  if (!route.compose || !route.email || route.solo) return false;
  if (getSetting<boolean>('mail.reply_docked') === false || getSetting<string>('mail.compose_window') === 'full') return false;
  if (breakpoint().value === 'phone') return false;
  const target = readCompose(route.compose);
  return !!target && DOCKABLE.has(target.mode);
}

/** Whether the composer takes the reading pane: one is open, and it isn't a reply docked in the reader. */
export function composerInPane(route: MailRoute): boolean {
  return !!route.compose && !dockedReply(route);
}

/** Open the composer for a reply or forward, the way the settings ask. */
export function replyTo(route: MailRoute, mode: ComposeMode, account: string, emailId: string): void {
  openComposer(composeValue({ mode, account, emailId }), route);
}

interface ReplyAreaProps {
  readonly route: MailRoute;
  readonly account: string;
  /** The newest message, which replies answer. */
  readonly emailId: string;
  /** Who a reply goes to, for the quick reply box. */
  readonly name: string;
  readonly sets: ReadonlyMap<string, MailboxSet>;
}

function DockedComposer({ route, sets }: Readonly<{ route: MailRoute; sets: ReadonlyMap<string, MailboxSet> }>) {
  const { accounts } = useMailAccounts();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, [route.compose]);
  return (
    <div ref={box} class="mail-reader-docked">
      <Composer key={route.compose} route={route} accounts={accounts} sets={sets} onClose={() => go(route, { compose: null })} />
    </div>
  );
}

/** What goes under the conversation: the docked reply, the quick reply box, or the reply buttons. */
export function ReplyArea({ route, account, emailId, name, sets }: Readonly<ReplyAreaProps>) {
  if (dockedReply(route)) return <DockedComposer route={route} sets={sets} />;
  const quick = getSetting<boolean>('mail.quick_reply') !== false;
  const open = (mode: ComposeMode) => replyTo(route, mode, account, emailId);
  return (
    <div class={quick ? 'mail-reader-reply mail-reader-reply-quick' : 'mail-reader-reply'}>
      {quick ? (
        <button type="button" class="mail-quick-reply" onClick={() => open('reply')}>
          <Icon name="reply" size={16} />
          <span>{t('mail.reader.quickReply', { name })}</span>
        </button>
      ) : (
        <Button variant="secondary" icon="reply" onClick={() => open('reply')}>
          {t('mail.action.reply')}
        </Button>
      )}
      <Button variant="secondary" icon="reply-all" onClick={() => open('replyAll')}>
        {t('mail.action.replyAll')}
      </Button>
      <Button variant="secondary" icon="forward" onClick={() => open('forward')}>
        {t('mail.action.forward')}
      </Button>
    </div>
  );
}
