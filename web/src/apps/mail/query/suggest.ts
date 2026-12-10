// Values the search box offers as people type: people (Aird users and those
// written to lately), folders for in:, tags for tag:.
import { getEngine } from '@engine';
import type { ValueSuggester, ValueSuggestion } from '@query';
import { getSetting } from '@shell';
import { mailboxSets } from '../state/context';
import { mailboxIcon, mailboxName } from '../data/mailboxes';
import type { MailTagDef } from '../settings/defs';

interface UserHit {
  readonly username: string;
  readonly display_name?: string;
  readonly email?: string;
}

const LIMIT = 8;

async function people(prefix: string, signal: AbortSignal): Promise<ValueSuggestion[]> {
  const lower = prefix.toLowerCase();
  const recent = (getSetting<readonly { email: string; name?: string }[]>('mail.recent_recipients') ?? [])
    .filter((item) => item.email.toLowerCase().includes(lower) || (item.name ?? '').toLowerCase().includes(lower))
    .slice(0, LIMIT)
    .map((item): ValueSuggestion => ({ value: item.email, label: item.name || item.email, ...(item.name ? { detail: item.email } : {}), icon: 'user' }));
  if (prefix.length < 2) return recent;
  try {
    const found = await getEngine().http.get<{ users?: readonly UserHit[] } | readonly UserHit[]>(`/api/users/search?q=${encodeURIComponent(prefix)}`, { signal });
    const users = Array.isArray(found) ? (found as readonly UserHit[]) : ((found as { users?: readonly UserHit[] }).users ?? []);
    const more = users.map((user): ValueSuggestion => ({ value: user.email ?? user.username, label: user.display_name || user.username, detail: user.email ?? user.username, icon: 'user' }));
    const seen = new Set(recent.map((item) => item.value.toLowerCase()));
    return [...recent, ...more.filter((item) => !seen.has(item.value.toLowerCase()))].slice(0, LIMIT);
  } catch {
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
