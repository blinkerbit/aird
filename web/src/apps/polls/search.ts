// Polls in the app-wide search (and quick open): the server matches questions,
// short names and options of polls you can open.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

interface Hit {
  readonly id: string;
  readonly question: string;
  readonly slug: string;
  readonly organizer: string;
  readonly closesAt: string | null;
  readonly updatedAt: string;
}

export function hitOf(hit: Hit): SearchHit {
  const at = Date.parse(hit.updatedAt);
  return {
    ref: { kind: 'polls.poll', id: hit.id, title: hit.question, url: `/polls?id=${encodeURIComponent(hit.id)}` },
    title: hit.question || '—',
    subtitle: hit.slug ? `$$${hit.slug} · ${hit.organizer}` : hit.organizer,
    icon: 'vote',
    ...(Number.isFinite(at) ? { at } : {}),
    score: 0.5,
  };
}

const provider: SearchProvider = {
  id: 'polls.polls',
  section: 'polls',
  label: 'polls.search.label',
  async search(_query, text, { limit, signal }) {
    const words = text.trim();
    if (words.length < 2) return [];
    const reply = await getEngine().http.get<{ hits?: readonly Hit[] }>('/api/next/polls/search', { query: { q: words, limit }, signal });
    return (reply.hits ?? []).map(hitOf);
  },
};

export default provider;
