// Opening what Tags shows, on this device: tag names, and the titles of the
// end-to-end polls, lists and meetings a tag is on (each arrives with the space
// and field that open it). Answers without sealed values pass through as they
// are, without loading lib/e2ee.
import { t } from '@shell';
import type { Items, LinkedItem, Overview } from '../data/api';
import { isSealedName, myName, openName, openValue, selfSpace, tagsE2EE } from './names';
import { itemsSealed, overviewSealed } from './sealed';

const byName = (left: { readonly name: string }, right: { readonly name: string }) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });

/** The overview with every name opened (or fallback words, `locked`), sorted by the opened names. */
export async function openOverview(raw: Overview): Promise<Overview> {
  if (!overviewSealed(raw)) return raw;
  const lib = await tagsE2EE();
  const me = myName();
  const tags = await Promise.all(
    raw.tags.map(async (tag) => {
      if (!isSealedName(tag.name)) return tag;
      const got = await openName(lib, tag.id, tag.name, tag.nameSpace ?? selfSpace(me));
      return { ...tag, name: got.text, sealed: true, ...(got.locked ? { locked: true } : {}), ...(got.field ? { sealedField: got.field } : {}) };
    }),
  );
  const shared = await Promise.all(
    raw.shared.map(async (tag) => {
      const fallback = t('tags.e2e.lockedFrom', { owner: tag.owner });
      if (tag.nameLocked) return { ...tag, name: fallback, sealed: true, locked: true };
      if (!isSealedName(tag.name)) return tag;
      const got = await openName(lib, tag.id, tag.name, tag.nameSpace, fallback);
      return { ...tag, name: got.text, sealed: true, ...(got.locked ? { locked: true } : {}) };
    }),
  );
  const owners = (left: { readonly owner: string; readonly name: string }, right: { readonly owner: string; readonly name: string }) =>
    left.owner.localeCompare(right.owner, undefined, { sensitivity: 'base' }) || byName(left, right);
  return { ...raw, tags: [...tags].sort(byName), shared: [...shared].sort(owners) };
}

const fieldsOf = (field: string | undefined): string[] => (field ? [field] : []);

/** What a tag is on, with its name and the sealed titles opened. */
export async function openItems(raw: Items): Promise<Items> {
  if (!itemsSealed(raw)) return raw;
  const lib = await tagsE2EE();
  const locked = t('tags.e2e.lockedTitle');
  const openTitles = (entries: readonly LinkedItem[]) =>
    Promise.all(
      entries.map(async (item) => {
        const title = await openValue(lib, item.titleSpace, fieldsOf(item.titleField), item.title, locked);
        const list = item.list === undefined ? null : await openValue(lib, item.listSpace, fieldsOf(item.listField), item.list, locked);
        return { ...item, title: title.text, ...(list ? { list: list.text } : {}), ...(title.locked ? { locked: true } : {}) };
      }),
    );
  const owner = raw.tag.owner;
  let tag = raw.tag;
  if (raw.tag.nameLocked) {
    tag = { ...raw.tag, name: t('tags.e2e.lockedFrom', { owner }), sealed: true, locked: true };
  } else if (isSealedName(raw.tag.name)) {
    const got = await openName(lib, raw.tag.id, raw.tag.name, raw.tag.nameSpace ?? (raw.tag.mine ? selfSpace(myName()) : undefined));
    tag = { ...raw.tag, name: got.text, sealed: true, ...(got.locked ? { locked: true } : {}) };
  }
  const [polls, lists, meetings, lines] = await Promise.all([openTitles(raw.polls), openTitles(raw.lists), openTitles(raw.meetings), raw.lines ? openTitles(raw.lines) : Promise.resolve(undefined)]);
  return { ...raw, tag, polls, lists, meetings, ...(lines ? { lines } : {}) };
}
