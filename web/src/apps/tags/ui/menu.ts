// The actions on one of your tags: in its page's menu and on a right click in the list.
import type { MenuEntry } from '@kit/menu';
import { t } from '@shell';
import type { MyTag } from '../data/api';

export interface TagActions {
  readonly onEdit: (tag: MyTag) => void;
  readonly onDelete: (tag: MyTag) => void;
}

export function tagMenu(tag: MyTag, { onEdit, onDelete }: TagActions): readonly MenuEntry[] {
  return [
    { id: 'edit', label: t('tags.menu.edit'), icon: 'pencil', run: () => onEdit(tag) },
    { id: 'people', label: t('tags.menu.people'), icon: 'user-plus', run: () => onEdit(tag) },
    { kind: 'separator' },
    { id: 'delete', label: t('tags.menu.delete'), icon: 'trash', danger: true, run: () => onDelete(tag) },
  ];
}
