// The admin's switch for automatic tags (aird/next/tags/auto.py): one turned
// off here comes off everything, for everyone, and Aird stops adding it; on
// again puts it back where people have it on. Saved as the server setting
// tags.auto.off ({keys}), at /api/admin/tags/auto. Names are the Tags
// section's fixed keys, translated (tags.auto.name.<key>).
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Check } from '@kit/field';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { toastProblem } from '../common';

interface AutoOff {
  readonly off: readonly string[];
  readonly keys: readonly string[];
}

const http = () => getEngine().http;
const loadAutoOff = () => http().get<AutoOff>('/api/admin/tags/auto');
const saveAutoOff = (off: readonly string[]) => http().put<AutoOff>('/api/admin/tags/auto', { off });

export function AutoTagsGroup() {
  const [state, setState] = useState<AutoOff | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = () => {
    setFailed(false);
    loadAutoOff().then(setState, () => setFailed(true));
  };
  useEffect(load, []);

  const flip = async (key: string, on: boolean) => {
    if (!state) return;
    const off = on ? state.off.filter((item) => item !== key) : [...state.off, key];
    setBusy(true);
    try {
      setState(await saveAutoOff(off));
      markSaved();
    } catch (failure) {
      toastProblem(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup title={t('admin.autoTags.title')} hint={t('admin.autoTags.hint')}>
      {failed ? <ErrorState title={t('admin.autoTags.loadFailed')} onRetry={load} /> : null}
      {!failed && !state ? <Skeleton lines={4} /> : null}
      {state ? (
        <ul class="settings-list" aria-busy={busy || undefined}>
          {state.keys.map((key) => (
            <li key={key} class="settings-item">
              <div class="settings-item-main">
                <Check variant="switch" label={t(`tags.auto.name.${key}`)} description={t(`tags.auto.about.${key}`)} checked={!state.off.includes(key)} disabled={busy} onChange={(on) => void flip(key, on)} />
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
  );
}
