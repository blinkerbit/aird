// Values the search box offers as people type: people (those written to
// lately, contacts and Aird users), folders for in:, tags for tag:.
import type { ValueSuggester, ValueSuggestion } from '@query';
import { getSetting, peopleSearch } from '@shell';
import { mailboxSets } from '../state/context';
import { mailboxIcon, mailboxName } from '../data/mailboxes';
import type { MailTagDef } from '../settings/defs';

const LIMIT = 8;

/** People written to lately whose name or address has the prefix. */
export function recentPeople(prefix: string): ValueSuggestion[] {
  const lower = prefix.toLowerCase();
  return (getSetting<readonly { email: string; name?: string }[]>('mail.recent_recipients') ?? [])
    .filter((item) => item.email.toLowerCase().includes(lower) || (item.name ?? '').toLowerCase().includes(lower))
    .slice(0, LIMIT)
    .map((item): ValueSuggestion => ({ value: item.email, label: item.name || item.email, ...(item.name ? { detail: item.email } : {}), icon: 'user' }));
}

async function people(prefix: string, signal: AbortSignal): Promise<ValueSuggestion[]> {
  const recent = recentPeople(prefix);
  if (prefix.trim().length < 2) return recent;
  try {
    const hits = await peopleSearch.search(null, prefix, { limit: LIMIT, signal });
    const found = hits.flatMap((hit): ValueSuggestion[] => {
      const address = hit.person?.email ?? hit.person?.username;
      if (!address) return [];
      const name = hit.person?.name ?? hit.title;
      return [{ value: address, label: name || address, ...(name && name !== address ? { detail: address } : {}), icon: 'user' }];
    });
    const seen = new Set(recent.map((item) => item.value.toLowerCase()));
    return [...recent, ...found.filter((item) => !seen.has(item.value.toLowerCase()))].slice(0, LIMIT);
  } catch {
    // Contacts and the directory both down: what was written to lately still helps.
    return recent;
  }
}

function folders(prefix: string): ValueSuggestion[] {
  const lower = prefix.toLowerCase();
  const out: ValueSuggestion[] = [];
  for (const set of mailboxSets.value.values()) {
    for (const mailbox of set.list) {
      const name = mailboxName(mailbox);
      if (!name.toLowerCase().includes(lower)) continue;
      out.push({ value: mailbox.role ?? name, label: name, icon: mailboxIcon(mailbox) });
      if (out.length >= LIMIT) return out;
    }
  }
  return out;
}

function tags(prefix: string): ValueSuggestion[] {
  const lower = prefix.toLowerCase();
  return (getSetting<readonly MailTagDef[]>('mail.tags') ?? [])
    .filter((tag) => tag.name.toLowerCase().includes(lower))
    .slice(0, LIMIT)
    .map((tag) => ({ value: tag.name, label: tag.name, icon: 'tag' }));
}

export const suggestMailValues: ValueSuggester = async (field, prefix, signal) => {
  switch (field.kind) {
    case 'person':
      return people(prefix, signal);
    case 'place':
      return folders(prefix);
    case 'tag':
      return tags(prefix);
    default:
      return [];
  }
};
