// Where you are: Home › Work › Q1. Every crumb but the last is a link and a
// drop target (drop files or entries on "Work" to put them there). Long paths
// fold their middle into a menu; on a phone only the way up and the folder's
// name show.
import { IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { navigate } from '@shell';
import { folderUrl } from '../data/refs';
import { dropOver, dropTarget } from './dnd';

interface Crumb {
  readonly path: string;
  readonly label: string;
}

/** Home, then each folder down to `path`. */
export function crumbsOf(path: string): Crumb[] {
  const out: Crumb[] = [{ path: '', label: t('files.home') }];
  let at = '';
  for (const part of path.split('/').filter(Boolean)) {
    at = at ? `${at}/${part}` : part;
    out.push({ path: at, label: part });
  }
  return out;
}

/** How many crumbs show before the middle folds into "…". */
const MAX_SHOWN = 4;

function CrumbLink({ crumb }: Readonly<{ crumb: Crumb }>) {
  return (
    <a href={folderUrl(crumb.path)} class={`files-crumb${dropOver.value === crumb.path ? ' files-drop-target' : ''}`} {...dropTarget(crumb.path)}>
      {crumb.path === '' ? <Icon name="home" size={16} /> : null}
      <span>{crumb.label}</span>
    </a>
  );
}

async function copyPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(`/${path}`);
    toast({ message: t('files.crumbs.copied', { path: `/${path}` }), tone: 'success' });
  } catch {
    toast({ message: t('files.crumbs.copyFailed'), tone: 'error' });
  }
}

export interface CrumbsProps {
  readonly path: string;
  readonly phone: boolean;
  /** Shown instead of the folder's name (the starred view). */
  readonly title?: string;
}

export function Crumbs({ path, phone, title }: Readonly<CrumbsProps>) {
  const crumbs = crumbsOf(path);
  const current = crumbs[crumbs.length - 1] ?? { path: '', label: t('files.home') };
  const ancestors = crumbs.slice(0, -1);

  if (phone) {
    const parent = ancestors[ancestors.length - 1];
    return (
      <nav class="files-crumbs files-crumbs-phone" aria-label={t('files.crumbs.label')}>
        {parent && !title ? <IconButton icon="arrow-left" label={t('files.crumbs.up', { folder: parent.label })} onClick={() => navigate(folderUrl(parent.path))} /> : null}
        {ancestors.length > 1 && !title ? (
          <MenuButton
            label={t('files.crumbs.ancestors')}
            icon="chevron-down"
            size="sm"
            variant="ghost"
            entries={ancestors.map((crumb): MenuEntry => ({ id: crumb.path || '~', label: crumb.label, icon: crumb.path ? 'folder' : 'home', run: () => navigate(folderUrl(crumb.path)) }))}
          />
        ) : null}
        <h1 class="files-crumb-current" aria-current="page">
          {title ?? current.label}
        </h1>
      </nav>
    );
  }

  const folded = ancestors.length > MAX_SHOWN ? ancestors.slice(1, ancestors.length - (MAX_SHOWN - 2)) : [];
  const shown = folded.length ? [ancestors[0], ...ancestors.slice(ancestors.length - (MAX_SHOWN - 2))] : ancestors;
  return (
    <nav class="files-crumbs" aria-label={t('files.crumbs.label')}>
      <ol>
        {shown.map((crumb, index) =>
          crumb ? (
            <li key={crumb.path || '~'}>
              <CrumbLink crumb={crumb} />
              {index === 0 && folded.length ? (
                <>
                  <Icon name="chevron-right" size={14} class="files-crumb-sep" />
                  <MenuButton
                    label={t('files.crumbs.ancestors')}
                    icon="more"
                    size="xs"
                    variant="ghost"
                    entries={folded.map((item): MenuEntry => ({ id: item.path, label: item.label, icon: 'folder', run: () => navigate(folderUrl(item.path)) }))}
                  />
                </>
              ) : null}
              <Icon name="chevron-right" size={14} class="files-crumb-sep" />
            </li>
          ) : null,
        )}
        <li>
          <h1 class="files-crumb-current" aria-current="page">
            {title ?? current.label}
          </h1>
        </li>
      </ol>
      {path && !title ? <IconButton icon="copy" size="xs" label={t('files.crumbs.copy')} onClick={() => copyPath(path)} /> : null}
    </nav>
  );
}
