// Contacts in global search (the command bar): people and groups whose name,
// email, phone or company match what was typed.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { CAPABILITIES, getEngine } from '@engine';
import { cardName, cardUrl, CARD_TYPE, foldText, isGroup, primaryEmail, primaryOrg, type Card } from './model/card';

const PROPERTIES = ['id', 'uid', 'kind', 'name', 'emails', 'phones', 'organizations', 'nicknames', 'updated'];

/** Best first: names that start with the text, then names that contain it, then the rest. */
export function scoreCard(card: Card, text: string): number {
  const name = foldText(cardName(card));
  const typed = foldText(text.trim());
  if (!typed) return 0.5;
  if (name.startsWith(typed)) return 1;
  if (name.split(/\s+/u).some((word) => word.startsWith(typed))) return 0.9;
  if (name.includes(typed)) return 0.8;
  return 0.6;
}

export function cardHit(card: Card, account: string, text: string): SearchHit {
  const title = cardName(card) || primaryEmail(card);
  return {
    ref: { kind: 'contacts.card', id: card.id, accountId: account, title, url: cardUrl(account, card.id) },
    title,
    subtitle: [primaryEmail(card), primaryOrg(card)].filter(Boolean).join(' · ') || undefined,
    icon: isGroup(card) ? 'users' : 'contact',
    score: scoreCard(card, text),
  };
}

const provider: SearchProvider = {
  id: 'contacts',
  section: 'contacts',
  label: 'contacts.title',
  async search(_query, text, { limit, signal }) {
    const typed = text.trim();
    if (typed.length < 2) return [];
    const engine = getEngine();
    const session = await engine.jmapSession();
    const account = session.primaryAccounts[CAPABILITIES.contacts];
    if (!account || signal.aborted) return [];
    const [found] = await engine.jmap([[`${CARD_TYPE}/query`, { accountId: account, filter: { text: typed }, limit: Math.max(limit * 2, 10) }]]);
    const ids = Array.isArray(found?.ids) ? (found.ids as string[]) : [];
    if (!ids.length || signal.aborted) return [];
    const [got] = await engine.jmap([[`${CARD_TYPE}/get`, { accountId: account, ids, properties: PROPERTIES }]]);
    if (signal.aborted) return [];
    const cards = Array.isArray(got?.list) ? (got.list as Card[]) : [];
    return cards
      .map((card) => cardHit(card, account, typed))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);
  },
};

export default provider;
