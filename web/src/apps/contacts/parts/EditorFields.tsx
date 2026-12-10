// The editor's repeating parts: emails, phones, websites and addresses, each
// with its kind ("Mobile", "Work"), and the company field's suggestions.
import { useMemo } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Select, TextField } from '@kit/field';
import { t } from '@shell';
import { kindOptions } from '../format';
import { addressLayout, COUNTRY_CODES, countryName, type AddressField } from '../model/address';
import { foldText } from '../model/card';
import { emptyAddress, emptyRow, type AddressRow, type EntryKindChoice, type EntryRow } from '../model/form';

type RowKind = 'email' | 'phone' | 'link';

const ROW_TEXT: Readonly<Record<RowKind, { label: `contacts.${string}`; add: `contacts.${string}`; remove: `contacts.${string}`; type: 'email' | 'tel' | 'url'; first: EntryKindChoice }>> = {
  email: { label: 'contacts.editor.email', add: 'contacts.editor.addEmail', remove: 'contacts.editor.removeEmail', type: 'email', first: 'work' },
  phone: { label: 'contacts.editor.phone', add: 'contacts.editor.addPhone', remove: 'contacts.editor.removePhone', type: 'tel', first: 'mobile' },
  link: { label: 'contacts.editor.website', add: 'contacts.editor.addWebsite', remove: 'contacts.editor.removeWebsite', type: 'url', first: 'other' },
};

function replaceAt<T>(list: readonly T[], index: number, item: T): T[] {
  return list.map((old, at) => (at === index ? item : old));
}

function EntryEditor({ kind, row, index, error, onChange, onRemove }: Readonly<{ kind: RowKind; row: EntryRow; index: number; error: string | null; onChange: (row: EntryRow) => void; onRemove: () => void }>) {
  const text = ROW_TEXT[kind];
  return (
    <div class="contacts-entry">
      {kind === 'link' ? null : (
        <Select
          label={t('contacts.editor.kindOf', { field: t(text.label), number: index + 1 })}
          hideLabel
          size="sm"
          options={kindOptions(kind === 'phone')}
          value={row.kind}
          onChange={(value) => onChange({ ...row, kind: value, kindTouched: true })}
          class="contacts-entry-kind"
        />
      )}
      {row.kind === 'custom' && kind !== 'link' ? (
        <TextField label={t('contacts.editor.customLabel')} hideLabel placeholder={t('contacts.editor.customLabel')} size="sm" value={row.label} onValue={(label) => onChange({ ...row, label, kindTouched: true })} class="contacts-entry-label" />
      ) : null}
      <TextField
        label={t('contacts.editor.valueOf', { field: t(text.label), number: index + 1 })}
        hideLabel
        type={text.type}
        size="sm"
        value={row.value}
        error={error}
        onValue={(value) => onChange({ ...row, value })}
        class="contacts-entry-value"
      />
      <IconButton icon="x" size="sm" variant="ghost" label={t(text.remove)} onClick={onRemove} />
    </div>
  );
}

export function EntryList({ kind, rows, errors, onChange }: Readonly<{ kind: RowKind; rows: readonly EntryRow[]; errors?: ReadonlySet<number>; onChange: (rows: EntryRow[]) => void }>) {
  const text = ROW_TEXT[kind];
  const invalid = t('contacts.editor.badEmail');
  return (
    <fieldset class="contacts-fieldset">
      <legend class="contacts-legend">{t(text.label)}</legend>
      {rows.map((row, index) => (
        <EntryEditor
          key={row.key || `new-${index}`}
          kind={kind}
          row={row}
          index={index}
          error={errors?.has(index) ? invalid : null}
          onChange={(next) => onChange(replaceAt(rows, index, next))}
          onRemove={() => onChange(rows.filter((_, at) => at !== index))}
        />
      ))}
      <Button size="sm" variant="ghost" icon="plus" onClick={() => onChange([...rows, emptyRow(rows.length ? 'other' : text.first)])}>
        {t(text.add)}
      </Button>
    </fieldset>
  );
}

const FIELD_LABELS: Readonly<Record<AddressField, `contacts.${string}`>> = {
  street: 'contacts.address.street',
  extra: 'contacts.address.extra',
  locality: 'contacts.address.locality',
  region: 'contacts.address.region',
  postcode: 'contacts.address.postcode',
  country: 'contacts.address.countryText',
};

function useCountries(locale: string): { value: string; label: string }[] {
  return useMemo(() => {
    const collator = new Intl.Collator(locale);
    const list = COUNTRY_CODES.map((code) => ({ value: code, label: countryName(code, locale) })).sort((a, b) => collator.compare(a.label, b.label));
    return [{ value: '', label: t('contacts.address.noCountry') }, ...list];
  }, [locale]);
}

function AddressEditor({ row, index, locale, onChange, onRemove }: Readonly<{ row: AddressRow; index: number; locale: string; onChange: (row: AddressRow) => void; onRemove: () => void }>) {
  const countries = useCountries(locale);
  const layout = addressLayout(row.countryCode).filter((line) => !line.includes('country'));
  const setField = (field: AddressField, value: string) => onChange({ ...row, fields: { ...row.fields, [field]: value } });
  return (
    <div class="contacts-address-editor" role="group" aria-label={t('contacts.editor.addressNumber', { number: index + 1 })}>
      <div class="contacts-entry">
        <Select
          label={t('contacts.editor.kindOf', { field: t('contacts.editor.address'), number: index + 1 })}
          hideLabel
          size="sm"
          options={kindOptions(false)}
          value={row.kind}
          onChange={(kind) => onChange({ ...row, kind, kindTouched: true })}
          class="contacts-entry-kind"
        />
        <Select
          label={t('contacts.address.country')}
          hideLabel
          size="sm"
          options={countries}
          value={row.countryCode}
          onChange={(countryCode) => onChange({ ...row, countryCode, fields: { ...row.fields, country: countryCode ? countryName(countryCode, locale) : row.fields.country } })}
          class="contacts-entry-value"
        />
        <IconButton icon="x" size="sm" variant="ghost" label={t('contacts.editor.removeAddress')} onClick={onRemove} />
      </div>
      {row.kind === 'custom' ? <TextField label={t('contacts.editor.customLabel')} size="sm" value={row.label} onValue={(label) => onChange({ ...row, label, kindTouched: true })} /> : null}
      {layout.map((line) => (
        <div key={line.join('-')} class="contacts-address-line">
          {line.map((field) => (
            <TextField key={field} label={t(FIELD_LABELS[field])} size="sm" value={row.fields[field]} onValue={(value) => setField(field, value)} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function AddressList({ rows, locale, defaultCountry, onChange }: Readonly<{ rows: readonly AddressRow[]; locale: string; defaultCountry: string; onChange: (rows: AddressRow[]) => void }>) {
  return (
    <fieldset class="contacts-fieldset">
      <legend class="contacts-legend">{t('contacts.editor.addresses')}</legend>
      {rows.map((row, index) => (
        <AddressEditor
          key={row.key || `new-${index}`}
          row={row}
          index={index}
          locale={locale}
          onChange={(next) => onChange(replaceAt(rows, index, next))}
          onRemove={() => onChange(rows.filter((_, at) => at !== index))}
        />
      ))}
      <Button size="sm" variant="ghost" icon="plus" onClick={() => onChange([...rows, emptyAddress(defaultCountry)])}>
        {t('contacts.editor.addAddress')}
      </Button>
    </fieldset>
  );
}

/** Companies already in your contacts that start with (or contain) what's typed. */
export function CompanySuggestions({ text, companies, onPick }: Readonly<{ text: string; companies: readonly string[]; onPick: (company: string) => void }>) {
  const typed = foldText(text.trim());
  if (!typed) return null;
  const matches = companies.filter((company) => foldText(company) !== typed && foldText(company).includes(typed)).slice(0, 4);
  if (!matches.length) return null;
  return (
    <div class="contacts-suggestions" role="group" aria-label={t('contacts.editor.companySuggestions')}>
      {matches.map((company) => (
        <Chip key={company} label={company} icon="building" size="sm" onClick={() => onPick(company)} />
      ))}
    </div>
  );
}
