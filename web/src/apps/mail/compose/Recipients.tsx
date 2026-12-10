// A recipients field: addresses as chips. Typed text turns into a chip on
// comma, semicolon, Enter or Tab; pasted lists split into chips, each person
// once. A chip can be edited, moved to To, Cc or Bcc (from its menu, or by
// dragging it to the other field), copied or removed. Suggestions come from
// people written to lately, contacts and Aird users, and shared mailboxes.
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { Me } from '@contracts/wire.generated';
import { Avatar } from '@kit/avatar';
import { Icon } from '@kit/icons';
import { useContextMenu, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { getSetting, peopleSearch, t, useMe } from '@shell';
import { formatRecipient, isAddress, parseRecipients, type Recipient } from './model';

export interface Suggestion extends Recipient {
  readonly source: 'recent' | 'contact' | 'shared';
  readonly avatarUrl?: string;
}

export type RecipientField = 'to' | 'cc' | 'bcc';

const LIMIT = 8;
/** What a dragged chip carries. */
const DRAG_TYPE = 'application/x-aird-recipient';

const lower = (item: { readonly email: string }) => item.email.trim().toLowerCase();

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

const matchesText = (text: string) => {
  const wanted = text.toLowerCase();
  return (item: { readonly email: string; readonly name?: string }) => item.email.toLowerCase().includes(wanted) || (item.name ?? '').toLowerCase().includes(wanted);
};

/** People written to lately, and the shared mailboxes I can write to. */
export function knownMatches(text: string, me: Me | null): Suggestion[] {
  const test = matchesText(text);
  const recent = (getSetting<readonly Recipient[]>('mail.recent_recipients') ?? []).filter(test).map((item): Suggestion => ({ ...item, source: 'recent' }));
  const shared = (me?.mail.shared ?? []).map((item): Suggestion => ({ ...(item.name ? { name: item.name } : {}), email: item.address, source: 'shared' })).filter(test);
  return [...recent, ...shared].slice(0, LIMIT);
}

/** Known people first, then matches from people search; nobody twice, nobody already added. */
export function mergeSuggestions(known: readonly Suggestion[], contacts: readonly Suggestion[], chosen: readonly Recipient[]): Suggestion[] {
  const added = new Set(chosen.map(lower));
  const out: Suggestion[] = [];
  const seen = new Set(added);
  for (const item of [...known, ...contacts]) {
    if (seen.has(lower(item))) continue;
    seen.add(lower(item));
    out.push(item);
  }
  return out.slice(0, LIMIT);
}

/** Suggestions for what's typed: known people at once, then people search. */
export async function suggestPeople(text: string, chosen: readonly Recipient[], me: Me | null, signal: AbortSignal): Promise<Suggestion[]> {
  const known = knownMatches(text, me);
  const contacts = await peopleMatches(text, signal);
  return mergeSuggestions(known, contacts, chosen);
}

/** The list with each person once (first spelling wins), minus those already there. */
export function freshRecipients(list: readonly Recipient[], already: readonly Recipient[]): Recipient[] {
  const seen = new Set(already.map(lower));
  const out: Recipient[] = [];
  for (const item of list) {
    if (seen.has(lower(item))) continue;
    seen.add(lower(item));
    out.push(item);
  }
  return out;
}

const SOURCE_ICON: Readonly<Record<Suggestion['source'], string>> = { recent: 'history', contact: 'contact', shared: 'users' };

export interface RecipientsProps {
  readonly label: string;
  readonly field: RecipientField;
  readonly value: readonly Recipient[];
  readonly onChange: (value: readonly Recipient[]) => void;
  /** Move a chip to another field (its menu, or dropped there). */
  readonly onMove: (recipient: Recipient, from: RecipientField, to: RecipientField) => void;
  /** Mark addresses outside these domains. */
  readonly ownDomains: ReadonlySet<string>;
  readonly autoFocus?: boolean;
  readonly trailing?: preact.ComponentChildren;
}

const FIELD_NAMES: Readonly<Record<RecipientField, 'mail.compose.moveTo' | 'mail.compose.moveCc' | 'mail.compose.moveBcc'>> = { to: 'mail.compose.moveTo', cc: 'mail.compose.moveCc', bcc: 'mail.compose.moveBcc' };

function readDragged(event: DragEvent): { field: RecipientField; recipient: Recipient } | null {
  try {
    const data = JSON.parse(event.dataTransfer?.getData(DRAG_TYPE) ?? '') as { field?: RecipientField; recipient?: Recipient };
    return data.field && data.recipient?.email ? { field: data.field, recipient: data.recipient } : null;
  } catch {
    return null;
  }
}

export function Recipients({ label, field, value, onChange, onMove, ownDomains, autoFocus, trailing }: Readonly<RecipientsProps>) {
  const id = useId();
  const me = useMe();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [dropping, setDropping] = useState(false);
  const [suggestions, setSuggestions] = useState<readonly Suggestion[]>([]);
  const menu = useContextMenu();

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
      setSuggestions(mergeSuggestions(knownMatches(query, me), [], value));
      void suggestPeople(query, value, me, controller.signal).then((list) => {
        if (!controller.signal.aborted) setSuggestions(list);
      });
    }, 120);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [text]);

  const add = (list: readonly Recipient[]) => {
    const fresh = freshRecipients(list, value);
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

  const removeAt = (index: number) => onChange(value.filter((_, at) => at !== index));

  /** Take a chip back into the text box to change it. */
  const edit = (index: number) => {
    const recipient = value[index];
    if (!recipient) return;
    removeAt(index);
    setText(formatRecipient(recipient));
    setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    });
  };

  const chipMenu = (recipient: Recipient, index: number): MenuEntry[] => [
    { id: 'edit', label: t('mail.compose.editRecipient'), icon: 'pencil', run: () => edit(index) },
    ...(['to', 'cc', 'bcc'] as const)
      .filter((other) => other !== field)
      .map((other) => ({ id: `move-${other}`, label: t(FIELD_NAMES[other]), icon: 'arrow-right-left', run: () => onMove(recipient, field, other) })),
    {
      id: 'copy',
      label: t('mail.compose.copyAddress'),
      icon: 'copy',
      run: async () => {
        await navigator.clipboard.writeText(recipient.email);
        toast({ message: t('mail.compose.addressCopied', { email: recipient.email }), tone: 'success' });
      },
    },
    { kind: 'separator' },
    { id: 'remove', label: t('mail.compose.removeRecipient', { name: recipient.name || recipient.email }), icon: 'x', run: () => removeAt(index) },
  ];

  const choose = (item: Suggestion) => add([{ ...(item.name ? { name: item.name } : {}), email: item.email }]);
  const listId = `${id}-list`;

  return (
    <div
      class={cx('mail-recipients', dropping && 'mail-recipients-drop')}
      onClick={() => input.current?.focus()}
      onDragOver={(event) => {
        if (!event.dataTransfer?.types.includes(DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDropping(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(event) => {
        setDropping(false);
        const dragged = readDragged(event);
        if (!dragged) return;
        event.preventDefault();
        event.stopPropagation();
        if (dragged.field !== field) onMove(dragged.recipient, dragged.field, field);
      }}
    >
      <label class="mail-recipients-label" for={`${id}-input`}>
        {label}
      </label>
      <ul class="mail-chips" aria-label={label}>
        {value.map((recipient, index) => {
          const external = ownDomains.size > 0 && !ownDomains.has(recipient.email.split('@')[1]?.toLowerCase() ?? '');
          const name = recipient.name || recipient.email;
          return (
            <li
              key={`${index}\n${recipient.email}`}
              class={cx('mail-chip', external && 'mail-chip-external', !isAddress(recipient.email) && 'mail-chip-bad')}
              title={formatRecipient(recipient)}
              draggable
              onDragStart={(event) => {
                event.dataTransfer?.setData(DRAG_TYPE, JSON.stringify({ field, recipient }));
                event.dataTransfer?.setData('text/plain', formatRecipient(recipient));
                if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
              }}
            >
              <button
                type="button"
                class="mail-chip-text"
                aria-haspopup="menu"
                aria-label={t('mail.compose.recipientMenu', { name })}
                onClick={(event) => {
                  event.stopPropagation();
                  menu.openFrom(event.currentTarget, chipMenu(recipient, index), name);
                }}
                onDblClick={(event) => {
                  event.stopPropagation();
                  edit(index);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'F2') {
                    event.preventDefault();
                    edit(index);
                  } else if (event.key === 'Delete' || event.key === 'Backspace') {
                    event.preventDefault();
                    removeAt(index);
                    input.current?.focus();
                  }
                }}
              >
                {name}
              </button>
              {external ? <span class="sr-only">{t('mail.compose.external')}</span> : null}
              <button
                type="button"
                class="mail-chip-remove"
                aria-label={t('mail.compose.removeRecipient', { name })}
                onClick={(event) => {
                  event.stopPropagation();
                  removeAt(index);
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
              <Icon name={SOURCE_ICON[item.source]} size={14} />
            </li>
          ))}
        </ul>
      ) : null}
      {menu.element}
    </div>
  );
}
