// Import contacts from a vCard (2.1, 3.0, 4.0; Apple, Android, Google,
// Outlook) or CSV file. CSV columns are matched to fields by their names,
// and can be matched by hand. Duplicates are skipped, update the existing
// contact, or are added anyway.
import { useMemo, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { RadioGroup, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { targetBook, useContacts, writableBooks, type ContactsData } from '../context';
import { createMany, patchCards } from '../data/changes';
import { countText } from '../format';
import { cardName, type CardDraft } from '../model/card';
import { CSV_FIELDS, csvCards, readCsv, type CsvField, type CsvImport, type CsvMapping, type CsvTarget } from '../model/csv';
import { planImport, type DuplicateMode, type ImportPlan } from '../model/importing';
import { decodeFile, parseVcards } from '../model/vcard';

const FILE_LIMIT = 30_000_000;

interface Loaded {
  readonly name: string;
  readonly vcards: CardDraft[] | null;
  readonly csv: CsvImport | null;
  readonly broken: number;
  readonly skippedPhotos: number;
}

export async function readImportFile(file: Blob & { readonly name: string }): Promise<Loaded> {
  const text = decodeFile(new Uint8Array(await file.arrayBuffer()));
  if (/BEGIN:VCARD/iu.test(text.slice(0, 4096))) {
    const parsed = parseVcards(text);
    return { name: file.name, vcards: parsed.cards, csv: null, broken: parsed.broken, skippedPhotos: parsed.skippedPhotos };
  }
  const csv = readCsv(text);
  return { name: file.name, vcards: null, csv, broken: 0, skippedPhotos: 0 };
}

const ADDRESS_PART = new Set<CsvField>(['street', 'extra', 'pobox', 'city', 'region', 'postcode', 'country', 'addressFull']);
const OWN_SLOT = new Set<CsvField>(['email', 'phone', 'website', 'im']);

/** The target for a column whose field was picked by hand. */
export function manualTarget(field: CsvField, column: number): CsvTarget {
  if (OWN_SLOT.has(field)) return { field, slot: `column-${column}` };
  if (ADDRESS_PART.has(field)) return { field, slot: 'manual-address' };
  return { field };
}

function Mapping({ csv, mapping, onChange }: Readonly<{ csv: CsvImport; mapping: CsvMapping; onChange: (mapping: CsvMapping) => void }>) {
  const options = CSV_FIELDS.map((field) => ({ value: field, label: t(`contacts.csv.field.${field}`) }));
  const example = (column: number) => csv.rows.map((row) => row[column]?.trim() ?? '').find(Boolean) ?? '';
  return (
    <div class="contacts-mapping">
      <p class="text-sm">{t(`contacts.import.format.${mapping.format}`)}</p>
      <div class="contacts-mapping-scroll">
        <table class="contacts-mapping-table">
          <thead>
            <tr>
              <th scope="col">{t('contacts.import.column')}</th>
              <th scope="col">{t('contacts.import.example')}</th>
              <th scope="col">{t('contacts.import.importAs')}</th>
            </tr>
          </thead>
          <tbody>
            {csv.headers.map((header, column) => (
              <tr key={`${column}-${header}`}>
                <th scope="row">{header || t('contacts.import.unnamed', { number: column + 1 })}</th>
                <td class="text-fg-muted">{example(column)}</td>
                <td>
                  <Select
                    label={t('contacts.import.importAsColumn', { column: header || String(column + 1) })}
                    hideLabel
                    size="sm"
                    options={options}
                    value={mapping.columns[column]?.field ?? 'ignore'}
                    onChange={(field) => onChange({ ...mapping, columns: mapping.columns.map((target, at) => (at === column ? manualTarget(field, column) : target)) })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Summary({ plan, loaded, broken }: Readonly<{ plan: ImportPlan; loaded: Loaded; broken: number }>) {
  const lines = [
    countText(plan.create.length, 'contacts.import.newOne', 'contacts.import.newMany'),
    plan.update.length ? countText(plan.update.length, 'contacts.import.updateOne', 'contacts.import.updateMany') : '',
    plan.skipped ? countText(plan.skipped, 'contacts.import.skipOne', 'contacts.import.skipMany') : '',
    plan.unchanged ? countText(plan.unchanged, 'contacts.import.unchangedOne', 'contacts.import.unchangedMany') : '',
    broken ? countText(broken, 'contacts.import.brokenOne', 'contacts.import.brokenMany') : '',
    loaded.skippedPhotos ? countText(loaded.skippedPhotos, 'contacts.import.photoOne', 'contacts.import.photoMany') : '',
  ].filter(Boolean);
  return (
    <div class="contacts-import-summary" aria-live="polite">
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {plan.create.length ? (
        <p class="text-sm text-fg-muted">
          {plan.create
            .slice(0, 5)
            .map((card) => cardName(card))
            .join(', ')}
          {plan.create.length > 5 ? '…' : ''}
        </p>
      ) : null}
    </div>
  );
}

function Picker({ onLoaded }: Readonly<{ onLoaded: (loaded: Loaded) => void }>) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > FILE_LIMIT) {
      setError(t('contacts.import.tooBig'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const loaded = await readImportFile(file);
      if (!loaded.vcards?.length && !loaded.csv?.rows.length) setError(t('contacts.import.nothing'));
      else onLoaded(loaded);
    } catch {
      setError(t('contacts.import.unreadable'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      class="contacts-drop"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void load(event.dataTransfer?.files[0]);
      }}
    >
      <Icon name="upload" size={32} class="text-fg-muted" />
      <p>{t('contacts.import.choose')}</p>
      <p class="text-sm text-fg-muted">{t('contacts.import.formats')}</p>
      <Button variant="primary" icon="file" busy={busy} onClick={() => input.current?.click()}>
        {t('contacts.import.pick')}
      </Button>
      {error ? (
        <p class="text-fg-error text-sm" role="alert">
          {error}
        </p>
      ) : null}
      <input
        ref={input}
        type="file"
        accept=".vcf,.vcard,.csv,text/vcard,text/x-vcard,text/csv"
        class="contacts-file-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => void load(event.currentTarget.files?.[0])}
      />
    </div>
  );
}

async function runImport(data: ContactsData, plan: ImportPlan, onProgress: (done: number) => void): Promise<number> {
  const label = t('contacts.import.label');
  const created = await createMany(data.account, plan.create, label, onProgress);
  if (plan.update.length) await patchCards(data.account, Object.fromEntries(plan.update.map((item) => [item.id, item.patch])), label)?.done;
  return created;
}

export function ImportDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const books = writableBooks(data.books.books);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [mapping, setMapping] = useState<CsvMapping | null>(null);
  const [mode, setMode] = useState<DuplicateMode>('skip');
  const [picked, setBook] = useState('');
  const book = targetBook(data, picked);
  const [progress, setProgress] = useState<number | null>(null);

  const parsed = useMemo(() => {
    if (!loaded) return { cards: [] as CardDraft[], broken: 0 };
    if (loaded.vcards) return { cards: loaded.vcards, broken: loaded.broken };
    return loaded.csv ? csvCards(loaded.csv, mapping ?? loaded.csv.mapping) : { cards: [], broken: 0 };
  }, [loaded, mapping]);
  const plan = useMemo(() => planImport(data.cards.cards, parsed.cards.map((card) => ({ ...card, addressBookIds: { [book]: true } })), mode), [data.cards.cards, parsed, mode, book]);

  const start = async () => {
    const total = plan.create.length;
    setProgress(0);
    try {
      const created = await runImport(data, plan, setProgress);
      toast({ message: countText(created + plan.update.length, 'contacts.import.doneOne', 'contacts.import.doneMany'), tone: 'success' });
      onClose();
    } catch {
      toast({ message: t('contacts.import.failed'), tone: 'error' });
      setProgress(null);
    }
    return total;
  };

  const ready = loaded !== null && (plan.create.length > 0 || plan.update.length > 0) && !!book;
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('contacts.import.title')}
      description={loaded ? loaded.name : undefined}
      size="lg"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      dismissable={progress === null}
      footer={
        <>
          {loaded ? (
            <Button variant="ghost" disabled={progress !== null} onClick={() => setLoaded(null)}>
              {t('contacts.import.another')}
            </Button>
          ) : null}
          <Button variant="ghost" disabled={progress !== null} onClick={onClose}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="upload" disabled={!ready} busy={progress !== null} onClick={start}>
            {progress === null ? t('contacts.import.start') : t('contacts.import.progress', { done: progress, total: plan.create.length })}
          </Button>
        </>
      }
    >
      {loaded ? null : (
        <Picker
          onLoaded={(next) => {
            setLoaded(next);
            setMapping(next.csv?.mapping ?? null);
          }}
        />
      )}
      {loaded?.csv && mapping ? <Mapping csv={loaded.csv} mapping={mapping} onChange={setMapping} /> : null}
      {loaded ? (
        <div class="contacts-import-options">
          {books.length > 1 ? <Select label={t('contacts.import.book')} options={books.map((item) => ({ value: item.id, label: item.name }))} value={book} onChange={setBook} /> : null}
          <RadioGroup
            label={t('contacts.import.duplicates')}
            options={[
              { value: 'skip', label: t('contacts.import.skip'), description: t('contacts.import.skipHint') },
              { value: 'update', label: t('contacts.import.update'), description: t('contacts.import.updateHint') },
              { value: 'add', label: t('contacts.import.add'), description: t('contacts.import.addHint') },
            ]}
            value={mode}
            onChange={setMode}
          />
          <Summary plan={plan} loaded={loaded} broken={parsed.broken} />
        </div>
      ) : null}
    </Dialog>
  );
}
