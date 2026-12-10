// New and edit contact: name parts, work, ways to reach them, addresses laid
// out the way their country writes them, dates, notes and categories. Saving
// sends only what changed; fields the form doesn't show stay as they were.
import { useMemo, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup, Select, TextArea, TextField } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { DateField, type PlainDate } from '@kit/datetime';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { targetBook, useContacts, writableBooks, type ContactsData } from '../context';
import { fetchDefaultBook } from '../data/books';
import { createCard, updateCard } from '../data/changes';
import { PHOTO_FILE_LIMIT, uploadPhoto } from '../data/photos';
import { countryCodeFor } from '../model/address';
import { cardName, type Card, type CardDraft, type PartialDate } from '../model/card';
import { facetsOf } from '../model/filters';
import { cardFromForm, formErrors, formFromCard, type CardForm } from '../model/form';
import { AddressList, CompanySuggestions, EntryList } from './EditorFields';
import { PhotoButton } from './PhotoButton';

/** The country new addresses start in: the region of the browser's language ("en-IN"). */
function guessCountry(): string {
  return /-([A-Z]{2})\b/u.exec(navigator.language)?.[1] ?? '';
}

function toPlain(date: PartialDate | null): PlainDate | null {
  if (!date?.month || !date.day) return null;
  return { year: date.year ?? 2000, month: date.month, day: date.day };
}

function DateRow({ label, value, onValue }: Readonly<{ label: string; value: PartialDate | null; onValue: (date: PartialDate | null) => void }>) {
  const noYear = value !== null && !value.year;
  return (
    <div class="contacts-date-row">
      <DateField label={label} value={toPlain(value)} prefer="past" onValue={(date) => onValue(date ? { year: noYear ? undefined : date.year, month: date.month, day: date.day } : null)} />
      <Check
        label={t('contacts.editor.noYear')}
        size="sm"
        checked={noYear}
        disabled={value === null}
        onChange={(checked) => value && onValue({ ...value, year: checked ? undefined : (toPlain(value)?.year ?? 2000) })}
      />
    </div>
  );
}

function Categories({ form, all, set }: Readonly<{ form: CardForm; all: readonly string[]; set: (change: Partial<CardForm>) => void }>) {
  const [word, setWord] = useState('');
  const words = [...new Set([...all, ...form.categories])];
  const toggle = (name: string) => set({ categories: form.categories.includes(name) ? form.categories.filter((item) => item !== name) : [...form.categories, name] });
  const add = () => {
    const name = word.trim();
    if (name && !form.categories.includes(name)) set({ categories: [...form.categories, name] });
    setWord('');
  };
  return (
    <fieldset class="contacts-fieldset">
      <legend class="contacts-legend">{t('contacts.editor.categories')}</legend>
      {words.length ? (
        <div class="contacts-chip-row">
          {words.map((name) => (
            <Chip key={name} label={name} icon="tag" size="sm" selected={form.categories.includes(name)} onClick={() => toggle(name)} />
          ))}
        </div>
      ) : null}
      <div class="contacts-entry">
        <TextField
          label={t('contacts.editor.newCategory')}
          hideLabel
          placeholder={t('contacts.editor.newCategory')}
          size="sm"
          value={word}
          onValue={setWord}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            add();
          }}
          class="contacts-entry-value"
        />
        <Button size="sm" variant="ghost" icon="plus" disabled={!word.trim()} onClick={add}>
          {t('contacts.editor.addCategory')}
        </Button>
      </div>
    </fieldset>
  );
}

function NameFields({ form, set, nameError }: Readonly<{ form: CardForm; set: (change: Partial<CardForm>) => void; nameError: string | null }>) {
  if (form.org) {
    return <TextField label={t('contacts.editor.orgName')} value={form.full} error={nameError} onValue={(full) => set({ full, fullTouched: true })} autoFocus />;
  }
  return (
    <>
      <div class="contacts-name-grid">
        <TextField label={t('contacts.editor.prefix')} size="sm" value={form.prefix} onValue={(prefix) => set({ prefix })} class="contacts-name-short" />
        <TextField label={t('contacts.editor.given')} value={form.given} error={nameError} onValue={(given) => set({ given })} autoFocus />
        <TextField label={t('contacts.editor.middle')} value={form.middle} onValue={(middle) => set({ middle })} />
        <TextField label={t('contacts.editor.surname')} value={form.surname} onValue={(surname) => set({ surname })} />
        <TextField label={t('contacts.editor.suffix')} size="sm" value={form.suffix} onValue={(suffix) => set({ suffix })} class="contacts-name-short" />
      </div>
      <div class="contacts-name-grid">
        <TextField label={t('contacts.editor.displayName')} hint={t('contacts.editor.displayNameHint')} value={form.full} onValue={(full) => set({ full, fullTouched: true })} />
        <TextField label={t('contacts.editor.nickname')} value={form.nickname} onValue={(nickname) => set({ nickname })} />
        <TextField label={t('contacts.editor.pronouns')} placeholder={t('contacts.editor.pronounsExample')} value={form.pronouns} onValue={(pronouns) => set({ pronouns })} />
      </div>
    </>
  );
}

function WorkFields({ form, set, companies }: Readonly<{ form: CardForm; set: (change: Partial<CardForm>) => void; companies: readonly string[] }>) {
  if (form.org) return null;
  return (
    <fieldset class="contacts-fieldset">
      <legend class="contacts-legend">{t('contacts.editor.work')}</legend>
      <div class="contacts-name-grid">
        <div>
          <TextField label={t('contacts.editor.company')} value={form.company} onValue={(company) => set({ company })} autoComplete="organization" />
          <CompanySuggestions text={form.company} companies={companies} onPick={(company) => set({ company })} />
        </div>
        <TextField label={t('contacts.editor.department')} value={form.department} onValue={(department) => set({ department })} />
        <TextField label={t('contacts.editor.jobTitle')} value={form.jobTitle} onValue={(jobTitle) => set({ jobTitle })} autoComplete="organization-title" />
      </div>
    </fieldset>
  );
}

function NewPhoto({ file, onFile }: Readonly<{ file: File | null; onFile: (file: File | null) => void }>) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div class="contacts-entry">
      <Button size="sm" variant="secondary" icon="camera" onClick={() => input.current?.click()}>
        {file ? t('contacts.photo.change') : t('contacts.photo.add')}
      </Button>
      {file ? (
        <>
          <span class="text-sm text-fg-muted">{file.name}</span>
          <Button size="sm" variant="ghost" onClick={() => onFile(null)}>
            {t('contacts.photo.remove')}
          </Button>
        </>
      ) : null}
      <input
        ref={input}
        type="file"
        accept="image/*"
        class="contacts-file-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = event.currentTarget.files?.[0] ?? null;
          if (picked && (!picked.type.startsWith('image/') || picked.size > PHOTO_FILE_LIMIT)) toast({ message: t('contacts.photo.notImage'), tone: 'error' });
          else onFile(picked);
        }}
      />
    </div>
  );
}

async function saveNew(data: ContactsData, draft: CardDraft, photo: File | null): Promise<void> {
  let card = draft;
  if (photo) {
    try {
      card = { ...card, ...(await uploadPhoto(data.account, null, photo)) };
    } catch {
      toast({ message: t('contacts.photo.failed'), tone: 'error' });
    }
  }
  const name = cardName(card);
  const created = createCard(data.account, card, t('contacts.toast.created', { name }));
  await created.handle.queued;
  toast({ message: t('contacts.toast.created', { name }), tone: 'success' });
  data.open(created.pendingId);
  void created.id.then((id) => id && data.open(id, true)).catch(() => toast({ message: t('contacts.error.save'), tone: 'error' }));
}

async function saveEdit(data: ContactsData, before: Card, after: CardDraft): Promise<void> {
  const name = cardName(after);
  const handle = updateCard(data.account, before, after, t('contacts.toast.saved', { name }));
  if (!handle) return;
  await handle.queued;
  toast({ message: t('contacts.toast.saved', { name }), undo: () => handle.undo() });
}

export function Editor({ cardId, org, preset, onClose }: Readonly<{ cardId: string | null; org?: boolean; preset?: CardDraft; onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const [initial] = useState<Card | null>(() => (cardId ? (data.cards.byId.get(cardId) ?? null) : null));
  const [form, setForm] = useState<CardForm>(() => ({ ...formFromCard(initial ?? preset ?? null, targetBook(data)), ...(org ? { org: true } : {}) }));
  const [photo, setPhoto] = useState<File | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const set = (change: Partial<CardForm>) => setForm((before) => ({ ...before, ...change }));
  const facets = useMemo(() => facetsOf(data.cards.cards, data.locale), [data.cards.cards, data.locale]);
  const errors = formErrors(form, { nameNeeded: t('contacts.editor.nameNeeded') });
  const books = writableBooks(data.books.books);
  const country = useMemo(() => countryCodeFor(guessCountry()), []);

  const save = async () => {
    if (errors.name || errors.emails.size) {
      setShowErrors(true);
      throw new Error('invalid');
    }
    // The books may have loaded after the form opened: a new card goes to the default one.
    const book = targetBook(data, form.book) || (initial ? '' : ((await fetchDefaultBook(data.account)) ?? ''));
    if (!initial && !book) {
      toast({ message: t('contacts.error.noBook'), tone: 'error' });
      throw new Error('no book');
    }
    const after = cardFromForm({ ...form, book }, initial ?? preset ?? null);
    if (initial) await saveEdit(data, initial, after);
    else await saveNew(data, after, photo);
    onClose();
  };

  let title = t('contacts.editor.newTitle');
  if (initial) title = t('contacts.editor.editTitle', { name: cardName(initial) });
  else if (form.org) title = t('contacts.editor.newOrgTitle');

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      size="lg"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="check" onClick={save}>
            {t('contacts.editor.save')}
          </Button>
        </>
      }
    >
      <form
        class="contacts-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void save().catch(() => undefined);
        }}
      >
        <div class="contacts-editor-top">
          <RadioGroup
            label={t('contacts.editor.kind')}
            options={[
              { value: 'person', label: t('contacts.editor.person') },
              { value: 'org', label: t('contacts.editor.organization') },
            ]}
            value={form.org ? 'org' : 'person'}
            onChange={(value) => set({ org: value === 'org' })}
            class="contacts-kind"
          />
          {initial ? <PhotoButton card={initial} /> : <NewPhoto file={photo} onFile={setPhoto} />}
        </div>
        <NameFields form={form} set={set} nameError={showErrors ? errors.name : null} />
        <WorkFields form={form} set={set} companies={facets.companies.map((facet) => facet.value)} />
        <EntryList kind="email" rows={form.emails} errors={showErrors ? errors.emails : undefined} onChange={(emails) => set({ emails })} />
        <EntryList kind="phone" rows={form.phones} onChange={(phones) => set({ phones })} />
        <AddressList rows={form.addresses} locale={data.locale} defaultCountry={country} onChange={(addresses) => set({ addresses })} />
        <EntryList kind="link" rows={form.links} onChange={(links) => set({ links })} />
        <fieldset class="contacts-fieldset">
          <legend class="contacts-legend">{t('contacts.editor.dates')}</legend>
          <DateRow label={t('contacts.date.birthday')} value={form.birthday} onValue={(birthday) => set({ birthday })} />
          <DateRow label={t('contacts.date.anniversary')} value={form.anniversary} onValue={(anniversary) => set({ anniversary })} />
        </fieldset>
        <TextArea label={t('contacts.editor.notes')} value={form.note} onValue={(note) => set({ note })} maxRows={8} />
        <Categories form={form} all={facets.categories.map((facet) => facet.value)} set={set} />
        {books.length > 1 ? <Select label={t('contacts.editor.book')} options={books.map((book) => ({ value: book.id, label: book.name }))} value={targetBook(data, form.book)} onChange={(book) => set({ book })} /> : null}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
