// Search options: the query as a form (chips for unread, starred, attachments
// and no tags; from, to, subject and words; a date, a size, a folder; where to
// look). Search writes the same query language the box takes, so the box
// shows what the form made.
import { useMemo, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { DateField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { RadioGroup, Select, TextField, type ChoiceOption } from '@kit/field';
import type { MessageKey } from '@contracts/ui';
import { fromISODate, toISODate, todayIn } from '@lib/time';
import { t } from '@shell';
import { flattenTree, mailboxName, mailboxPath, type MailboxSet } from '../data/mailboxes';
import type { SearchScope } from '../state/route';
import { DATE_PRESETS, EMPTY_FORM, readFilters, writeFilters, type DatePreset, type FilterForm, type SizeChoice } from './filters';

const SIZE_VALUES = ['100KB', '500KB', '1MB', '5MB', '10MB', '25MB'] as const;

const DATE_LABELS: Readonly<Record<DatePreset, MessageKey>> = {
  any: 'mail.search.date.any',
  today: 'mail.search.date.today',
  '7d': 'mail.search.date.week',
  '30d': 'mail.search.date.month',
  '6m': 'mail.search.date.halfYear',
  '1y': 'mail.search.date.year',
  custom: 'mail.search.date.custom',
};

const SIZE_LABELS: Readonly<Record<SizeChoice, MessageKey>> = {
  any: 'mail.search.size.any',
  larger: 'mail.search.size.larger',
  smaller: 'mail.search.size.smaller',
};

const FLAGS = [
  { key: 'unread', label: 'mail.search.flag.unread', icon: 'mail' },
  { key: 'starred', label: 'mail.search.flag.starred', icon: 'star' },
  { key: 'attachment', label: 'mail.search.flag.attachment', icon: 'paperclip' },
  { key: 'noTags', label: 'mail.search.flag.noTags', icon: 'tag' },
  { key: 'mentions', label: 'mail.search.flag.mentions', icon: 'at-sign' },
] as const satisfies readonly { key: keyof FilterForm; label: MessageKey; icon: string }[];

type Flag = (typeof FLAGS)[number]['key'];

function flip(form: FilterForm, flag: Flag): FilterForm {
  switch (flag) {
    case 'unread':
      return { ...form, unread: !form.unread };
    case 'starred':
      return { ...form, starred: !form.starred };
    case 'attachment':
      return { ...form, attachment: !form.attachment };
    case 'noTags':
      return { ...form, noTags: !form.noTags };
    case 'mentions':
      return { ...form, mentions: !form.mentions };
  }
}

/** Folders to search in: what in: takes for each (a role, else the path), and the name shown. */
export function folderOptions(set: MailboxSet | undefined, current: string): ChoiceOption<string>[] {
  const options: ChoiceOption<string>[] = [{ value: '', label: t('mail.search.anyFolder') }];
  for (const node of flattenTree(set?.tree ?? [])) {
    const box = node.mailbox;
    const value = box.role ?? mailboxPath(box, set?.byId ?? new Map());
    options.push({ value, label: `${' '.repeat(node.depth)}${mailboxName(box)}` });
  }
  const typed = current.trim();
  if (typed && !options.some((option) => option.value.toLowerCase() === typed.toLowerCase())) options.push({ value: typed, label: typed });
  return options;
}

export interface FilterPanelProps {
  readonly text: string;
  readonly scope: SearchScope;
  /** "This folder" can be picked (a folder is open). */
  readonly canScopeFolder: boolean;
  readonly set: MailboxSet | undefined;
  readonly onClose: () => void;
  readonly onSearch: (text: string, scope: SearchScope) => void;
}

export function FilterPanel({ text, scope: startScope, canScopeFolder, set, onClose, onSearch }: Readonly<FilterPanelProps>) {
  const today = todayIn();
  const [form, setForm] = useState<FilterForm>(() => readFilters(text, today));
  const [scope, setScope] = useState<SearchScope>(startScope === 'folder' && !canScopeFolder ? 'mail' : startScope);
  const put = (patch: Partial<FilterForm>) => setForm((was) => ({ ...was, ...patch }));
  const query = writeFilters(form);
  const folders = useMemo(() => folderOptions(set, form.folder), [set, form.folder]);
  const matchedFolder = folders.find((option) => option.value.toLowerCase() === form.folder.trim().toLowerCase())?.value ?? '';
  const scopes: ChoiceOption<SearchScope>[] = [
    { value: 'mail', label: t('mail.search.scope.mail'), description: t('mail.search.scope.mailHint') },
    { value: 'everything', label: t('mail.search.scope.everything'), description: t('mail.search.scope.everythingHint') },
    { value: 'folder', label: t('mail.search.scope.folder'), disabled: !canScopeFolder, ...(canScopeFolder ? {} : { description: t('mail.search.scope.folderNone') }) },
  ];
  const after = fromISODate(form.after);
  const before = fromISODate(form.before);
  const rangeWrong = !!after && !!before && form.after > form.before;

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('mail.search.options')}
      size="md"
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" icon="x" onClick={() => setForm(EMPTY_FORM)} disabled={!query}>
            {t('mail.search.clearForm')}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.picker.cancel')}
          </Button>
          <Button variant="primary" icon="search" disabled={rangeWrong} onClick={() => onSearch(query, scope)}>
            {t('mail.search.run')}
          </Button>
        </>
      }
    >
      <form
        class="mail-filter-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!rangeWrong) onSearch(query, scope);
        }}
      >
        <div class="mail-filter-chips" role="group" aria-label={t('mail.search.flags')}>
          {FLAGS.map((flag) => (
            <Chip key={flag.key} label={t(flag.label)} icon={flag.icon} selected={form[flag.key]} onClick={() => setForm((was) => flip(was, flag.key))} />
          ))}
        </div>
        <div class="mail-filter-grid">
          <TextField label={t('mail.search.from')} value={form.from} onValue={(from) => put({ from })} size="sm" autoComplete="off" />
          <TextField label={t('mail.search.to')} value={form.to} onValue={(to) => put({ to })} size="sm" autoComplete="off" />
          <TextField label={t('mail.search.subject')} value={form.subject} onValue={(subject) => put({ subject })} size="sm" autoComplete="off" />
          <TextField label={t('mail.search.words')} hint={t('mail.search.wordsHint')} value={form.words} onValue={(words) => put({ words })} size="sm" autoComplete="off" />
          <Select<DatePreset>
            label={t('mail.search.when')}
            size="sm"
            options={DATE_PRESETS.map((value) => ({ value, label: t(DATE_LABELS[value]) }))}
            value={form.date}
            onChange={(date) => put({ date })}
          />
          <div class="mail-filter-pair">
            <Select<SizeChoice> label={t('mail.search.sizeLabel')} size="sm" options={(['any', 'larger', 'smaller'] as const).map((value) => ({ value, label: t(SIZE_LABELS[value]) }))} value={form.size} onChange={(size) => put({ size })} />
            {form.size === 'any' ? null : (
              <Select<string>
                label={t('mail.search.sizeValue')}
                hideLabel
                size="sm"
                options={[...new Set([...SIZE_VALUES, form.sizeValue])].map((value) => ({ value, label: value }))}
                value={form.sizeValue}
                onChange={(sizeValue) => put({ sizeValue })}
              />
            )}
          </div>
          {form.date === 'custom' ? (
            <div class="mail-filter-pair mail-filter-wide">
              <DateField label={t('mail.search.dateFrom')} size="sm" prefer="past" value={after} max={before} onValue={(date) => put({ after: date ? toISODate(date) : '' })} />
              <DateField
                label={t('mail.search.dateTo')}
                size="sm"
                prefer="past"
                value={before}
                min={after}
                error={rangeWrong ? t('mail.search.dateWrong') : null}
                onValue={(date) => put({ before: date ? toISODate(date) : '' })}
              />
            </div>
          ) : null}
          <Select<string> label={t('mail.search.where')} size="sm" options={folders} value={matchedFolder} onChange={(folder) => put({ folder })} />
          <TextField label={t('mail.search.other')} hint={t('mail.search.otherHint')} value={form.rest} onValue={(rest) => put({ rest })} size="sm" autoComplete="off" spellcheck={false} />
        </div>
        <RadioGroup<SearchScope> label={t('mail.search.scope.label')} options={scopes} value={scope} onChange={setScope} class="mail-filter-scope" />
        <p class="mail-filter-preview" aria-live="polite">
          {query ? t('mail.search.preview', { query }) : t('mail.search.previewEmpty')}
        </p>
        {/* Enter in a field searches. */}
        <button type="submit" class="sr-only" tabIndex={-1} aria-hidden="true" />
      </form>
    </Dialog>
  );
}
