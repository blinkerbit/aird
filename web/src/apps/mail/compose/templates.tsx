// Templates in the composer: a picker with search (favourites and the ones
// used lately first), fields filled in when one is used ({{name}},
// {{first_name}}, {{my_name}}, {{date}}, and fields of your own, each with a
// default: {{company|your company}}), and "Save as template".
import { useMemo, useState } from 'preact/hooks';
import type { Me } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Dialog, promptDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { getSetting, setSetting, t } from '@shell';
import { escapeHtml, htmlToText } from '../data/bodies';
import type { Identity } from '../data/types';
import type { Template } from '../settings/defs';
import type { Recipient } from './model';

/** {{field}} or {{field|default}}. */
const FIELD = /\{\{\s*([\p{L}\p{N}_]+)\s*(?:\|([^{}]*))?\}\}/gu;

/** The fields Aird fills in itself. */
export function templateFields(first: Recipient | undefined, identity: Identity | null, me: Me | null): Record<string, string> {
  return {
    name: first?.name ?? first?.email ?? '',
    first_name: (first?.name ?? '').split(/\s+/)[0] ?? '',
    my_name: identity?.name || me?.user.displayName || '',
    date: formatInstant(Date.now(), { dateStyle: 'long' }),
  };
}

/** Fields of the template's own (not filled in by Aird), each with its default. */
export function customFields(template: Pick<Template, 'subject' | 'html'>, known: Readonly<Record<string, string>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of `${template.subject}\n${template.html}`.matchAll(FIELD)) {
    const name = match[1] ?? '';
    if (!(name in known) && !out.has(name)) out.set(name, (match[2] ?? '').trim());
  }
  return out;
}

/** Fill every field: known values first, then the answers given, then each field's default; empty known values also take the default. */
export function fillTemplate(template: Template, values: Readonly<Record<string, string>>): Template {
  const fill = (text: string, html: boolean) =>
    text.replace(FIELD, (whole, name: string, fallback: string | undefined) => {
      const value = values[name] || (fallback ?? '').trim();
      if (!value && !(name in values)) return whole;
      return html ? escapeHtml(value) : value;
    });
  return { ...template, subject: fill(template.subject, false), html: fill(template.html, true) };
}

/** Ask for each of the template's own fields (its default filled in); null when the person stops. */
export async function askFields(fields: ReadonlyMap<string, string>): Promise<Record<string, string> | null> {
  const answers: Record<string, string> = {};
  for (const [name, fallback] of fields) {
    const answer = await promptDialog({ title: t('mail.templates.fillTitle'), label: name.replace(/_/g, ' '), value: fallback, confirmLabel: t('mail.templates.fillNext') });
    if (answer === null) return null;
    answers[name] = answer.trim();
  }
  return answers;
}

/** Templates, favourites first, then the most recently used, then by name. */
export function sortedTemplates(list: readonly Template[] = getSetting<readonly Template[]>('mail.templates') ?? []): Template[] {
  return [...list].sort((a, b) => Number(b.favourite ?? false) - Number(a.favourite ?? false) || (b.usedAt ?? 0) - (a.usedAt ?? 0) || a.name.localeCompare(b.name));
}

export function markTemplateUsed(id: string): void {
  const list = getSetting<readonly Template[]>('mail.templates') ?? [];
  void setSetting('mail.templates', list.map((item) => (item.id === id ? { ...item, usedAt: Date.now() } : item)));
}

/** Save what's written (and to whom, from which address) as a new template. */
export async function saveAsTemplate(fields: Pick<Template, 'subject' | 'html' | 'to' | 'cc' | 'identityId'>): Promise<void> {
  const name = (await promptDialog({ title: t('mail.compose.saveTemplate'), label: t('mail.templates.name'), value: fields.subject, confirmLabel: t('mail.templates.save') }))?.trim();
  if (!name) return;
  const list = getSetting<readonly Template[]>('mail.templates') ?? [];
  const template: Template = { id: crypto.randomUUID(), name, subject: fields.subject, html: fields.html, ...(fields.to ? { to: fields.to } : {}), ...(fields.cc ? { cc: fields.cc } : {}), ...(fields.identityId ? { identityId: fields.identityId } : {}) };
  await setSetting('mail.templates', [...list, template]);
  toast({ message: t('mail.templates.saved', { name }), tone: 'success' });
}

const RECENT = 3;

const matches = (template: Template, words: readonly string[]) => {
  const text = `${template.name} ${template.category ?? ''} ${template.subject} ${htmlToText(template.html)}`.toLowerCase();
  return words.every((word) => text.includes(word));
};

function TemplateRow({ template, onPick }: Readonly<{ template: Template; onPick: (template: Template) => void }>) {
  return (
    <li>
      <button type="button" class="mail-template-pick" onClick={() => onPick(template)}>
        <Icon name={template.favourite ? 'star' : 'file-text'} size={16} />
        <span class="mail-template-pick-main">
          <span class="mail-template-pick-name">
            {template.name}
            {template.category ? <span class="mail-template-category">{template.category}</span> : null}
          </span>
          <span class="mail-template-pick-text">{template.subject || htmlToText(template.html).slice(0, 120)}</span>
        </span>
      </button>
    </li>
  );
}

/** Pick a template: search, the ones used lately, then all (favourites first). */
export function TemplatePicker({ onDone }: Readonly<{ onDone: (template: Template | null) => void }>) {
  const [query, setQuery] = useState('');
  const all = getSetting<readonly Template[]>('mail.templates') ?? [];
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const { recent, rest } = useMemo(() => {
    const sorted = sortedTemplates(all).filter((item) => matches(item, words));
    if (words.length) return { recent: [], rest: sorted };
    const lately = [...all].filter((item) => item.usedAt).sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0)).slice(0, RECENT);
    const ids = new Set(lately.map((item) => item.id));
    return { recent: lately, rest: sorted.filter((item) => !ids.has(item.id)) };
  }, [all, query]);
  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.compose.templates')}
      size="md"
      initialFocus="input"
      footer={
        <Button variant="ghost" onClick={() => onDone(null)}>
          {t('mail.picker.cancel')}
        </Button>
      }
    >
      <div class="grid gap-3">
        <SearchField label={t('mail.templates.search')} value={query} onValue={setQuery} size="sm" />
        {recent.length ? (
          <section aria-label={t('mail.templates.recent')}>
            <h3 class="mail-template-pick-heading">{t('mail.templates.recent')}</h3>
            <ul class="mail-template-picks">
              {recent.map((template) => (
                <TemplateRow key={template.id} template={template} onPick={onDone} />
              ))}
            </ul>
          </section>
        ) : null}
        {rest.length ? (
          <section aria-label={t('mail.templates.all')}>
            {recent.length ? <h3 class="mail-template-pick-heading">{t('mail.templates.all')}</h3> : null}
            <ul class="mail-template-picks">
              {rest.map((template) => (
                <TemplateRow key={template.id} template={template} onPick={onDone} />
              ))}
            </ul>
          </section>
        ) : null}
        {!recent.length && !rest.length ? <EmptyState icon="file-text" title={all.length ? t('mail.templates.noMatch') : t('mail.templates.empty')} body={all.length ? undefined : t('mail.templates.emptyHint')} /> : null}
      </div>
    </Dialog>
  );
}
