// The messages of one conversation, oldest first: day separators, bubbles
// grouped by sender, my sends still on their way, older pages on scroll,
// "jump to latest", jumping to a message, select mode and read receipts. In a
// long chat an @ button with a count steps through the messages that mention
// me that I haven't seen yet, oldest first (as WhatsApp does).
import { signal, useSignal, useSignalEffect, type Signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { reducedMotion } from '@kit/motion';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { chatApi } from '../data/api';
import { textOf, texts } from '../data/decrypt';
import { bodyText } from '../data/format';
import { sendRead } from '../data/send';
import { dropMessage, loadOlder, me, viewedIds, type LocalSend, type Thread } from '../data/store';
import type { Conversation, Message, Receipt } from '../data/types';
import { reportDeleted } from '../data/uses';
import { openForward } from './dialogs/host';
import { LocalBubble, MessageBubble, mentionsMe } from './MessageBubble';
import { forgetSelectedMessages, selectMessages } from './message-actions';
import { closeInTime, dayKey, dayLabel } from './time';

/** Select mode: which messages are ticked, in which conversation. */
export const selectMode = signal<{ readonly convId: string; readonly ids: ReadonlySet<string> } | null>(null);

const NEAR_BOTTOM_PX = 120;
const MAX_JUMP_PAGES = 10;

type Item =
  | { readonly kind: 'day'; readonly key: string; readonly label: string }
  | { readonly kind: 'msg'; readonly key: string; readonly m: Message; readonly first: boolean; readonly last: boolean }
  | { readonly kind: 'local'; readonly key: string; readonly l: LocalSend };

function buildItems(messages: readonly Message[], local: readonly LocalSend[]): Item[] {
  const items: Item[] = [];
  const today = t('chat.thread.today');
  const yesterday = t('chat.thread.yesterday');
  let day = '';
  messages.forEach((m, index) => {
    const key = dayKey(m.created_at);
    if (key !== day) {
      day = key;
      items.push({ kind: 'day', key: `d:${key}`, label: dayLabel(m.created_at, today, yesterday) });
    }
    const prev = messages[index - 1];
    const next = messages[index + 1];
    const system = (x: Message | undefined) => x?.msg_type === 'missed' || x?.msg_type === 'call';
    const first = !prev || prev.sender_username !== m.sender_username || !closeInTime(prev.created_at, m.created_at) || dayKey(prev.created_at) !== key || system(prev);
    const last = !next || next.sender_username !== m.sender_username || !closeInTime(m.created_at, next.created_at) || dayKey(next.created_at) !== key || system(next);
    items.push({ kind: 'msg', key: m.id, m, first, last });
  });
  for (const l of local) items.push({ kind: 'local', key: l.id, l });
  return items;
}

/** "Seen", "Delivered" or "Sent" for my newest message; groups say how many have seen it. */
function receiptLabel(c: Conversation, messages: readonly Message[], receipts: readonly Receipt[], mine: Message): string {
  const position = new Map(messages.map((m, index) => [m.id, index]));
  const at = position.get(mine.id) ?? -1;
  const covers = (id: string | undefined) => (id ? (position.get(id) ?? -1) >= at : false);
  const others = receipts.filter((r) => r.username !== me.value);
  const seen = others.filter((r) => covers(r.last_read_id));
  if (c.kind === 'group') {
    if (seen.length) return t('chat.msg.seenBy', { count: seen.length });
    return others.some((r) => covers(r.last_delivered_id)) ? t('chat.msg.delivered') : t('chat.msg.sent');
  }
  if (seen.length) return t('chat.msg.seen');
  return others.some((r) => covers(r.last_delivered_id)) ? t('chat.msg.delivered') : t('chat.msg.sent');
}

function SelectBar({ c, data }: Readonly<{ c: Conversation; data: Thread }>) {
  const mode = selectMode.value;
  if (!mode || mode.convId !== c.id) return null;
  const ids = [...mode.ids];
  const chosen = data.messages.value.filter((m) => mode.ids.has(m.id));
  const copy = async (): Promise<void> => {
    const text = chosen.map((m) => bodyText(textOf(m).body)).filter(Boolean).join('\n\n');
    await navigator.clipboard.writeText(text);
    toast({ message: t('chat.msg.copied'), tone: 'success' });
  };
  const remove = async (): Promise<void> => {
    const ok = await confirmDialog({ title: t('chat.msg.deleteMany', { count: ids.length }), body: t('chat.msg.deleteBody'), confirmLabel: t('chat.msg.delete'), danger: true });
    if (!ok) return;
    for (const id of ids) {
      await chatApi.remove(c.id, id);
      dropMessage(c.id, id);
      void reportDeleted(c.id, id);
    }
    selectMode.value = null;
  };
  return (
    <div class="chat-selectbar" role="toolbar" aria-label={t('chat.thread.selectLabel')}>
      <span aria-live="polite">{t('chat.thread.selected', { count: ids.length })}</span>
      <div class="chat-selectbar-actions">
        <Button size="sm" variant="ghost" icon="copy" disabled={!ids.length} onClick={copy}>
          {t('chat.msg.copy')}
        </Button>
        <Button size="sm" variant="ghost" icon="forward" disabled={!ids.length} onClick={() => openForward(c.id, ids).then(() => (selectMode.value = null))}>
          {t('chat.msg.forward')}
        </Button>
        <Button size="sm" variant="danger" icon="trash" disabled={!ids.length} onClick={remove}>
          {t('chat.msg.delete')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => (selectMode.value = null)}>
          {t('chat.thread.done')}
        </Button>
      </div>
    </div>
  );
}

/** A mention counts as seen once most of it has been on screen. */
const SEEN_RATIO = 0.6;

/**
 * Where "not seen yet" starts: the first unread message when the chat
 * opened (or, with none unread, anything newer than the newest then).
 */
interface Since {
  readonly at: string;
  readonly inclusive: boolean;
}

function sinceAtOpen(messages: readonly Message[], unread: number): Since | null {
  if (!messages.length) return null;
  const first = unread > 0 ? messages[Math.max(0, messages.length - unread)] : undefined;
  if (first) return { at: first.created_at, inclusive: true };
  return { at: messages[messages.length - 1]?.created_at ?? '', inclusive: false };
}

function after(m: Message, since: Since): boolean {
  return since.inclusive ? m.created_at >= since.at : m.created_at > since.at;
}

/** The messages that mention me, unseen, oldest first; and what marks one seen. */
export function pendingMentions(messages: readonly Message[], since: Since | null, seen: ReadonlySet<string>, mine: string): Message[] {
  if (!since || !mine) return [];
  return messages.filter((m) => mentionsMe(m, mine) && after(m, since) && !seen.has(m.id));
}

function useMentionJumps(c: Conversation, data: Thread, scroller: { readonly current: HTMLDivElement | null }, jump: Signal<string>) {
  const unreadAtOpen = useRef(c.unread);
  const since = useRef<Since | null>(null);
  const seen = useSignal<ReadonlySet<string>>(new Set());
  const messages = data.messages.value;
  since.current ??= sinceAtOpen(messages, unreadAtOpen.current);
  const pending = pendingMentions(messages, since.current, seen.value, me.value);
  const markSeen = (ids: readonly string[]): void => {
    const fresh = ids.filter((id) => !seen.peek().has(id));
    if (fresh.length) seen.value = new Set([...seen.peek(), ...fresh]);
  };
  // Seen once on screen.
  const pendingKey = pending.map((m) => m.id).join(' ');
  useEffect(() => {
    const root = scroller.current;
    if (!root || !pendingKey || typeof IntersectionObserver === 'undefined') return undefined;
    const watcher = new IntersectionObserver(
      (entries) => {
        const shown = entries.filter((entry) => entry.isIntersecting && entry.intersectionRatio >= SEEN_RATIO).map((entry) => (entry.target as HTMLElement).dataset['msgId'] ?? '');
        markSeen(shown.filter(Boolean));
      },
      { root, threshold: [SEEN_RATIO] },
    );
    for (const id of pendingKey.split(' ')) {
      const el = root.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
      if (el) watcher.observe(el);
    }
    return () => watcher.disconnect();
  }, [pendingKey, data.id]);
  const next = (): void => {
    const first = pending[0];
    if (!first) return;
    markSeen([first.id]);
    jump.value = first.id;
  };
  return { count: pending.length, next };
}

export function MessageList({ c, data, jump }: Readonly<{ c: Conversation; data: Thread; jump: Signal<string> }>) {
  const scroller = useRef<HTMLDivElement>(null);
  const topSentinel = useRef<HTMLDivElement>(null);
  const atBottom = useSignal(true);
  const unseen = useSignal(0);
  const highlight = useSignal('');
  const messages = data.messages.value;
  const local = data.local.value;
  const items = buildItems(messages, local);
  const lastCount = useRef(0);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const myLast = [...messages].reverse().find((m) => m.sender_username === me.value);
  const newest = messages[messages.length - 1];
  const mentions = useMentionJumps(c, data, scroller, jump);

  // Keep the view pinned to the bottom when new messages come in, or count them.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (anchor.current) {
      // Older messages were added on top: keep what was on screen in place.
      el.scrollTop = el.scrollHeight - anchor.current.height + anchor.current.top;
      anchor.current = null;
    } else if (atBottom.value || lastCount.current === 0) {
      el.scrollTop = el.scrollHeight;
    } else if (messages.length > lastCount.current) {
      unseen.value += messages.length - lastCount.current;
    }
    lastCount.current = messages.length;
  }, [messages.length, local.length]);

  // Stay at the bottom while things change size: the composer growing (a table, the format
  // bar), a message decrypting or a picture loading.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const pin = new ResizeObserver(() => {
      if (atBottom.peek()) el.scrollTop = el.scrollHeight;
    });
    pin.observe(el);
    for (const child of el.children) pin.observe(child);
    const added = new MutationObserver((changes) => {
      for (const change of changes) for (const node of change.addedNodes) if (node instanceof Element) pin.observe(node);
    });
    added.observe(el, { childList: true });
    return () => {
      pin.disconnect();
      added.disconnect();
    };
  }, [data.id]);

  // Older pages when the top comes into view.
  useEffect(() => {
    const el = topSentinel.current;
    const root = scroller.current;
    if (!el || !root) return undefined;
    const watcher = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting) || !data.hasOlder.value || data.loadingOlder.value) return;
      anchor.current = { height: root.scrollHeight, top: root.scrollTop };
      void loadOlder(data.id);
    }, { root, rootMargin: '200px 0px 0px 0px' });
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [data.id]);

  // Read receipts: the newest message from someone else, once it shows (decrypted).
  useSignalEffect(() => {
    const list = data.messages.value;
    const shown = texts.value;
    if (!atBottom.value || document.visibilityState !== 'visible' || !viewedIds().includes(data.id)) return;
    const theirs = [...list].reverse().find((m) => m.sender_username !== me.value);
    if (!theirs) return;
    const state = textOf(theirs, shown).state;
    if (state === 'waiting' || state === 'failed') return;
    sendRead(data.id, theirs.id, state === 'ok');
  });

  // Ticked messages are the selection (the command bar offers their actions); leaving select mode clears it.
  useSignalEffect(() => {
    const mode = selectMode.value;
    if (mode?.convId !== c.id) {
      forgetSelectedMessages(c.id);
      return;
    }
    selectMessages(c, data.messages.peek().filter((m) => mode.ids.has(m.id)));
  });

  // Jump to a message (a reply's quote, a pin, a search hit), loading older pages if needed.
  useSignalEffect(() => {
    const target = jump.value;
    if (!target) return;
    void (async () => {
      // peek(): only a new jump request re-runs this, not the pages it loads.
      for (let page = 0; page < MAX_JUMP_PAGES && !data.messages.peek().some((m) => m.id === target) && data.hasOlder.peek(); page += 1) {
        await loadOlder(data.id);
      }
      const el = scroller.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(target)}"]`);
      if (!el) {
        toast({ message: t('chat.thread.notFound'), tone: 'warning' });
      } else {
        el.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
        el.focus({ preventScroll: true });
        highlight.value = target;
        setTimeout(() => {
          if (highlight.peek() === target) highlight.value = '';
        }, 2000);
      }
      jump.value = '';
    })();
  });

  const onScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (bottom !== atBottom.value) atBottom.value = bottom;
    if (bottom) unseen.value = 0;
  };

  const toLatest = (): void => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    unseen.value = 0;
  };

  return (
    <div class="chat-messages-wrap">
      <SelectBar c={c} data={data} />
      <div ref={scroller} class="chat-messages" onScroll={onScroll} role="log" aria-label={t('chat.thread.messages')} aria-live="polite" aria-relevant="additions">
        <div ref={topSentinel} class="chat-older">
          {data.loadingOlder.value ? <Spinner size="sm" label={t('chat.thread.loadingOlder')} /> : null}
          {!data.hasOlder.value && messages.length ? <p class="chat-start">{t('chat.thread.start')}</p> : null}
          {messages.length || local.length ? null : <p class="chat-start chat-empty-thread">{t('chat.thread.empty')}</p>}
        </div>
        {items.map((item) => {
          if (item.kind === 'day') {
            return (
              <div key={item.key} class="chat-day" role="separator">
                <span>{item.label}</span>
              </div>
            );
          }
          if (item.kind === 'local') return <LocalBubble key={item.key} l={item.l} c={c} />;
          const receipt = myLast && item.m.id === myLast.id && newest?.id === myLast.id ? receiptLabel(c, messages, data.receipts.value, myLast) : '';
          return (
            <MessageBubble
              key={item.key}
              m={item.m}
              c={c}
              data={data}
              first={item.first}
              last={item.last}
              receipt={receipt}
              highlighted={highlight.value === item.m.id}
              onJump={(id) => (jump.value = id)}
            />
          );
        })}
      </div>
      {mentions.count || !atBottom.value ? (
        <div class="chat-jumps">
          {mentions.count ? (
            <Button class="chat-mentions-jump" size="sm" variant="secondary" icon="at-sign" onClick={mentions.next} aria-label={t('chat.thread.mentionsJump', { count: mentions.count })} title={t('chat.thread.mentionsJump', { count: mentions.count })}>
              {mentions.count}
            </Button>
          ) : null}
          {!atBottom.value ? (
            <Button class="chat-latest" size="sm" variant="primary" icon="chevron-down" onClick={toLatest}>
              {unseen.value ? t('chat.thread.newMessages', { count: unseen.value }) : t('chat.thread.latest')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
