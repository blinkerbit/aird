// Templates: saved messages to start from (mail.templates). Each has a name,
// a category, a subject, a body, default recipients and a From address, and
// can be a favourite. {{name}}, {{first_name}}, {{my_name}} and {{date}} are
// filled in when the template is used. Templates can be imported and exported.
import { useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, SearchField, Select, TextField } from '@kit/field';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useSetting } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { htmlToText } from '../../data/bodies';
import { identitiesByAccount } from '../../data/identities';
import { ask } from '../../pickers/host';
import { plural } from '../../i18n';
import type { Template } from '../defs';
import { RichField } from '../RichField';
import { saveSetting, SettingsGroup } from '../rows';

export const TEMPLATE_FIELDS = ['{{name}}', '{{first_name}}', '{{my_name}}', '{{date}}'] as const;

function TemplateEditor({ template, onDone }: Readonly<{ template: Template; onDone: (value: Template | null) => void }>) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState(template);
  const identities = [...identitiesByAccount.value.values()].flat();
  const close = (value: Template | null) => {
    setOpen(false);
    onDone(value);
  };
  const patch = (part: Partial<Template>) => setDraft((now) => ({ ...now, ...part }));
  return (
    <Dialog
      open={open}
      size="lg"
      dismissable={false}
      title={template.name ? t('mail.templates.editTitle') : t('mail.templates.newTitle')}
      onClose={() => close(null)}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(null)}>
            {t('mail.settings.cancel')}
          </Button>
          <Button variant="primary" disabled={!draft.name.trim()} onClick={() => close({ ...draft, name: draft.name.trim() })}>
            {t('mail.templates.save')}
          </Button>
        </>
      }
    >
      <div class="mail-template-editor">
        <div class="mail-rule-grid">
          <TextField label={t('mail.templates.name')} value={draft.name} required onValue={(name) => patch({ name })} />
          <TextField label={t('mail.templates.category')} value={draft.category ?? ''} onValue={(category) => patch({ category })} />
        </div>
        <TextField label={t('mail.templates.subject')} value={draft.subject} onValue={(subject) => patch({ subject })} />
        <div class="mail-rule-grid">
          <TextField label={t('mail.templates.to')} value={draft.to ?? ''} onValue={(to) => patch({ to })} />
          <TextField label={t('mail.templates.cc')} value={draft.cc ?? ''} onValue={(cc) => patch({ cc })} />
        </div>
        {identities.length > 1 ? (
          <Select
            label={t('mail.templates.from')}
            options={[{ value: '', label: t('mail.templates.fromAny') }, ...identities.map((identity) => ({ value: identity.id, label: identity.name ? `${identity.name} <${identity.email}>` : (identity.email ?? '') }))]}
            value={draft.identityId ?? ''}
            onChange={(identityId) => patch({ identityId: identityId || undefined })}
          />
        ) : null}
        <RichField label={t('mail.templates.body')} hint={t('mail.templates.fieldsHint', { fields: TEMPLATE_FIELDS.join(' '), example: '{{company|your company}}' })} html={draft.html} onChange={(html) => patch({ html })} />
        <Check label={t('mail.templates.favourite')} checked={!!draft.favourite} onChange={(favourite) => patch({ favourite })} />
      </div>
    </Dialog>
  );
}

function download(templates: readonly Template[]): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ kind: 'aird.mail.templates', version: 1, templates }, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'mail-templates.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TemplatesPage(_props: Readonly<{ accounts: readonly MailAccount[] }>) {
  const [saved] = useSetting<readonly Template[]>('mail.templates');
  const list = saved ?? [];
  const [filter, setFilter] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const shown = list.filter((item) => !filter.trim() || `${item.name} ${item.category ?? ''} ${item.subject}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const sorted = [...shown].sort((a, b) => Number(b.favourite ?? false) - Number(a.favourite ?? false) || (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name));

  const edit = async (template: Template | null) => {
    const start: Template = template ?? { id: crypto.randomUUID(), name: '', subject: '', html: '' };
    const result = await ask<Template>((done) => <TemplateEditor template={start} onDone={done} />);
    if (!result) return;
    const exists = list.some((item) => item.id === result.id);
    await saveSetting('mail.templates', exists ? list.map((item) => (item.id === result.id ? result : item)) : [...list, result]);
    toast({ message: t('mail.templates.saved', { name: result.name }), tone: 'success' });
  };

  const remove = async (template: Template) => {
    const ok = await confirmDialog({ title: t('mail.templates.deleteTitle', { name: template.name }), confirmLabel: t('mail.templates.delete'), danger: true });
    if (!ok) return;
    const before = list;
    await saveSetting('mail.templates', list.filter((item) => item.id !== template.id));
    toast({ message: t('mail.templates.deleted', { name: template.name }), tone: 'success', undo: () => void saveSetting('mail.templates', before) });
  };

  const importFile = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as { kind?: string; templates?: Template[] };
      if (data.kind !== 'aird.mail.templates' || !Array.isArray(data.templates)) throw new Error('format');
      const fresh = data.templates.filter((item) => item && typeof item.name === 'string').map((item) => ({ ...item, id: crypto.randomUUID(), html: String(item.html ?? ''), subject: String(item.subject ?? '') }));
      await saveSetting('mail.templates', [...list, ...fresh]);
      toast({ message: plural('mail.templates.imported', fresh.length), tone: 'success' });
    } catch {
      toast({ message: t('mail.templates.importFailed', { name: file.name }), tone: 'error' });
    }
  };

  return (
    <SettingsGroup
      title={t('mail.templates.title')}
      hint={t('mail.templates.hint')}
      actions={
        <>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            class="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void importFile(file);
            }}
          />
          <Button size="sm" variant="ghost" icon="upload" onClick={() => fileInput.current?.click()}>
            {t('mail.templates.import')}
          </Button>
          <Button size="sm" variant="ghost" icon="download" disabled={!list.length} onClick={() => download(list)}>
            {t('mail.templates.export')}
          </Button>
          <Button size="sm" variant="primary" icon="plus" onClick={() => edit(null)}>
            {t('mail.templates.new')}
          </Button>
        </>
      }
    >
      {list.length > 6 ? <SearchField label={t('mail.templates.search')} value={filter} onValue={setFilter} size="sm" /> : null}
      {sorted.length ? (
        <ul class="mail-settings-list" aria-label={t('mail.templates.title')}>
          {sorted.map((template) => (
            <li key={template.id} class="mail-settings-item mail-template-item">
              <IconButton
                icon="star"
                size="xs"
                variant="ghost"
                class={template.favourite ? 'is-on' : ''}
                aria-pressed={template.favourite ? 'true' : 'false'}
                label={t(template.favourite ? 'mail.templates.unfavourite' : 'mail.templates.makeFavourite', { name: template.name })}
                onClick={() => saveSetting('mail.templates', list.map((item) => (item.id === template.id ? { ...item, favourite: !item.favourite } : item)))}
              />
              <button type="button" class="mail-settings-item-main mail-template-open" onClick={() => void edit(template)}>
                <span class="mail-template-name">
                  {template.name}
                  {template.category ? <span class="mail-template-category">{template.category}</span> : null}
                </span>
                <span class="mail-settings-item-sub">{template.subject || t('mail.templates.noSubject')}</span>
                {/* Plain text: links inside the button would be invalid HTML. */}
                <span class="mail-template-preview">{htmlToText(template.html).slice(0, 240)}</span>
              </button>
              <IconButton icon="trash" size="xs" variant="ghost" label={t('mail.templates.deleteNamed', { name: template.name })} onClick={() => remove(template)} />
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState icon="file-text" title={filter ? t('mail.templates.noMatch') : t('mail.templates.empty')} body={filter ? undefined : t('mail.templates.emptyHint')} />
      )}
    </SettingsGroup>
  );
}
