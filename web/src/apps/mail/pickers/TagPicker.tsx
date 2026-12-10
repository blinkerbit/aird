// Tag messages: each tag is on, off or (for a mixed selection) on for some.
// Clicking cycles it; Apply sets what changed. New tags can be made here.
import { useState } from 'preact/hooks';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { SearchField } from '@kit/field';
import { colorFor } from '@kit/tokens';
import { getSetting, setSetting, t } from '@shell';
import type { MailTagDef } from '../settings/defs';
import { TagMark } from '../sidebar/tags';

export type TriState = 'on' | 'off' | 'some';

/** A JMAP keyword for a tag name (letters, digits, - and _), lower case as servers return keywords (RFC 8621). */
export function keywordFor(name: string): string {
  const clean = name
    .normalize('NFKD')
    // Accents come apart from their letters: drop them, so "Ünïcode" is "unicode".
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\w-]+/g, '_');
  return trimUnderscores(clean).slice(0, 60) || `tag_${Date.now().toString(36)}`;
}

function trimUnderscores(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '_') start += 1;
  while (end > start && text[end - 1] === '_') end -= 1;
  return text.slice(start, end);
}

const ARIA_CHECKED = { on: 'true', off: 'false', some: 'mixed' } as const satisfies Record<TriState, string>;
const STATE_ICON = { on: 'square-check', off: 'square', some: 'square-minus' } as const satisfies Record<TriState, string>;

export function TagPicker({ start, onDone }: Readonly<{ start: ReadonlyMap<string, TriState>; onDone: (changes: Readonly<Record<string, boolean>> | null) => void }>) {
  const tags = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  const [states, setStates] = useState<ReadonlyMap<string, TriState>>(start);
  const [text, setText] = useState('');
  const lower = text.trim().toLowerCase();
  const shown = tags.filter((tag) => !lower || tag.name.toLowerCase().includes(lower));
  const exact = tags.some((tag) => tag.name.toLowerCase() === lower);

  const cycle = (keyword: string) => {
    const now = states.get(keyword) ?? 'off';
    const was = start.get(keyword) ?? 'off';
    const order: TriState[] = was === 'some' ? ['some', 'on', 'off'] : ['off', 'on'];
    const nextState = order[(order.indexOf(now) + 1) % order.length] ?? 'off';
    setStates(new Map(states).set(keyword, nextState));
  };

  const create = async () => {
    const name = text.trim();
    if (!name) return;
    let keyword = keywordFor(name);
    while (tags.some((tag) => tag.keyword === keyword)) keyword = `${keyword}_`;
    await setSetting('mail.tags', [...tags, { keyword, name, color: colorFor(keyword), show: 'show' }]);
    setStates(new Map(states).set(keyword, 'on'));
    setText('');
  };

  const apply = () => {
    const changes: Record<string, boolean> = {};
    for (const [keyword, state] of states) {
      if (state === (start.get(keyword) ?? 'off') || state === 'some') continue;
      changes[keyword] = state === 'on';
    }
    onDone(changes);
  };

  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.tags.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.picker.cancel')}
          </Button>
          <Button variant="primary" onClick={apply}>
            {t('mail.tags.apply')}
          </Button>
        </>
      }
    >
      <SearchField label={t('mail.tags.filter')} hideLabel placeholder={t('mail.tags.filter')} value={text} onValue={setText} />
      <ul class="mail-picker-list">
        {shown.map((tag) => {
          const state = states.get(tag.keyword) ?? 'off';
          return (
            <li key={tag.keyword}>
              <button type="button" class="mail-picker-item w-full" role="checkbox" aria-checked={ARIA_CHECKED[state]} onClick={() => cycle(tag.keyword)}>
                <Icon name={STATE_ICON[state]} size={16} />
                <TagMark tag={tag} />
                <span class="truncate">{tag.name}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {text.trim() && !exact ? (
        <Button variant="soft" icon="tag" onClick={create} class="mt-2">
          {t('mail.tags.createNamed', { name: text.trim() })}
        </Button>
      ) : null}
    </Dialog>
  );
}
