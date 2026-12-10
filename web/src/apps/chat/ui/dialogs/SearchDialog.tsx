// Search the messages of every chat. Chat text is end-to-end encrypted, so the
// server can search only messages that aren't (older or plain ones, file
// names); messages already opened in this browser are searched here too, and
// the dialog says so. Arrow keys move through the results; Enter opens one.
import type { JSX } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { describedBy, FieldFrame } from '@kit/field';
import { Icon } from '@kit/icons';
import { moveActive, OptionList, optionId, type OptionSection } from '@kit/options';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { isEncrypted, textOf } from '../../data/decrypt';
import { bodyText } from '../../data/format';
import { conversation, loadedThreads, memberName } from '../../data/store';
import type { Message, SearchResult } from '../../data/types';
import { listTime } from '../time';
import type { ChatSearchHit, DialogBaseProps } from './base';
import { conversationPerson, errorText, nameOf, personOf, useChatList, whoAmI } from './shared';

/** The server needs at least 2 characters. */
export const MIN_CHARS = 2;
const DEBOUNCE_MS = 250;
const LOCAL_LIMIT = 30;
const BEFORE = 30;
const AFTER = 70;

interface ServerState {
  readonly query: string;
  readonly status: 'idle' | 'loading' | 'done' | 'error';
  readonly results: readonly SearchResult[];
  readonly error: string;
}

const IDLE: ServerState = { query: '', status: 'idle', results: [], error: '' };

function useServerSearch(query: string, attempt: number): ServerState {
  const [state, setState] = useState<ServerState>(IDLE);
  useEffect(() => {
    if (query.length < MIN_CHARS) {
      setState(IDLE);
      return;
    }
    const controller = new AbortController();
    setState((now) => ({ ...now, status: 'loading' }));
    const timer = setTimeout(() => {
      chatApi.search(query, controller.signal).then(
        (data) => {
          if (!controller.signal.aborted) setState({ query, status: 'done', results: data.results, error: '' });
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setState({ query, status: 'error', results: [], error: errorText(error) });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, attempt]);
  return state;
}

/** A piece of the text around the match. */
export function excerpt(text: string, at: number, length: number): string {
  const start = Math.max(0, at - BEFORE);
  const end = Math.min(text.length, at + length + AFTER);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function localMatch(m: Message, needle: string): SearchResult | null {
  if (!isEncrypted(m)) return null;
  const shown = textOf(m);
  if (shown.state !== 'ok') return null;
  const text = bodyText(shown.body);
  const at = text.toLocaleLowerCase().indexOf(needle);
  return at < 0 ? null : { ...m, snippet: excerpt(text, at, needle.length) };
}

/** Encrypted messages already decrypted in this browser that contain the text, newest first. */
export function searchLoaded(query: string): SearchResult[] {
  const needle = query.toLocaleLowerCase();
  if (needle.length < MIN_CHARS) return [];
  const hits: SearchResult[] = [];
  for (const m of loadedThreads().flatMap((loaded) => loaded.messages.value)) {
    const hit = localMatch(m, needle);
    if (hit) hits.push(hit);
  }
  hits.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return hits.slice(0, LOCAL_LIMIT);
}

function HitView({ hit }: Readonly<{ hit: SearchResult }>): JSX.Element {
  const c = conversation(hit.conversation_id);
  const sender = hit.sender_username === whoAmI() ? t('chat.dialog.you') : memberName(c, hit.sender_username);
  return (
    <>
      <Avatar person={c ? conversationPerson(c) : personOf(hit.sender_username)} size={32} label="" />
      <span class="chat-hit">
        <span class="chat-hit-head">
          <span class="chat-hit-sender">{sender}</span>
          <span class="chat-hit-chat">{c ? nameOf(c) : t('chat.dialog.unknownChat')}</span>
          <time class="chat-hit-time" dateTime={hit.created_at}>
            {listTime(hit.created_at)}
          </time>
        </span>
        <span class="chat-hit-snippet">{hit.snippet || bodyText(hit.body) || t('chat.dialog.noText')}</span>
      </span>
    </>
  );
}

function statusLine(query: string, server: ServerState, total: number, retry: () => void): JSX.Element {
  if (query.length < MIN_CHARS) return <div class="kit-picker-empty">{t('chat.dialog.searchMin', { count: MIN_CHARS })}</div>;
  if (server.status === 'error') {
    return (
      <div class="kit-picker-empty text-fg-error" role="alert">
        {server.error}{' '}
        <Button variant="link" size="xs" onClick={retry}>
          {t('core.action.retry')}
        </Button>
      </div>
    );
  }
  if (server.status === 'loading' && !total) return <div class="kit-picker-empty">{t('core.state.searching')}</div>;
  if (!total) return <div class="kit-picker-empty">{t('chat.dialog.searchNone')}</div>;
  return <></>;
}

export default function SearchDialog({ open, onDone, onClosed }: Readonly<DialogBaseProps<ChatSearchHit | null>>): JSX.Element {
  // Chat names for the results, on pages that haven't loaded the list.
  useChatList();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const inputId = useId();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const query = text.trim();
  const server = useServerSearch(query, attempt);
  const local = useMemo(() => searchLoaded(query), [query]);

  const sections = useMemo((): OptionSection<SearchResult>[] => {
    const seen = new Set(local.map((hit) => hit.id));
    const fromServer = server.query === query ? server.results.filter((hit) => !seen.has(hit.id)) : [];
    return [
      { key: 'local', heading: local.length ? t('chat.dialog.searchHere') : null, items: local },
      { key: 'server', heading: local.length && fromServer.length ? t('chat.dialog.searchServer') : null, items: fromServer },
    ];
  }, [local, server, query]);
  const items = sections.flatMap((section) => section.items);

  // Back to the first result when the results change (before the next key press).
  useLayoutEffect(() => setActive(0), [query, items.length]);

  const pick = (hit: SearchResult): void => onDone({ conversationId: hit.conversation_id, messageId: hit.id });

  const onKeyDown = (event: KeyboardEvent): void => {
    const moved = moveActive(event.key, active, items.length);
    if (moved !== null) {
      event.preventDefault();
      setActive(moved);
      return;
    }
    const hit = items[active];
    if (event.key === 'Enter' && hit) {
      event.preventDefault();
      pick(hit);
    } else if (event.key === 'Escape' && text) {
      // First Escape clears the box; the next one closes the dialog.
      event.preventDefault();
      event.stopPropagation();
      setText('');
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => onDone(null)}
      onClosed={onClosed}
      title={t('chat.dialog.searchTitle')}
      variant="sheet"
      size="lg"
      initialFocus="input"
      class="chat-search"
    >
      <FieldFrame id={inputId} label={t('chat.dialog.searchLabel')} hideLabel hint={t('chat.dialog.searchNote')}>
        <div class="input kit-input w-full">
          <Icon name="search" size={16} class="opacity-60" />
          <input
            ref={input}
            id={inputId}
            type="text"
            role="combobox"
            autoComplete="off"
            spellcheck={false}
            class="grow"
            placeholder={t('chat.dialog.searchPlaceholder')}
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-describedby={describedBy(inputId, t('chat.dialog.searchNote'))}
            aria-activedescendant={items[active] ? optionId(listId, active) : undefined}
            value={text}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          {server.status === 'loading' ? <span class="loading loading-spinner loading-xs opacity-60" aria-hidden="true" /> : null}
        </div>
      </FieldFrame>
      <OptionList
        id={listId}
        label={t('chat.dialog.searchResults')}
        sections={sections}
        active={active}
        itemKey={(hit) => hit.id}
        render={(hit) => <HitView hit={hit} />}
        onActive={setActive}
        onPick={pick}
        busy={server.status === 'loading'}
        status={statusLine(query, server, items.length, () => setAttempt((n) => n + 1))}
        class="chat-search-list"
      />
    </Dialog>
  );
}
