// Search in the command bar: whatever is typed can be looked for inside your
// files, or in file names, on the Search screen. (Each search walks all your
// files, so the bar offers it instead of running one per keystroke.) With the
// e2ee flag, end-to-end items found in this device's own index come too
// (data/device.ts), each labelled with its section; the server's providers
// can't see those, so nothing shows twice.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { t } from '@shell';
import { urlFor } from './data/query';
import { ALL_FILES } from './data/query';
import { deviceHits, mergeHits } from './data/device';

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
  // End-to-end items this device has opened (every section's), then the file searches on offer.
  search: async (_query, text, { limit, signal }) => mergeHits(offers(text), await deviceHits(text, { limit, signal })),
};

export default provider;
