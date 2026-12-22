// New from template: the built-in templates (templates.ts) and your own
// (lists saved with Save as template), a name for the new list, Make. The new
// list is private and yours; it opens once made.
import { useMemo, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { ListRecord } from '../lists-bridge';
import { listFromLines, listFromTemplate, useIndex } from '../lists-bridge';
import type { BuiltInTemplate } from '../templates';
import { TEMPLATES } from '../templates';

type Choice = { readonly kind: 'built-in'; readonly template: BuiltInTemplate } | { readonly kind: 'mine'; readonly list: ListRecord };

const nameOf = (choice: Choice) => (choice.kind === 'built-in' ? t(choice.template.title) : choice.list.title || t('lists.untitled'));
/** Which template a choice is: the choices are made again on every render, so they are told apart by id. */
const keyOf = (choice: Choice) => (choice.kind === 'built-in' ? `built-in:${choice.template.id}` : `mine:${choice.list.id}`);

/** Make the list; resolves to its id. */
export async function makeFromTemplate(choice: Choice, title: string): Promise<string | null> {
  if (choice.kind === 'mine') return listFromTemplate(choice.list.id, title, choice.list.view);
  const { template } = choice;
  return listFromLines(
    title,
    template.lines.map((line) => ({ text: t(line.text), depth: line.depth ?? 0, kind: line.kind ?? 'checkbox', ...(line.priority ? { priority: line.priority } : {}) })),
    template.view,
  );
}

function TemplateForm({ onDone }: Readonly<{ onDone: (id: string | null) => void }>) {
  const index = useIndex();
  const mine = useMemo(() => index.lists.filter((list) => list.isTemplate && list.mine), [index.lists]);
  const choices: Choice[] = [...TEMPLATES.map((template) => ({ kind: 'built-in' as const, template })), ...mine.map((list) => ({ kind: 'mine' as const, list }))];
  const [chosen, setChosen] = useState<Choice | null>(null);
  const [title, setTitle] = useState('');
  const pick = (choice: Choice) => {
    setChosen(choice);
    setTitle(nameOf(choice));
  };
  const make = async () => {
    if (!chosen || !title.trim()) return;
    try {
      const id = await makeFromTemplate(chosen, title.trim());
      toast({ message: t('planner.template.made'), tone: 'success' });
      onDone(id);
    } catch (failure) {
      toast({ message: t('planner.template.failed'), tone: 'error' });
      throw failure;
    }
  };
  const picked = (choice: Choice) => chosen !== null && keyOf(chosen) === keyOf(choice);
  const row = (choice: Choice, key: string, icon: string, description: string) => (
    <li key={key}>
      <button type="button" class="planner-template" aria-pressed={picked(choice)} onClick={() => pick(choice)}>
        <Icon name={picked(choice) ? 'circle-check' : icon} size={18} />
        <span class="planner-template-body">
          <span class="planner-template-name">{nameOf(choice)}</span>
          <span class="planner-template-text">{description}</span>
        </span>
      </button>
    </li>
  );
  return (
    <div class="planner-template-form">
      <h3 class="planner-section-title">{t('planner.template.pick')}</h3>
      <ul class="planner-templates">
        {choices
          .filter((choice) => choice.kind === 'built-in')
          .map((choice) => (choice.kind === 'built-in' ? row(choice, choice.template.id, choice.template.icon, `${t(choice.template.description)} · ${t('planner.template.lines', { count: choice.template.lines.length })}`) : null))}
      </ul>
      {mine.length ? (
        <>
          <h3 class="planner-section-title">{t('planner.template.yours')}</h3>
          <ul class="planner-templates">{choices.map((choice) => (choice.kind === 'mine' ? row(choice, choice.list.id, 'layout-template', t('planner.template.lines', { count: choice.list.itemCount })) : null))}</ul>
        </>
      ) : null}
      {chosen ? <TextField label={t('planner.template.name')} value={title} onValue={setTitle} maxLength={200} required /> : null}
      <div class="planner-form-actions">
        <Button variant="ghost" onClick={() => onDone(null)}>
          {t('lists.cancel')}
        </Button>
        <Button variant="primary" icon="plus" disabled={!chosen || !title.trim()} onClick={make}>
          {chosen ? t('planner.template.use', { name: nameOf(chosen) }) : t('planner.template.title')}
        </Button>
      </div>
    </div>
  );
}

/** Pick a template and make a list from it; the list opens once made. */
export async function newFromTemplate(): Promise<void> {
  const id = await openDialog<string>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('planner.template.title')} size="md" variant="sheet">
      <TemplateForm onDone={(made) => slot.done(made)} />
    </Dialog>
  ));
  if (id) navigate(`/planner?list=${encodeURIComponent(id)}`);
}
