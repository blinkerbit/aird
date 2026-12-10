// A recipients field: addresses as chips, typed text turns into a chip on
// comma, semicolon, Enter or Tab, pasted lists split into chips, and
// suggestions come from people written to lately and from contacts.
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Icon } from '@kit/icons';
import { cx } from '@kit/cx';
import { getSetting, peopleSearch, t } from '@shell';
import { formatRecipient, isAddress, parseRecipients, type Recipient } from './model';

interface Suggestion extends Recipient {
  readonly source: 'recent' | 'contact';
  readonly avatarUrl?: string;
}

const LIMIT = 8;

/** Contacts in every address book, and Aird users whose address is known. */
async function peopleMatches(text: string, signal: AbortSignal): Promise<Suggestion[]> {
  if (text.length < 2) return [];
  try {
    const hits = await peopleSearch.search(null, text, { limit: LIMIT, signal });
    return hits.flatMap((hit): Suggestion[] => {
      const person = hit.person;
      if (!person?.email) return [];
      return [{ ...(person.name ? { name: person.name } : {}), email: person.email, source: 'contact', ...(person.avatarUrl ? { avatarUrl: person.avatarUrl } : {}) }];
    });
  } catch {
    return [];
  }
}

function recentMatches(text: string): Suggestion[] {
  const lower = text.toLowerCase();
  return (getSetting<readonly Recipient[]>('mail.recent_recipients') ?? [])
    .filter((item) => item.email.toLowerCase().includes(lower) || (item.name ?? '').toLowerCase().includes(lower))
    .slice(0, LIMIT)
    .map((item) => ({ ...item, source: 'recent' }));
}

/** Recent people first, then matches from people search; nobody twice, nobody already added. */
function mergeSuggestions(recent: readonly Suggestion[], contacts: readonly Suggestion[], chosen: readonly Recipient[]): Suggestion[] {
  const lower = (item: { email: string }) => item.email.toLowerCase();
  const added = new Set(chosen.map(lower));
  const seen = new Set([...recent.map(lower), ...added]);
  return [...recent.filter((item) => !added.has(lower(item))), ...contacts.filter((item) => !seen.has(lower(item)))].slice(0, LIMIT);
}

export interface RecipientsProps {
  readonly label: string;
  readonly value: readonly Recipient[];
  readonly onChange: (value: readonly Recipient[]) => void;
  /** Mark addresses outside these domains. */
  readonly ownDomains: ReadonlySet<string>;
  readonly autoFocus?: boolean;
  readonly trailing?: preact.ComponentChildren;
}

export function Recipients({ label, value, onChange, ownDomains, autoFocus, trailing }: Readonly<RecipientsProps>) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [suggestions, setSuggestions] = useState<readonly Suggestion[]>([]);

  useEffect(() => {
    if (autoFocus) input.current?.focus();
  }, []);

  useEffect(() => {
    const query = text.trim();
    if (!query) {
      setSuggestions([]);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const recent = recentMatches(query);
      setSuggestions(recent);
      void peopleMatches(query, controller.signal).then((contacts) => {
        if (!controller.signal.aborted) setSuggestions(mergeSuggestions(recent, contacts, value));
      });
    }, 120);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [text]);

  const add = (list: readonly Recipient[]) => {
    const known = new Set(value.map((item) => item.email.toLowerCase()));
    const fresh = list.filter((item) => !known.has(item.email.toLowerCase()));
    if (fresh.length) onChange([...value, ...fresh]);
    setText('');
    setOpen(false);
    setActive(0);
  };

  const commit = () => {
    const parsed = parseRecipients(text);
    if (parsed.length) add(parsed);
    return parsed.length > 0;
  };

  const choose = (item: Suggestion) => add([{ ...(item.name ? { name: item.name } : {}), email: item.email }]);
  const listId = `${id}-list`;

  return (
    <div class="mail-recipients" onClick={() => input.current?.focus()}>
      <label class="mail-recipients-label" for={`${id}-input`}>
        {label}
      </label>
      <ul class="mail-chips" aria-label={label}>
        {value.map((recipient, index) => {
          const external = ownDomains.size > 0 && !ownDomains.has(recipient.email.split('@')[1]?.toLowerCase() ?? '');
          return (
            <li key={recipient.email} class={cx('mail-chip', external && 'mail-chip-external', !isAddress(recipient.email) && 'mail-chip-bad')} title={formatRecipient(recipient)}>
              <span class="mail-chip-text">{recipient.name || recipient.email}</span>
              {external ? <span class="sr-only">{t('mail.compose.external')}</span> : null}
              <button
                type="button"
                class="mail-chip-remove"
                aria-label={t('mail.compose.removeRecipient', { name: recipient.name || recipient.email })}
                onClick={(event) => {
                  event.stopPropagation();
                  onChange(value.filter((_, at) => at !== index));
                  input.current?.focus();
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </li>
          );
        })}
        <li class="mail-chip-input">
          <input
            ref={input}
            id={`${id}-input`}
            type="text"
            inputMode="email"
            autoComplete="off"
            spellcheck={false}
            role="combobox"
            aria-expanded={open && suggestions.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={open && suggestions[active] ? `${listId}-${active}` : undefined}
            value={text}
            onInput={(event) => {
              const next = event.currentTarget.value;
              if (/[,;\n]/.test(next)) {
                const parts = parseRecipients(next);
                const tail = next.split(/[,;\n]/).at(-1) ?? '';
                if (parts.length) {
                  add(parts);
                  setText(isAddress(tail) ? '' : tail.trimStart());
                  return;
                }
              }
              setText(next);
              setOpen(true);
              setActive(0);
            }}
            onPaste={(event) => {
              const pasted = event.clipboardData?.getData('text') ?? '';
              const parsed = parseRecipients(pasted);
              if (parsed.length > 1 || (parsed.length === 1 && /[,;\n<]/.test(pasted))) {
                event.preventDefault();
                add(parsed);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && suggestions.length) {
                event.preventDefault();
                setOpen(true);
                setActive((active + 1) % suggestions.length);
              } else if (event.key === 'ArrowUp' && suggestions.length) {
                event.preventDefault();
                setActive((active - 1 + suggestions.length) % suggestions.length);
              } else if ((event.key === 'Enter' || event.key === 'Tab') && open && suggestions[active] && text.trim()) {
                event.preventDefault();
                choose(suggestions[active]);
              } else if ((event.key === 'Enter' || event.key === 'Tab') && text.trim()) {
                if (commit()) event.preventDefault();
              } else if (event.key === 'Backspace' && !text && value.length) {
                onChange(value.slice(0, -1));
              } else if (event.key === 'Escape' && open) {
                event.stopPropagation();
                setOpen(false);
              }
            }}
            onBlur={() => {
              commit();
              setTimeout(() => setOpen(false), 150);
            }}
          />
        </li>
      </ul>
      {trailing}
      {open && suggestions.length ? (
        <ul id={listId} class="mail-suggest" role="listbox" aria-label={t('mail.compose.suggestions')}>
          {suggestions.map((item, index) => (
            <li
              key={item.email}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              class={cx('mail-suggest-item', index === active && 'mail-suggest-active')}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(item);
              }}
              onMouseEnter={() => setActive(index)}
            >
              <Avatar person={{ name: item.name, email: item.email, ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}) }} size={24} />
              <span class="mail-suggest-name">{item.name || item.email}</span>
              {item.name ? <span class="mail-suggest-email">{item.email}</span> : null}
              <Icon name={item.source === 'contact' ? 'contact' : 'history'} size={14} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
