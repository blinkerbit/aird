// Tags: names and colours (from the palette, or any colour) for keywords on
// mail (mail.tags), whether each shows in the sidebar, their order, and
// deleting one (taking it off every message; Undo puts it back on the same
// messages). "Work/Projects" nests under "Work" in the sidebar. Keywords on
// mail that no tag is made for can be found and turned into tags; renaming a
// tag keeps its keyword, so its mail goes with it.
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { cx } from '@kit/cx';
import { promptDialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { TAG_COLORS, toneClass } from '@kit/tokens';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useSetting } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { plural } from '../../i18n';
import { keywordFor } from '../../pickers/TagPicker';
import { deleteTag } from '../../sidebar/menus';
import { isHexColor, TagMark, tagTone } from '../../sidebar/tags';
import { findLooseKeywords, KEYWORD_SAMPLE, nameForKeyword, type FoundKeyword } from '../../sidebar/tagwork';
import type { MailTagDef } from '../defs';
import { saveSetting, SettingsGroup } from '../rows';

const SHOW: readonly NonNullable<MailTagDef['show']>[] = ['show', 'unread', 'hide'];

function ColourPicker({ tag, onPick }: Readonly<{ tag: MailTagDef; onPick: (color: string) => void }>) {
  const hex = isHexColor(tag.color) ? tag.color : '';
  return (
    <div class="mail-tag-colour-pick">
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
      <label class="mail-tag-custom">
        <input type="color" class="mail-tag-custom-input" value={hex || undefined} onChange={(event) => onPick(event.currentTarget.value)} />
        <span>{hex ? t('mail.tags.customColourIs', { colour: hex }) : t('mail.tags.customColour')}</span>
      </label>
    </div>
  );
}

/** Keywords on mail no tag is made for: look for them, then make tags of them. */
function LooseKeywords({ accounts, list, onMake }: Readonly<{ accounts: readonly MailAccount[]; list: readonly MailTagDef[]; onMake: (found: FoundKeyword) => Promise<void> }>) {
  const [found, setFound] = useState<readonly FoundKeyword[] | null>(null);
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    try {
      setFound(await findLooseKeywords(accounts, list.map((tag) => tag.keyword)));
    } catch {
      toast({ message: t('mail.tags.lookFailed'), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const left = (found ?? []).filter((item) => !list.some((tag) => tag.keyword.toLowerCase() === item.keyword.toLowerCase()));
  return (
    <SettingsGroup
      title={t('mail.tags.looseTitle')}
      hint={t('mail.tags.looseHint', { count: KEYWORD_SAMPLE })}
      actions={
        <Button size="sm" icon="search" busy={busy} onClick={() => void look()}>
          {found ? t('mail.tags.lookAgain') : t('mail.tags.look')}
        </Button>
      }
    >
      {found && !left.length ? <p class="mail-side-hint">{t('mail.tags.looseNone')}</p> : null}
      {left.length ? (
        <ul class="mail-settings-list" aria-label={t('mail.tags.looseTitle')}>
          {left.map((item) => (
            <li key={item.keyword} class="mail-settings-item mail-tag-item">
              <span class="mail-settings-item-main">
                <span class="mail-tag-name">{item.keyword}</span>
                <span class="text-xs text-fg-muted">{plural('mail.tags.looseCount', item.count)}</span>
              </span>
              <Button size="sm" variant="soft" icon="tag" onClick={() => onMake(item)}>
                {t('mail.tags.makeTag')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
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
  const nextColour = () => TAG_COLORS[(list.length % (TAG_COLORS.length - 1)) + 1] ?? 'blue';

  const add = async () => {
    const name = await promptDialog({ title: t('mail.tags.newTitle'), label: t('mail.tags.name'), body: t('mail.tags.nestHint'), confirmLabel: t('mail.tags.create'), validate: (text) => nameProblem(text) });
    if (!name) return;
    let keyword = keywordFor(name.trim());
    while (list.some((tag) => tag.keyword === keyword)) keyword = `${keyword}_`;
    await save([...list, { keyword, name: name.trim(), color: nextColour(), show: 'show' }]);
    toast({ message: t('mail.tags.created', { name: name.trim() }), tone: 'success' });
  };

  const makeFrom = async (found: FoundKeyword) => {
    const base = nameForKeyword(found.keyword);
    let name = base;
    let n = 1;
    while (nameTaken(name)) {
      n += 1;
      name = `${base} ${n}`;
    }
    // The keyword stays as it is, so the mail that has it shows under the new tag.
    await save([...list, { keyword: found.keyword, name, color: nextColour(), show: 'show' }]);
    toast({ message: t('mail.tags.created', { name }), tone: 'success' });
  };

  const rename = async (tag: MailTagDef) => {
    const name = await promptDialog({ title: t('mail.tags.renameTitle'), label: t('mail.tags.name'), body: t('mail.tags.renameHint'), value: tag.name, confirmLabel: t('mail.tags.rename'), validate: (text) => nameProblem(text, tag.keyword) });
    if (name && name.trim() !== tag.name) await update(tag.keyword, { name: name.trim() });
  };

  const move = (index: number, to: number) => {
    if (to < 0 || to >= list.length) return;
    const next = [...list];
    const [tag] = next.splice(index, 1);
    if (tag) next.splice(to, 0, tag);
    void save(next);
  };

  const sortAz = () => {
    const before = list;
    void save([...list].sort((a, b) => a.name.localeCompare(b.name)));
    toast({ message: t('mail.tags.sorted'), tone: 'success', undo: () => void save(before) });
  };

  return (
    <>
      <SettingsGroup
        title={t('mail.tags.title')}
        hint={`${t('mail.tags.hint')} ${t('mail.tags.nestHint')}`}
        actions={
          <>
            <Button size="sm" variant="ghost" icon="arrow-up-down" disabled={list.length < 2} onClick={sortAz}>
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
                  class={cx('mail-tag-dot-button', tagTone(tag).class)}
                  style={tagTone(tag).style}
                  aria-expanded={open === tag.keyword ? 'true' : 'false'}
                  aria-label={t('mail.tags.changeColour', { name: tag.name })}
                  onClick={() => setOpen(open === tag.keyword ? null : tag.keyword)}
                >
                  <TagMark tag={tag} size="md" />
                </button>
                <span class="mail-settings-item-main">
                  <span class="mail-tag-name">{tag.name}</span>
                  {open === tag.keyword ? (
                    <ColourPicker
                      tag={tag}
                      onPick={(color) => {
                        void update(tag.keyword, { color });
                        if (!isHexColor(color)) setOpen(null);
                      }}
                    />
                  ) : null}
                </span>
                <Select<NonNullable<MailTagDef['show']>> label={t('mail.tags.showIn', { name: tag.name })} hideLabel size="sm" options={SHOW.map((value) => ({ value, label: t(`mail.tags.show.${value}`) }))} value={tag.show ?? 'show'} onChange={(show) => void update(tag.keyword, { show })} />
                <IconButton icon="chevron-up" size="xs" variant="ghost" label={t('mail.tags.moveUp', { name: tag.name })} disabled={index === 0} onClick={() => move(index, index - 1)} />
                <IconButton icon="chevron-down" size="xs" variant="ghost" label={t('mail.tags.moveDown', { name: tag.name })} disabled={index === list.length - 1} onClick={() => move(index, index + 1)} />
                <IconButton icon="pencil" size="xs" variant="ghost" label={t('mail.tags.renameNamed', { name: tag.name })} onClick={() => rename(tag)} />
                <IconButton icon="trash" size="xs" variant="ghost" label={t('mail.tags.deleteNamed', { name: tag.name })} onClick={() => deleteTag(tag, accounts)} />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon="tag" title={t('mail.tags.empty')} body={t('mail.tags.emptyHint')} />
        )}
      </SettingsGroup>
      <LooseKeywords accounts={accounts} list={list} onMake={makeFrom} />
    </>
  );
}
