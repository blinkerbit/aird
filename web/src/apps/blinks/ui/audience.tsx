// Who can see a blink: People I chat with, Only… (people or a tag), or
// Hide from… (everyone I chat with except these). There is no "everyone".
import { useMemo } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import { Picker } from '@kit/picker';
import { t } from '@shell';
import type { Audience, AudienceInfo } from '../source/wire';

export type AudienceChoice = 'chats' | 'only' | 'hide';

export interface AudienceDraft {
  readonly choice: AudienceChoice;
  readonly only: readonly SearchHit[];
  readonly tag: number | null;
  readonly hide: readonly SearchHit[];
}

export const NO_AUDIENCE: AudienceDraft = { choice: 'chats', only: [], tag: null, hide: [] };

/** The picker's choices as the server's audience. */
export function audienceOf(draft: AudienceDraft): Audience {
  if (draft.choice === 'only') return { mode: 'only', people: draft.only.map((hit) => hit.ref.id), tag: draft.tag, hide: [] };
  if (draft.choice === 'hide') return { mode: 'chats', people: [], tag: null, hide: draft.hide.map((hit) => hit.ref.id) };
  return { mode: 'chats', people: [], tag: null, hide: [] };
}

export function personHit(username: string, name = ''): SearchHit {
  return { ref: { kind: 'person', id: username }, title: name || username, icon: 'user', ...(name && name !== username ? { subtitle: username } : {}) };
}

/** The server's audience (your last choice) as the picker shows it. */
export function draftOf(info: AudienceInfo): AudienceDraft {
  const names = new Map(info.chats.map((peer) => [peer.username, peer.name]));
  const { audience } = info;
  let choice: AudienceChoice = 'chats';
  if (audience.mode === 'only') choice = 'only';
  else if (audience.hide.length) choice = 'hide';
  return {
    choice,
    only: audience.people.map((username) => personHit(username, names.get(username))),
    tag: audience.tag,
    hide: audience.hide.map((username) => personHit(username, names.get(username))),
  };
}

/** The problem with this audience, or null. */
export function audienceProblem(draft: AudienceDraft): string | null {
  if (draft.choice === 'only' && !draft.only.length && draft.tag === null) return t('blinks.problem.only');
  if (draft.choice === 'hide' && !draft.hide.length) return t('blinks.problem.hide');
  return null;
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

/** People to pick: the ones you chat with when nothing is typed, else Aird accounts by name. */
export function peopleProvider(chats: () => AudienceInfo['chats']): SearchProvider {
  return {
    id: 'blinks.people',
    section: 'blinks',
    label: 'blinks.audience.search',
    async search(_query, text, { limit, signal }) {
      const wanted = text.trim().toLowerCase();
      const peers = chats()
        .filter((peer) => !wanted || peer.username.toLowerCase().includes(wanted) || peer.name.toLowerCase().includes(wanted))
        .map((peer) => personHit(peer.username, peer.name));
      if (!wanted) return peers.slice(0, limit);
      const reply = await getEngine().http.get<unknown>('/api/users/search', { query: { q: text.trim() }, signal });
      const users = isRaw(reply) && Array.isArray(reply['users']) ? reply['users'].filter(isRaw) : [];
      const known = new Set(peers.map((hit) => hit.ref.id));
      const found = users
        .map((user) => ({ username: typeof user['username'] === 'string' ? user['username'] : '', name: typeof user['display_name'] === 'string' ? user['display_name'] : '' }))
        .filter((user) => user.username && !known.has(user.username))
        .map((user) => personHit(user.username, user.name));
      return [...peers, ...found].slice(0, limit);
    },
  };
}

export function AudienceFields({ info, draft, onChange }: Readonly<{ info: AudienceInfo | null; draft: AudienceDraft; onChange: (draft: AudienceDraft) => void }>) {
  const people = useMemo(() => peopleProvider(() => info?.chats ?? []), [info]);
  return (
    <fieldset class="blinks-audience">
      <legend>{t('blinks.composer.audience')}</legend>
      {(['chats', 'only', 'hide'] as const).map((option) => (
        <label key={option} class="blinks-audience-option">
          <input type="radio" class="radio radio-sm" name="blinks-audience" checked={draft.choice === option} onChange={() => onChange({ ...draft, choice: option })} />
          <span>{t(`blinks.audience.${option}`)}</span>
          {option === 'chats' && info ? <span class="blinks-muted">{t('blinks.audience.chatsCount', { count: info.chats.length })}</span> : null}
        </label>
      ))}
      {draft.choice === 'only' ? (
        <div class="blinks-audience-more">
          <Picker label={t('blinks.audience.onlyLabel')} providers={[people]} value={draft.only} onChange={(only) => onChange({ ...draft, only })} multiple minChars={0} />
          {info?.tags.length ? (
            <label class="blinks-field">
              <span>{t('blinks.audience.tag')}</span>
              <select
                class="select select-sm w-full"
                value={draft.tag === null ? '' : String(draft.tag)}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onChange({ ...draft, tag: value ? Number(value) : null });
                }}
              >
                <option value="">{t('blinks.audience.noTag')}</option>
                {info.tags.map((item) => (
                  <option key={item.id} value={String(item.id)}>
                    {t('blinks.audience.tagOption', { name: item.name, count: item.count })}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      {draft.choice === 'hide' ? (
        <div class="blinks-audience-more">
          <Picker label={t('blinks.audience.hideLabel')} providers={[people]} value={draft.hide} onChange={(hide) => onChange({ ...draft, hide })} multiple minChars={0} />
        </div>
      ) : null}
    </fieldset>
  );
}
