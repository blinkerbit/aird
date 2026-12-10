// A group's people in its details: who is in, who is still invited, who is
// online; adding someone (only people I already chat with, as the server
// requires) and removing someone (anyone may, as on the old page).
import type { JSX } from 'preact';
import { useId, useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { Avatar } from '@kit/avatar';
import { IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Picker } from '@kit/picker';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { conversation, conversations, patchConversation } from '../../data/store';
import type { Conversation, Member } from '../../data/types';
import { errorText, personHit, personOf, PersonHitView, presenceOf, useBusy, whoAmI } from './shared';

/** The server's limit, me included. */
export const MAX_MEMBERS = 32;

/** My accepted direct chats' people, minus those already in the group. */
function contactsProvider(skip: () => ReadonlySet<string>): SearchProvider {
  return {
    id: 'chat.contacts',
    section: 'chat',
    label: 'chat.dialog.contacts',
    search: (_query, text, { limit }) => {
      const needle = text.trim().toLocaleLowerCase();
      const hidden = skip();
      const hits = conversations.value
        .filter((c) => c.kind === 'dm' && !c.request && c.peer_username && !hidden.has(c.peer_username))
        .filter((c) => !needle || `${c.peer_username} ${c.peer_display_name}`.toLocaleLowerCase().includes(needle))
        .slice(0, limit)
        .map((c) => personHit({ username: c.peer_username, display_name: c.peer_display_name }));
      return Promise.resolve(hits);
    },
  };
}

/** Typed text as an entry: a username the server may know. */
function typedName(text: string): SearchHit | null {
  if (!text || /\s/.test(text)) return null;
  return { ref: { kind: 'person', id: text }, title: text, subtitle: t('chat.dialog.addByName'), icon: 'user-plus' };
}

/** Keep the names the list already knows (the server's reply repeats usernames as names). */
function mergeMembers(known: readonly Member[], fresh: readonly Member[]): Member[] {
  const byName = new Map(known.map((m) => [m.username, m]));
  return fresh.map((m) => byName.get(m.username) ?? m);
}

function AddMember({ c }: Readonly<{ c: Conversation }>): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const members = useRef(c.members);
  members.current = c.members;
  const providers = useMemo(() => [contactsProvider(() => new Set(members.current.map((m) => m.username)))], []);

  if (c.members.length >= MAX_MEMBERS) {
    return <p class="text-sm text-fg-muted">{t('chat.dialog.groupIsFull', { max: MAX_MEMBERS })}</p>;
  }

  const add = async (username: string): Promise<void> => {
    setAdding(username);
    setError(null);
    try {
      const { conversation: fresh } = await chatApi.addMember(c.id, username);
      const now = conversation(c.id) ?? c;
      patchConversation(c.id, { members: mergeMembers(now.members, fresh.members) });
      toast({ message: t('chat.dialog.added', { name: username }), tone: 'success' });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setAdding('');
    }
  };

  return (
    <div class="chat-settings-add" aria-busy={adding ? 'true' : undefined}>
      <Picker
        label={t('chat.dialog.addMember')}
        placeholder={t('chat.dialog.addMemberPlaceholder')}
        hint={t('chat.dialog.addMemberHint')}
        providers={providers}
        value={[]}
        onChange={(value) => {
          const hit = value[value.length - 1];
          if (hit && !adding) void add(hit.ref.id);
        }}
        minChars={0}
        freeEntry={typedName}
        error={error}
        renderHit={(hit) => <PersonHitView hit={hit} />}
      />
      {adding ? (
        <p class="chat-settings-note" role="status">
          <span class="loading loading-spinner loading-xs" aria-hidden="true" />
          {t('chat.dialog.adding', { name: adding })}
        </p>
      ) : null}
    </div>
  );
}

function stateText(m: Member, isMe: boolean): string {
  if (isMe) return t('chat.dialog.you');
  if (m.accepted === 0) return t('chat.dialog.invited');
  return presenceOf(m.username, m) === 'online' ? t('core.presence.online') : t('core.presence.offline');
}

function MemberRow({ c, m, self }: Readonly<{ c: Conversation; m: Member; self: string }>): JSX.Element {
  const name = m.display_name || m.username;
  const isMe = m.username === self;
  const { busy, run } = useBusy();
  const remove = async (): Promise<void> => {
    const ok = await confirmDialog({
      title: t('chat.dialog.removeTitle', { name }),
      body: t('chat.dialog.removeBody'),
      confirmLabel: t('chat.dialog.remove'),
      danger: true,
    });
    if (!ok) return;
    run(async () => {
      await chatApi.removeMember(c.id, m.username);
      const now = conversation(c.id) ?? c;
      patchConversation(c.id, { members: now.members.filter((x) => x.username !== m.username) });
      toast({ message: t('chat.dialog.removed', { name }), tone: 'success' });
    });
  };
  return (
    <li class="chat-member">
      <Avatar person={personOf(m.username, name)} size={36} label="" presence={m.accepted === 0 ? undefined : presenceOf(m.username, m)} />
      <span class="chat-row-text">
        <span class="chat-row-title">{name}</span>
        <span class="chat-row-sub">
          @{m.username} · {stateText(m, isMe)}
        </span>
      </span>
      {isMe ? null : (
        <IconButton icon="trash" label={t('chat.dialog.removeNamed', { name })} busy={busy} onClick={() => void remove()} />
      )}
    </li>
  );
}

function byInviteThenName(self: string) {
  return (a: Member, b: Member): number => {
    if ((a.username === self) !== (b.username === self)) return a.username === self ? -1 : 1;
    if ((a.accepted === 0) !== (b.accepted === 0)) return a.accepted === 0 ? 1 : -1;
    return (a.display_name || a.username).localeCompare(b.display_name || b.username);
  };
}

export function MemberSection({ c }: Readonly<{ c: Conversation }>): JSX.Element {
  const self = whoAmI();
  const headingId = useId();
  const online = c.members.filter((m) => m.username !== self && m.accepted !== 0 && presenceOf(m.username, m) === 'online').length;
  const sorted = [...c.members].sort(byInviteThenName(self));
  return (
    <section class="chat-settings-section" aria-labelledby={headingId}>
      <h3 id={headingId} class="chat-settings-heading">
        {t('chat.dialog.members', { count: c.members.length })}
        <span class="chat-settings-aside">{t('chat.dialog.onlineCount', { count: online })}</span>
      </h3>
      <AddMember c={c} />
      <ul class="chat-member-list">
        {sorted.map((m) => (
          <MemberRow key={m.username} c={c} m={m} self={self} />
        ))}
      </ul>
    </section>
  );
}
