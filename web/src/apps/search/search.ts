// Search in the command bar: whatever is typed can be looked for inside your
// files, or in file names, on the Search screen. (Each search walks all your
// files, so the bar offers it instead of running one per keystroke.)
import type { SearchHit, SearchProvider } from '@contracts/search';
import { t } from '@shell';
import { urlFor } from './data/query';
import { ALL_FILES } from './data/query';

const MIN_CHARS = 2;

export function offers(text: string): SearchHit[] {
  const wanted = text.trim();
  if (wanted.length < MIN_CHARS) return [];
  const inside = urlFor({ text: wanted, mode: 'content', pattern: ALL_FILES }, '');
  const named = urlFor({ text: wanted, mode: 'filename', pattern: ALL_FILES }, '');
  return [
    // 'files.path' is the nearest kind; these open the Search screen by url.
    { ref: { kind: 'files.path', id: inside, url: inside }, title: t('search.offer.inside', { text: wanted }), icon: 'file-text', score: 0.2 },
    { ref: { kind: 'files.path', id: named, url: named }, title: t('search.offer.named', { text: wanted }), icon: 'search', score: 0.19 },
  ];
}

const provider: SearchProvider = {
  id: 'search.files',
  section: 'search',
  label: 'search.offer.label',
  search: (_query, text) => Promise.resolve(offers(text)),
};

export default provider;
