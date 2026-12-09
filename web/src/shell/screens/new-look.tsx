// /next: switch sections between the new look and the classic pages, one at a
// time. Admins also choose each section's default for everyone and whether
// people may switch it themselves. Backed by /api/ui-next (UiNextState).
import { useEffect, useState } from 'preact/hooks';
import type { SectionManifest } from '@contracts/section';
import type { UiNextSection, UiNextState } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { me, navigate, sections } from '../state';

type Mode = 0 | 1;

function manifestFor(id: string): SectionManifest | undefined {
  return sections.value.find((section) => section.id === id && !section.staging);
}

/** Keep /api/me's copy in step, so links into switched sections open here at once. */
function remember(state: UiNextState): void {
  const who = me.value;
  if (!who) return;
  const uiNext = { ...who.uiNext };
  for (const section of state.sections) uiNext[section.id] = section.mode;
  me.value = { ...who, uiNext };
}

function useUiNext() {
  const [state, setState] = useState<UiNextState | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    getEngine()
      .http.get<UiNextState>('/api/ui-next')
      .then((next) => {
        setState(next);
        remember(next);
      })
      .catch(() => setFailed(true));
  };
  useEffect(load, []);
  return { state, setState, failed, load };
}

function statusLine(row: UiNextSection): string {
  if (!row.mayUse) return t('core.newLook.notForYou');
  const now = row.mode === 1 ? t('core.newLook.isNew') : t('core.newLook.isClassic');
  return row.maySwitch ? now : `${now} · ${t('core.newLook.adminChooses')}`;
}

function SectionRow({ row, manifest, isAdmin, onChange }: Readonly<{
  row: UiNextSection;
  manifest: SectionManifest;
  isAdmin: boolean;
  onChange: (next: UiNextState) => void;
}>) {
  const [busy, setBusy] = useState(false);
  const title = t(manifest.title);
  const send = async (url: string, body: unknown, done: string, undo?: () => Promise<void>) => {
    setBusy(true);
    try {
      const next = await getEngine().http.put<UiNextState>(url, body);
      onChange(next);
      toast({ message: done, tone: 'success', ...(undo ? { undo } : {}) });
    } catch {
      toast({ message: t('core.newLook.saveFailed', { section: title }), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const switchTo = (on: boolean) => {
    const before = row.own;
    send(
      `/api/ui-next/${row.id}`,
      { mode: on ? 1 : 0 },
      t(on ? 'core.newLook.switchedOn' : 'core.newLook.switchedOff', { section: title }),
      async () => {
        onChange(await getEngine().http.put<UiNextState>(`/api/ui-next/${row.id}`, { mode: before }));
      },
    ).catch(() => undefined);
  };
  const setPolicy = (fields: { default?: Mode; optIn?: boolean }) => {
    send(
      `/api/ui-next/${row.id}/policy`,
      { default: fields.default ?? row.default, optIn: fields.optIn ?? row.optIn },
      t('core.newLook.policySaved', { section: title }),
    ).catch(() => undefined);
  };
  return (
    <li class="shell-newlook-row" aria-busy={busy}>
      <div class="shell-newlook-main">
        <span class="shell-newlook-icon" aria-hidden="true">
          <Icon name={manifest.icon} />
        </span>
        <Check
          class="grow"
          variant="switch"
          label={title}
          description={statusLine(row)}
          checked={row.mode === 1}
          disabled={busy || !row.maySwitch || !row.mayUse}
          onChange={switchTo}
        />
        {busy ? <Spinner size="sm" label={t('core.newLook.saving')} /> : null}
        {row.mode === 1 && row.mayUse && manifest.nav ? (
          <Button variant="ghost" size="sm" iconRight="arrow-right" onClick={() => navigate(manifest.nav?.path ?? '/')}>
            {t('core.newLook.open')}
          </Button>
        ) : null}
      </div>
      {isAdmin ? (
        <div class="shell-newlook-admin">
          <Select
            label={t('core.newLook.everyone')}
            size="sm"
            value={String(row.default) as '0' | '1'}
            options={[
              { value: '0', label: t('core.newLook.classic') },
              { value: '1', label: t('core.newLook.new') },
            ]}
            onChange={(value) => setPolicy({ default: value === '1' ? 1 : 0 })}
          />
          <Check
            size="sm"
            label={t('core.newLook.optIn')}
            checked={row.optIn}
            disabled={busy}
            onChange={(optIn) => setPolicy({ optIn })}
          />
        </div>
      ) : null}
    </li>
  );
}

export default function NewLookScreen() {
  const { state, setState, failed, load } = useUiNext();
  useEffect(() => {
    document.title = `${t('core.newLook.title')} · ${t('core.app.name')}`;
  }, []);
  const onChange = (next: UiNextState) => {
    setState(next);
    remember(next);
  };
  const rows = (state?.sections ?? []).flatMap((row) => {
    const manifest = manifestFor(row.id);
    return manifest ? [{ row, manifest }] : [];
  });
  return (
    <section class="shell-page shell-newlook" aria-labelledby="newlook-title">
      <header class="shell-page-head">
        <Icon name="sparkles" class="shell-newlook-mark" />
        <div>
          <h1 id="newlook-title">{t('core.newLook.title')}</h1>
          <p>{t('core.newLook.intro')}</p>
        </div>
      </header>
      {failed ? <ErrorState title={t('core.newLook.loadFailed')} onRetry={load} /> : null}
      {!state && !failed ? <Skeleton lines={4} avatar /> : null}
      {state && !rows.length ? <p class="shell-newlook-empty">{t('core.newLook.none')}</p> : null}
      {rows.length ? (
        <ul class="shell-newlook-list">
          {rows.map(({ row, manifest }) => (
            <SectionRow key={row.id} row={row} manifest={manifest} isAdmin={state?.isAdmin ?? false} onChange={onChange} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
