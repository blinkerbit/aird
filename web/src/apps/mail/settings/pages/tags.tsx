// Tags: names and colours for keywords on mail (mail.tags), whether each
// shows in the sidebar, their order, and deleting one (optionally taking it
// off every message). "Work/Projects" nests under "Work" in the sidebar.
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { TAG_COLORS, toneClass } from '@kit/tokens';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useSetting } from '@shell';
import type { TagColor } from '@contracts/wire.generated';
import type { MailAccount } from '../../data/accounts';
import { allIds } from '../../data/folders';
import { applyUpdates } from '../../data/mutate';
import { keywordFor } from '../../pickers/TagPicker';
import { plural } from '../../i18n';
import type { MailTagDef } from '../defs';
import { saveSetting, SettingsGroup } from '../rows';

const SHOW: readonly NonNullable<MailTagDef['show']>[] = ['show', 'unread', 'hide'];

async function untagEverywhere(accounts: readonly MailAccount[], keyword: string, label: string): Promise<number> {
  let total = 0;
  for (const account of accounts) {
    const ids = await allIds(account.id, { hasKeyword: keyword });
    if (!ids.length) continue;
    total += ids.length;
    applyUpdates(account.id, new Map(ids.map((id) => [id, { [`keywords/${keyword}`]: null }])), label);
  }
  return total;
}

function ColourPicker({ tag, onPick }: Readonly<{ tag: MailTagDef; onPick: (color: TagColor) => void }>) {
  return (
    <div class="mail-tag-colours" role="radiogroup" aria-label={t('mail.tags.colourOf', { name: tag.name })}>
      {TAG_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={tag.color === color ? 'true' : 'false'}
          aria-label={t(`mail.tags.colour.${color}`)}
          title={t(`mail.tags.colour.${color}`)}
          class={`mail-tag-swatch ${toneClass(color)}${tag.color === color ? ' is-picked' : ''}`}
          onClick={() => onPick(color)}
        />
      ))}
    </div>
  );
}

export function TagsPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const [tags] = useSetting<readonly MailTagDef[]>('mail.tags');
  const list = tags ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const save = (next: readonly MailTagDef[]) => saveSetting('mail.tags', next.map((tag, order) => ({ ...tag, order })));
  const update = (keyword: string, patch: Partial<MailTagDef>) => save(list.map((tag) => (tag.keyword === keyword ? { ...tag, ...patch } : tag)));
  const nameTaken = (name: string, except?: string) => list.some((tag) => tag.keyword !== except && tag.name.toLowerCase() === name.trim().toLowerCase());
  const nameProblem = (text: string, except?: string): string | null => {
    if (!text.trim()) return t('mail.tags.nameNeeded');
    return nameTaken(text, except) ? t('mail.tags.nameTaken') : null;
  };

  const add = async () => {
    const name = await promptDialog({ title: t('mail.tags.newTitle'), label: t('mail.tags.name'), confirmLabel: t('mail.tags.create'), validate: (text) => nameProblem(text) });
    if (!name) return;
    let keyword = keywordFor(name.trim());
    while (list.some((tag) => tag.keyword === keyword)) keyword = `${keyword}_`;
    await save([...list, { keyword, name: name.trim(), color: TAG_COLORS[(list.length % (TAG_COLORS.length - 1)) + 1] ?? 'blue', show: 'show' }]);
    toast({ message: t('mail.tags.created', { name: name.trim() }), tone: 'success' });
  };

  const rename = async (tag: MailTagDef) => {
    const name = await promptDialog({ title: t('mail.tags.renameTitle'), label: t('mail.tags.name'), value: tag.name, confirmLabel: t('mail.tags.rename'), validate: (text) => nameProblem(text, tag.keyword) });
    if (name && name.trim() !== tag.name) await update(tag.keyword, { name: name.trim() });
  };

  const remove = async (tag: MailTagDef) => {
    const ok = await confirmDialog({ title: t('mail.tags.deleteTitle', { name: tag.name }), body: t('mail.tags.deleteBody'), confirmLabel: t('mail.tags.delete'), danger: true });
    if (!ok) return;
    const before = list;
    await save(list.filter((item) => item.keyword !== tag.keyword));
    try {
      const count = await untagEverywhere(accounts, tag.keyword, t('mail.tags.untagging', { name: tag.name }));
      toast({ message: count ? plural('mail.tags.deletedFrom', count, { name: tag.name }) : t('mail.tags.deleted', { name: tag.name }), tone: 'success', undo: () => void save(before) });
    } catch {
      toast({ message: t('mail.tags.untagFailed', { name: tag.name }), tone: 'error' });
    }
  };

  const move = (index: number, to: number) => {
    if (to < 0 || to >= list.length) return;
    const next = [...list];
    const [tag] = next.splice(index, 1);
    if (tag) next.splice(to, 0, tag);
    void save(next);
  };

  return (
    <SettingsGroup
      title={t('mail.tags.title')}
      hint={t('mail.tags.hint')}
      actions={
        <>
          <Button size="sm" variant="ghost" icon="arrow-up-down" disabled={list.length < 2} onClick={() => save([...list].sort((a, b) => a.name.localeCompare(b.name)))}>
            {t('mail.tags.sortAz')}
          </Button>
          <Button size="sm" variant="primary" icon="plus" onClick={add}>
            {t('mail.tags.new')}
          </Button>
        </>
      }
    >
      {list.length ? (
        <ul class="mail-settings-list" aria-label={t('mail.tags.title')}>
          {list.map((tag, index) => (
            <li key={tag.keyword} class="mail-settings-item mail-tag-item">
              <button
                type="button"
                class={`mail-tag-dot-button ${toneClass(tag.color as TagColor)}`}
                aria-expanded={open === tag.keyword ? 'true' : 'false'}
                aria-label={t('mail.tags.changeColour', { name: tag.name })}
                onClick={() => setOpen(open === tag.keyword ? null : tag.keyword)}
              >
                <span class="mail-tag-dot" />
              </button>
              <span class="mail-settings-item-main">
                <span class="mail-tag-name">{tag.name}</span>
                {open === tag.keyword ? (
                  <ColourPicker
                    tag={tag}
                    onPick={(color) => {
                      void update(tag.keyword, { color });
                      setOpen(null);
                    }}
                  />
                ) : null}
              </span>
              <Select<NonNullable<MailTagDef['show']>> label={t('mail.tags.showIn', { name: tag.name })} hideLabel size="sm" options={SHOW.map((value) => ({ value, label: t(`mail.tags.show.${value}`) }))} value={tag.show ?? 'show'} onChange={(show) => void update(tag.keyword, { show })} />
              <IconButton icon="chevron-up" size="xs" variant="ghost" label={t('mail.tags.moveUp', { name: tag.name })} disabled={index === 0} onClick={() => move(index, index - 1)} />
              <IconButton icon="chevron-down" size="xs" variant="ghost" label={t('mail.tags.moveDown', { name: tag.name })} disabled={index === list.length - 1} onClick={() => move(index, index + 1)} />
              <IconButton icon="pencil" size="xs" variant="ghost" label={t('mail.tags.renameNamed', { name: tag.name })} onClick={() => rename(tag)} />
              <IconButton icon="trash" size="xs" variant="ghost" label={t('mail.tags.deleteNamed', { name: tag.name })} onClick={() => remove(tag)} />
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState icon="tag" title={t('mail.tags.empty')} body={t('mail.tags.emptyHint')} />
      )}
    </SettingsGroup>
  );
}
