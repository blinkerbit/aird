// Import an .ics file (or a URL, fetched by Aird) once: Stalwart reads it,
// people pick which events to keep and the calendar to put them in. Imports
// never send invitations.
import { useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { CalendarInfo } from './context';
import { eventWhere, failureText } from './data';
import { spanText } from './format';
import { newUid } from './model/edit';
import { eventSpan, isRecurring, rulesOf, rulesProps } from './model/recur';
import { describeRules } from './model/repeat';
import type { CalendarEvent } from './model/types';
import { feedUrl, importFromUrl, missing, NotAvailable } from './server';

/** What went wrong with an import, in words. */
function importError(failure: unknown): string {
  if (failure instanceof NotAvailable) return t('calendar.import.urlMissing');
  if (failure instanceof Error && !('code' in failure)) return failure.message;
  return failureText(failure);
}

/** A parsed event as a new one for a calendar: server fields dropped, the repeat in the form Stalwart repeats by. */
export function importable(parsed: Readonly<Record<string, unknown>>, calendarId: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || value === undefined) continue;
    if (['id', 'baseEventId', 'isDraft', 'isOrigin', 'iCalendar', 'calendarIds', 'utcStart', 'utcEnd', 'blobId', 'created', 'updated', 'sequence'].includes(key)) continue;
    out[key] = value;
  }
  // Stalwart repeats by one recurrenceRule; an RFC 8984 list (from another server) becomes that.
  const rules = rulesOf(out as Pick<CalendarEvent, 'recurrenceRule' | 'recurrenceRules'>);
  delete out.recurrenceRules;
  if (rules.length) Object.assign(out, rulesProps(rules));
  out['@type'] = 'Event';
  out.uid ??= newUid();
  out.calendarIds = { [calendarId]: true };
  return out;
}

interface Parsed {
  readonly key: string;
  readonly event: CalendarEvent;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ImportDialogProps {
  readonly calendars: readonly CalendarInfo[];
  readonly defaultKey: string | null;
  readonly zone: string;
  readonly locale: string;
  readonly onClose: () => void;
}

export function ImportDialog({ calendars, defaultKey, zone, locale, onClose }: Readonly<ImportDialogProps>) {
  const writable = calendars.filter((info) => info.writeAll || info.writeOwn);
  const [target, setTarget] = useState(defaultKey && writable.some((info) => info.key === defaultKey) ? defaultKey : (writable[0]?.key ?? ''));
  const [tab, setTab] = useState('file');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [parsed, setParsed] = useState<Parsed[] | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const fileInput = useRef<HTMLInputElement>(null);
  const info = writable.find((item) => item.key === target) ?? null;
  const urlMissing = missing.value.has('import');

  async function parseBlob(account: string, blobId: string) {
    const [reply] = await getEngine().jmap([['CalendarEvent/parse', { accountId: account, blobIds: [blobId] }]]);
    const lists = (reply?.parsed ?? {}) as Record<string, readonly Record<string, unknown>[] | null>;
    const events = Object.values(lists).flatMap((list) => list ?? []);
    if (!events.length) throw new Error(t('calendar.import.nothing'));
    const rows = events.map((raw, index) => {
      const event = importable(raw, 'x') as unknown as CalendarEvent;
      const uid = typeof raw.uid === 'string' ? raw.uid : '';
      return { key: `${index}-${uid}`, event: { ...event, id: `import-${index}` }, raw };
    });
    setParsed(rows);
    setChosen(new Set(rows.map((row) => row.key)));
  }

  async function readFile(file: File | undefined) {
    if (!file || !info) return;
    setBusy(true);
    setError(null);
    try {
      const uploaded = await getEngine().upload(info.account, file);
      await parseBlob(info.account, uploaded.blobId);
    } catch (failure) {
      setError(failure instanceof Error && !('code' in failure) ? failure.message : failureText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function readUrl() {
    const feed = feedUrl(url);
    if (!feed || !info) {
      setError(t('calendar.import.badUrl'));
      throw new Error('url');
    }
    setError(null);
    try {
      const blobId = await importFromUrl(feed, info.account);
      await parseBlob(info.account, blobId);
    } catch (failure) {
      setError(importError(failure));
      throw failure;
    }
  }

  async function save() {
    if (!info || !parsed) return;
    const picked = parsed.filter((row) => chosen.has(row.key));
    if (!picked.length) {
      setError(t('calendar.import.noneChosen'));
      throw new Error('none');
    }
    const create = Object.fromEntries(picked.map((row, index) => [`i${index}`, importable(row.raw, info.calendar.id)]));
    const handle = getEngine().change({ ...eventWhere(info.account), create, args: { sendSchedulingMessages: false }, label: t('calendar.change.import') });
    toast({ message: t('calendar.import.done', { n: picked.length }), undo: () => handle.undo() });
    void handle.done.catch((failure: unknown) => toast({ message: failureText(failure), tone: 'error' }));
    await handle.queued;
    onClose();
  }

  const options: ChoiceOption<string>[] = writable.map((item) => ({ value: item.key, label: item.shared ? `${item.name} · ${item.accountName}` : item.name }));
  const all = parsed !== null && chosen.size === parsed.length;

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('calendar.import.title')}
      size="md"
      variant="sheet"
      dismissable={parsed === null}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('calendar.cancel')}
          </Button>
          {parsed ? (
            <Button variant="primary" icon="upload" onClick={save} onError={() => undefined} disabled={!chosen.size}>
              {t('calendar.import.save', { n: chosen.size })}
            </Button>
          ) : null}
        </>
      }
    >
      <div class="flex flex-col gap-3">
        <p class="text-fg-muted text-sm">{t('calendar.import.intro')}</p>
        <Select<string> label={t('calendar.import.into')} options={options} value={target} onChange={setTarget} />
        {error ? (
          <p class="text-fg-error flex items-center gap-2 text-sm" role="alert">
            <Icon name="circle-alert" size={16} />
            {error}
          </p>
        ) : null}
        {parsed === null ? (
          <>
            <Tabs
              idBase="cal-import"
              label={t('calendar.import.from')}
              value={tab}
              onChange={setTab}
              variant="pill"
              items={[
                { id: 'file', label: t('calendar.import.fromFile'), icon: 'file' },
                { id: 'url', label: t('calendar.import.fromUrl'), icon: 'link' },
              ]}
            />
            <TabPanel idBase="cal-import" id="file" active={tab === 'file'} class="flex flex-col gap-2">
              <input ref={fileInput} type="file" accept=".ics,text/calendar" class="sr-only" tabIndex={-1} aria-hidden="true" onChange={(event) => void readFile(event.currentTarget.files?.[0])} />
              <Button icon="upload" busy={busy} disabled={!info} onClick={() => fileInput.current?.click()}>
                {t('calendar.import.chooseFile')}
              </Button>
              {busy ? <Spinner size="sm" label={t('calendar.import.reading')} /> : null}
            </TabPanel>
            <TabPanel idBase="cal-import" id="url" active={tab === 'url'} class="flex flex-col gap-2">
              {urlMissing ? (
                <p class="text-fg-warning text-sm">{t('calendar.import.urlMissing')}</p>
              ) : (
                <>
                  <TextField label={t('calendar.import.url')} type="url" placeholder="https:// · webcal://" value={url} onValue={setUrl} />
                  <Button icon="download" disabled={!url.trim() || !info} onClick={readUrl} onError={() => undefined}>
                    {t('calendar.import.fetch')}
                  </Button>
                </>
              )}
            </TabPanel>
          </>
        ) : (
          <section aria-label={t('calendar.import.events')} class="flex flex-col gap-2">
            <Check
              label={t('calendar.import.all', { n: parsed.length })}
              checked={all}
              indeterminate={!all && chosen.size > 0}
              onChange={(on) => setChosen(on ? new Set(parsed.map((row) => row.key)) : new Set())}
            />
            <ul class="cal-import-list">
              {parsed.map((row) => {
                const span = eventSpan(row.event, zone);
                return (
                  <li key={row.key}>
                    <Check
                      label={row.event.title || t('calendar.untitled')}
                      description={[spanText({ ...span, allDay: Boolean(row.event.showWithoutTime) }, zone, locale), isRecurring(row.event) ? describeRules(rulesOf(row.event), row.event.start) : '']
                        .filter(Boolean)
                        .join(' · ')}
                      checked={chosen.has(row.key)}
                      onChange={(on) => {
                        const next = new Set(chosen);
                        if (on) next.add(row.key);
                        else next.delete(row.key);
                        setChosen(next);
                      }}
                    />
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </Dialog>
  );
}
