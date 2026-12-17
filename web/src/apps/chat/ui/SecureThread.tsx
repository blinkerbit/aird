// An Enhanced Secure Chat room: one tab to one tab, keys only in this tab,
// nothing stored on the server. The engine (chat-secret.js) does the work;
// this draws its read model and sends through it.
import { useSignal } from '@preact/signals';
import type { MessageKey } from '@contracts/ui';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { useLongPress } from '@kit/gestures';
import { Menu, MenuButton, type MenuEntry } from '@kit/menu';
import { pointAnchor } from '@kit/popover';
import { EmptyState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { secureEngine, sendSecureTyping, type SecureAttachment, type SecureGif, type SecureMessage, type SecureRoom } from '@lib/legacy/chat/secret';
import type { KlipyItem } from '../data/types';
import { bodyText, toEditable } from '../data/format';
import { Composer, type ComposerTarget, type Draft } from './Composer';
import { composerFor, stageFiles, type ReplyTarget } from './composer-state';
import { useFileDrop } from './composer/drop';
import { LoopGif } from './LoopGif';
import { QUICK_REACTIONS } from './MessageBubble';
import { replyQuote, slideTransform, SwipeReplyHint, useMessageSwipe, withLongPress } from './swipe-reply';
import { richText } from './rich-text';
import { secureAccept, secureClose, secureDecline, secureEnd, secureEndedNotes, secureInvitesLoaded, secureLoaded, secureReady, secureRooms, secureShow, secureStatus, secureTyping } from './secure-state';
import { fullTime, messageTime } from './time';

const STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  sending: 'chat.secure.sending',
  sent: 'chat.msg.sent',
  delivered: 'chat.msg.delivered',
  decrypted: 'chat.msg.delivered',
  seen: 'chat.msg.seen',
};

function engine() {
  const found = secureEngine();
  if (!found) throw new Error(t('chat.secure.unavailable'));
  return found;
}

async function attempt(run: () => Promise<unknown> | void): Promise<void> {
  try {
    await run();
  } catch (error) {
    toast({ message: error instanceof Error ? error.message : t('chat.msg.failed'), tone: 'error' });
  }
}

function stateLine(room: SecureRoom): string {
  if (room.requested) return t('chat.secure.requested', { name: room.peer });
  if (!room.open) return t('chat.secure.waitingFor', { name: room.peer });
  return t('chat.secure.live');
}

function Attachment({ att }: Readonly<{ att: SecureAttachment }>) {
  if (att.pending || !att.url) {
    const pct = att.parts ? Math.round((att.got / att.parts) * 100) : 0;
    return (
      <div class="chat-att-file chat-att-pending">
        <Icon name="file" size={20} />
        <span class="chat-att-file-text">
          <span class="chat-att-name">{att.name}</span>
          <span class="chat-att-size">{t('chat.secure.parts', { got: att.got, total: att.parts, pct })}</span>
          <progress class="progress progress-primary w-full" value={att.got} max={Math.max(1, att.parts)} aria-label={t('chat.secure.receiving', { name: att.name })} />
        </span>
        <Button size="xs" variant="ghost" onClick={() => attempt(() => engine().resumeBundle(att.bid))}>
          {t('chat.secure.continue')}
        </Button>
      </div>
    );
  }
  if (att.mime === 'image/gif') {
    return (
      <span class="chat-att-image chat-att-gif">
        <LoopGif src={att.url} alt={att.name} onOpen={() => window.open(att.url, '_blank', 'noopener')} />
      </span>
    );
  }
  if (att.mime.startsWith('image/')) {
    return (
      <a class="chat-att-image" href={att.url} target="_blank" rel="noopener noreferrer" aria-label={t('chat.msg.viewImage', { name: att.name })}>
        <img src={att.url} alt={att.name} />
      </a>
    );
  }
  return (
    <div class="chat-att-file">
      <Icon name="file" size={20} />
      <span class="chat-att-file-text">
        <span class="chat-att-name">{att.name}</span>
      </span>
      <a class="btn btn-ghost btn-xs" href={att.url} download={att.name}>
        <Icon name="download" size={14} />
        <span class="sr-only">{t('chat.msg.downloadNamed', { name: att.name })}</span>
      </a>
    </div>
  );
}

function secureMenu(room: SecureRoom, m: SecureMessage): MenuEntry[] {
  const key = `secure:${room.roomId}`;
  const text = bodyText(m.text);
  const entries: MenuEntry[] = [
    {
      id: 'reply',
      label: t('chat.msg.reply'),
      icon: 'reply',
      run: () => replyToSecure(room, m),
    },
  ];
  if (text) {
    entries.push({
      id: 'copy',
      label: t('chat.msg.copy'),
      icon: 'copy',
      run: async () => {
        await navigator.clipboard.writeText(text);
        toast({ message: t('chat.msg.copied'), tone: 'success' });
      },
    });
  }
  if (m.mine && text && !m.gif && !m.attachments.length) {
    entries.push({
      id: 'edit',
      label: t('chat.msg.edit'),
      icon: 'pencil',
      run: () => {
        const state = composerFor(key);
        const original = toEditable(m.text);
        state.editing.value = { id: m.id, original };
        state.reply.value = null;
        state.text.value = original;
      },
    });
  }
  if (m.mine && (m.stuck || m.status === 'failed')) {
    entries.push({ id: 'retry', label: t('chat.msg.retry'), icon: 'refresh', run: () => attempt(() => engine().onAction('resend', m.id)) });
  }
  if (m.mine) {
    entries.push(
      { kind: 'separator' },
      {
        id: 'delete',
        label: t('chat.msg.delete'),
        icon: 'trash',
        danger: true,
        run: async () => {
          const ok = await confirmDialog({ title: t('chat.msg.deleteTitle'), body: t('chat.secure.deleteBody'), confirmLabel: t('chat.msg.delete'), danger: true });
          if (ok) await attempt(() => engine().remove(m.id));
        },
      },
    );
  }
  return entries;
}

function secureStatusText(m: SecureMessage, latestMine: boolean): string {
  if (m.status === 'failed') return t('chat.msg.notSent');
  if (m.stuck) return t('chat.secure.stillSending');
  if (latestMine) return t(STATUS_KEYS[m.status] ?? 'chat.msg.sent');
  return '';
}

function SecureGifView({ gif }: Readonly<{ gif: SecureGif }>) {
  return <LoopGif src={gif.u} alt={gif.n || 'GIF'} {...(gif.w ? { width: gif.w } : {})} {...(gif.h ? { height: gif.h } : {})} />;
}

function SecureContent({ m, onJump }: Readonly<{ m: SecureMessage; onJump: (id: string) => void }>) {
  return (
    <div class={`chat-bubble ${m.mine ? 'chat-bubble-mine' : 'chat-bubble-theirs'}`}>
      {m.replyId ? (
        <button type="button" class="chat-quote" onClick={() => onJump(m.replyId)}>
          <span class="chat-quote-text">{m.quote || t('chat.msg.replyTo')}</span>
        </button>
      ) : null}
      {m.gif ? <SecureGifView gif={m.gif} /> : null}
      {m.attachments.length ? (
        <div class="chat-atts">
          {m.attachments.map((att) => (
            <Attachment key={att.bid || att.name} att={att} />
          ))}
        </div>
      ) : null}
      {bodyText(m.text) ? <div class="chat-msg-text">{richText(m.text)}</div> : null}
      {m.edited ? <span class="chat-edited">{t('chat.msg.edited')}</span> : null}
    </div>
  );
}

function SecureReactions({ m }: Readonly<{ m: SecureMessage }>) {
  if (!m.reactions.length) return null;
  const groups = new Map<string, string[]>();
  for (const r of m.reactions) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r.user]);
  return (
    <div class="chat-reactions">
      {[...groups.entries()].map(([emoji, users]) => (
        <button key={emoji} type="button" class="chat-reaction" title={users.join(', ')} onClick={() => void react(m, emoji)} aria-label={t('chat.msg.reactionBy', { emoji, names: users.join(', ') })}>
          <span aria-hidden="true">{emoji}</span> {users.length}
        </button>
      ))}
    </div>
  );
}

function react(m: SecureMessage, emoji: string): Promise<void> {
  return attempt(() => engine().react(m.id, emoji));
}

function SecureMeta({ m, latestMine }: Readonly<{ m: SecureMessage; latestMine: boolean }>) {
  const status = secureStatusText(m, latestMine);
  const failed = m.status === 'failed';
  const iso = new Date(m.at).toISOString();
  return (
    <div class="chat-msg-meta" aria-live="polite">
      <time dateTime={iso} title={fullTime(iso)}>
        {messageTime(iso)}
      </time>
      {status ? <span class={`chat-receipt ${failed ? 'chat-receipt-failed' : ''}`}>{status}</span> : null}
      {m.mine && (failed || m.stuck) ? (
        <Button size="xs" variant="link" onClick={() => attempt(() => engine().onAction('resend', m.id))}>
          {t('chat.msg.retry')}
        </Button>
      ) : null}
    </div>
  );
}

function replyToSecure(room: SecureRoom, m: SecureMessage): void {
  composerFor(`secure:${room.roomId}`).reply.value = { id: m.id, quote: replyQuote(m.text) };
}

function SecureBubble({ room, m, latestMine, onJump }: Readonly<{ room: SecureRoom; m: SecureMessage; latestMine: boolean; onJump: (id: string) => void }>) {
  const menuAt = useSignal<{ x: number; y: number } | null>(null);
  const swipe = useMessageSwipe(() => replyToSecure(room, m), true);
  const longPress = useLongPress<HTMLDivElement>((point) => {
    menuAt.value = point;
  });
  const entries = secureMenu(room, m);
  return (
    <div
      class={`chat-msg ${m.mine ? 'chat-msg-mine' : 'chat-msg-theirs'} chat-msg-first chat-msg-last ${m.status === 'failed' ? 'chat-msg-failed' : ''}`}
      data-msg-id={m.id}
      tabIndex={-1}
      {...withLongPress(swipe.handlers, longPress)}
    >
      <SwipeReplyHint swipe={swipe.swipe} />
      <div class="chat-msg-slide" style={swipe.swipe.offset ? { transform: slideTransform(swipe.swipe.offset) } : undefined}>
        <div class="chat-swipe-pad" aria-hidden="true" />
        <div class="chat-msg-stack">
          <SecureContent m={m} onJump={onJump} />
          <SecureReactions m={m} />
          <SecureMeta m={m} latestMine={latestMine} />
        </div>
        <div class="chat-msg-tools" role="toolbar" aria-label={t('chat.msg.actions')}>
        {QUICK_REACTIONS.map((emoji) => (
          <button key={emoji} type="button" class="chat-quick-react" aria-label={t('chat.msg.reactWith', { emoji })} onClick={() => void react(m, emoji)}>
            {emoji}
          </button>
        ))}
        <MenuButton entries={entries} label={t('chat.msg.more')} icon="more" variant="ghost" size="xs" />
        </div>
      </div>
      <Menu anchor={menuAt.value ? pointAnchor(menuAt.value.x, menuAt.value.y) : null} open={menuAt.value !== null} onClose={() => (menuAt.value = null)} entries={entries} label={t('chat.msg.actions')} />
    </div>
  );
}

function secureTarget(room: SecureRoom): ComposerTarget {
  const reply = (r: ReplyTarget | null) => (r ? { id: r.id, quote: r.quote } : null);
  return {
    key: `secure:${room.roomId}`,
    label: t('chat.secure.placeholder', { name: room.peer }),
    convId: null,
    group: null,
    restoreText: true,
    send: async (draft: Draft) => {
      if (draft.paths.length) throw new Error(t('chat.secure.noPaths'));
      await engine().sendMessage({ text: draft.body, files: [...draft.files], reply: reply(draft.reply) });
    },
    sendGif: async (item: KlipyItem, r: ReplyTarget | null) => {
      await engine().sendGif({ ...item }, reply(r));
    },
    edit: async (id: string, body: string) => {
      await engine().edit(id, body);
    },
    typing: () => sendSecureTyping(room.roomId),
  };
}

function Banner({ room }: Readonly<{ room: SecureRoom }>) {
  return (
    <div class="chat-banner chat-banner-secure" role="note">
      <Icon name="shield" size={16} />
      <p>
        {t('chat.secure.banner')} {room.rtcLink ? t('chat.secure.direct') : t('chat.secure.relay')} {t('chat.secure.stall')}
      </p>
    </div>
  );
}

/** A link to an invite may open before the server has sent this tab its waiting invites. */
const INVITE_WAIT_MS = 6000;

/** Loading, ended (and why), or Secure Chat unavailable in this browser. */
function NoRoom({ roomId, section }: Readonly<{ roomId: string; section: { current: HTMLElement | null } }>) {
  const waited = useSignal(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      waited.value = true;
    }, INVITE_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const note = secureEndedNotes.value.get(roomId) ?? '';
  const stillLoading = !secureReady.value || (secureLoaded.value && !note && !secureInvitesLoaded.value && !waited.value);
  if (stillLoading) {
    return (
      <section ref={section} class="chat-thread chat-thread-empty" aria-busy="true">
        <Spinner label={t('chat.thread.loading')} />
      </section>
    );
  }
  const works = secureLoaded.value;
  return (
    <section ref={section} class="chat-thread chat-thread-empty">
      <EmptyState
        icon="lock"
        title={works ? t('chat.secure.gone') : t('chat.secure.unavailable')}
        body={works ? note || t('chat.secure.goneBody') : ''}
        action={
          <Button variant="soft" onClick={() => navigate('/chat')}>
            {t('chat.secure.backToList')}
          </Button>
        }
      />
    </section>
  );
}

export function SecureThread({ roomId }: Readonly<{ roomId: string }>) {
  const room = secureRooms.value.find((r) => r.roomId === roomId) ?? null;
  const narrow = useBreakpoint() !== 'desktop';
  const scroller = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const key = `secure:${roomId}`;
  const dragging = useFileDrop(section, (files) => stageFiles(key, files));
  const target = useMemo(() => (room ? secureTarget(room) : null), [room?.roomId, room?.peer]);
  const count = room?.messages.length ?? 0;

  useEffect(() => {
    void secureShow(roomId);
    return () => secureClose();
  }, [roomId]);

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count]);

  if (!room) return <NoRoom roomId={roomId} section={section} />;
  const typing = secureTyping.value;
  const typingNow = typing && typing.roomId === roomId && typing.until > Date.now() ? typing.from : '';
  const latestMine = [...room.messages].reverse().find((m) => m.mine)?.id ?? '';
  const end = async (): Promise<void> => {
    const ok = await confirmDialog({ title: t('chat.secure.endTitle'), body: t('chat.secure.endBody'), confirmLabel: t('chat.secure.end'), danger: true });
    if (!ok) return;
    await secureEnd(roomId);
    navigate('/chat');
  };
  const jump = (id: string): void => {
    const el = scroller.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
    el?.scrollIntoView({ block: 'center' });
    el?.focus({ preventScroll: true });
  };
  return (
    <section ref={section} class="chat-thread chat-thread-secure" aria-label={t('chat.secure.with', { name: room.peer })}>
      <header class="chat-thread-head">
        {narrow ? <IconButton icon="arrow-left" label={t('chat.thread.back')} variant="ghost" size="sm" onClick={() => navigate('/chat')} /> : null}
        <span class="chat-secure-avatar" aria-hidden="true">
          <Icon name="lock" size={18} />
        </span>
        <span class="chat-thread-names">
          <span class="chat-thread-title">
            {room.peer} <Icon name="clock" size={14} label={t('chat.secure.short')} />
          </span>
          <span class="chat-thread-sub" aria-live="polite">
            {typingNow ? t('chat.thread.typingOne', { name: typingNow }) : secureStatus.value || stateLine(room)}
          </span>
        </span>
        <div class="chat-thread-tools">
          {room.requested ? (
            <Button size="sm" variant="ghost" onClick={() => secureDecline(roomId).then(() => navigate('/chat'))}>
              {t('chat.thread.decline')}
            </Button>
          ) : (
            <Button size="sm" variant="danger" icon="x" onClick={end}>
              {t('chat.secure.end')}
            </Button>
          )}
        </div>
      </header>
      {room.requested ? (
        <div class="chat-banner" role="region" aria-label={t('chat.secure.requestLabel')}>
          <p>{t('chat.secure.requested', { name: room.peer })}</p>
          <div class="chat-banner-actions">
            <Button variant="ghost" size="sm" onClick={() => secureDecline(roomId).then(() => navigate('/chat'))}>
              {t('chat.thread.decline')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => secureAccept(roomId)}>
              {t('chat.thread.accept')}
            </Button>
          </div>
        </div>
      ) : (
        <Banner room={room} />
      )}
      <div ref={scroller} class="chat-messages" role="log" aria-label={t('chat.thread.messages')} aria-live="polite" aria-relevant="additions">
        {room.messages.length ? (
          room.messages.map((m) => <SecureBubble key={m.id} room={room} m={m} latestMine={m.id === latestMine} onJump={jump} />)
        ) : (
          <EmptyState icon="lock" title={t('chat.secure.empty')} />
        )}
      </div>
      {dragging.value ? (
        <div class="chat-drop" aria-hidden="true">
          {t('chat.composer.dropHere')}
        </div>
      ) : null}
      {room.open && target ? <Composer target={target} /> : null}
    </section>
  );
}
