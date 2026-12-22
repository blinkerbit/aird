// End-to-end items this device has opened that match the search (lists,
// polls, meetings, chats…): the server can't search them, so they come from
// the device's own encrypted index, above the file results, each with its
// section's name. Shown only with the e2ee flag on.
import { useEffect, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import { deviceHits, deviceSearchOn } from '../data/device';

const LIMIT = 30;

export function DeviceResults({ text }: Readonly<{ text: string }>) {
  const on = deviceSearchOn();
  const [hits, setHits] = useState<readonly SearchHit[]>([]);
  useEffect(() => {
    if (!on) return;
    const abort = new AbortController();
    void deviceHits(text, { limit: LIMIT, signal: abort.signal, on }).then((found) => {
      if (!abort.signal.aborted) setHits(found);
    });
    return () => abort.abort();
  }, [text, on]);
  if (!on || !hits.length) return null;
  return (
    <section class="search-device" aria-label={t('search.device.title')}>
      <h2 class="search-device-title">
        <Icon name="lock" size={14} />
        {t('search.device.title')}
      </h2>
      <p class="search-device-hint">{t('search.device.hint')}</p>
      <ul class="search-names">
        {hits.map((hit) => (
          <li key={`${hit.ref.kind}:${hit.ref.id}`} class="search-name-row">
            <Icon name={hit.icon ?? 'lock'} size={16} class="search-file-icon" />
            <span class="search-where">
              <a class="search-name" href={hit.ref.url ?? '#'}>
                {hit.title}
              </a>
              {hit.subtitle ? <span class="search-folder">{hit.subtitle}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
