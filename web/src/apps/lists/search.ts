// Lists and lines in the app-wide search (and quick open): the server matches
// titles, descriptions and the text of lines in lists you can open.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

interface Hit {
  readonly kind: 'list' | 'item';
  readonly listId: string;
  readonly itemId: string | null;
  readonly title: string;
  readonly listTitle: string;
  readonly updatedAt: string;
}

export function hitOf(hit: Hit): SearchHit {
  const at = Date.parse(hit.updatedAt);
  if (hit.kind === 'item' && hit.itemId) {
    return {
      ref: { kind: 'lists.item', id: hit.itemId, title: hit.title, url: `/lists?id=${encodeURIComponent(hit.listId)}&note=${encodeURIComponent(hit.itemId)}` },
      title: hit.title || '—',
      subtitle: hit.listTitle,
      icon: 'check',
      ...(Number.isFinite(at) ? { at } : {}),
      score: 0.4,
    };
  }
  return {
    ref: { kind: 'lists.list', id: hit.listId, title: hit.title, url: `/lists?id=${encodeURIComponent(hit.listId)}` },
    title: hit.title || '—',
    icon: 'list-checks',
    ...(Number.isFinite(at) ? { at } : {}),
    score: 0.6,
  };
}

const provider: SearchProvider = {
  id: 'lists.lists',
  section: 'lists',
  label: 'lists.search.label',
  async search(_query, text, { limit, signal }) {
    const words = text.trim();
    if (words.length < 2) return [];
    const reply = await getEngine().http.get<{ hits?: readonly Hit[] }>('/api/next/lists/search', { query: { q: words, limit }, signal });
    return (reply.hits ?? []).map(hitOf);
  },
};

export default provider;
