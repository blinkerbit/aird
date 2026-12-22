// The picker for every kind: Ctrl/⌘+K inside a text box on desktop, the ➕ on
// the phone's sign bar. A search box, a row of kinds to narrow to, and the
// same suggestions as typing a sign gives.
import { useId, useState } from 'preact/hooks';
import type { RefKind, RefOption } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { kindDefsNow } from '@lib/refs/registry';
import { Chip } from '../chip';
import { Dialog } from '../dialog';
import { SearchField } from '../field';
import { breakpoint } from '../layout/breakpoint';
import { moveActive, OptionList, optionId } from '../options';
import { Popover, type Anchor } from '../popover';
import { kindName } from './labels';
import { kindsForTrigger, optionKey, RefOptionRow, useRefSearch, useSlidingHighlight } from './suggest';

export interface RefPickerProps {
  readonly open: boolean;
  /** Where it opens on desktop (the caret). */
  readonly anchor: Anchor | null;
  /** Only these kinds (default: every kind the person has). */
  readonly kinds?: readonly RefKind[];
  readonly onPick: (option: RefOption) => void | Promise<void>;
  readonly onClose: () => void;
}

/** Kinds to offer as filters: one per sign (contacts come with people, lines with lists). */
function filterKinds(allowed?: readonly RefKind[]): RefKind[] {
  const have = kindDefsNow().map((def) => def.kind);
  return have.filter((kind) => kind !== 'contact' && kind !== 'line' && (!allowed || allowed.includes(kind)));
}

/** What an empty list says. */
export function emptyKey(search: { readonly busy: boolean; readonly failed: boolean }): MessageKey {
  if (search.busy) return 'core.state.searching';
  return search.failed ? 'core.picker.failed' : 'core.picker.noMatches';
}

function PickerBody({ kinds: allowed, onPick, onClose }: Omit<RefPickerProps, 'open' | 'anchor'>) {
  const listId = useId();
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<RefKind | 'all'>('all');
  const [active, setActive] = useState(0);
  const [arrowed, setArrowed] = useState(false);
  const offered = filterKinds(allowed);
  const searched = filter === 'all' ? offered.flatMap((kind) => kindsForTrigger({ kind }, allowed)) : kindsForTrigger({ kind: filter }, allowed);
  const search = useRefSearch(searched, text.trim(), true, undefined, filter === 'all' ? 4 : 10);
  const count = search.options.length;
  const at = active < count ? active : 0;
  const { box, mark } = useSlidingHighlight(listId, at, [search.sections]);
  const pick = (option: RefOption) => {
    void Promise.resolve(onPick(option));
  };
  return (
    <div class="kit-ref-picker">
      <SearchField
        label={t('core.refs.picker.search')}
        value={text}
        placeholder={t('core.refs.picker.search')}
        onValue={(value) => {
          setText(value);
          setActive(0);
        }}
        aria-controls={listId}
        aria-activedescendant={count ? optionId(listId, at) : undefined}
        aria-autocomplete="list"
        onKeyDown={(event) => {
          if (event.isComposing) return;
          const moved = moveActive(event.key, at, count);
          if (moved !== null) {
            event.preventDefault();
            setActive(moved);
            setArrowed(true);
          } else if (event.key === 'Enter' && (text.trim() || arrowed) && search.options[at]) {
            event.preventDefault();
            pick(search.options[at]);
          } else if (event.key === 'Escape' && !text) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      />
      <div class="kit-ref-picker-kinds" role="group" aria-label={t('core.refs.picker.kinds')}>
        <Chip label={t('core.refs.picker.all')} selected={filter === 'all'} size="sm" onClick={() => setFilter('all')} />
        {offered.map((kind) => (
          <Chip key={kind} label={kindName(kind, kindDefsNow().find((def) => def.kind === kind))} selected={filter === kind} size="sm" onClick={() => setFilter(kind)} />
        ))}
      </div>
      <div ref={box} class="kit-ref-suggest-list kit-ref-picker-list">
        <span ref={mark} class="kit-ref-suggest-highlight" aria-hidden="true" />
        <OptionList<RefOption>
          id={listId}
          label={t('core.refs.picker.title')}
          sections={search.sections}
          active={at}
          itemKey={optionKey}
          render={(option) => <RefOptionRow option={option} showKind={filter === 'all'} />}
          onActive={setActive}
          onPick={pick}
          busy={search.busy}
          status={count ? null : <div class="kit-picker-empty">{t(emptyKey(search))}</div>}
        />
      </div>
    </div>
  );
}

/** The picker for every kind: a popover at the caret on desktop, a sheet on phones. */
export function RefPicker({ open, anchor, kinds, onPick, onClose }: RefPickerProps) {
  const phone = breakpoint().value === 'phone';
  if (phone) {
    return (
      <Dialog open={open} onClose={onClose} title={t('core.refs.picker.title')} variant="sheet" size="sm" initialFocus="input" class="kit-ref-picker-sheet">
        {open ? <PickerBody kinds={kinds} onPick={onPick} onClose={onClose} /> : null}
      </Dialog>
    );
  }
  return (
    <Popover anchor={anchor} open={open} onClose={onClose} role="dialog" label={t('core.refs.picker.title')} placement="bottom-start" focus="input" class="kit-ref-picker-popover">
      <PickerBody kinds={kinds} onPick={onPick} onClose={onClose} />
    </Popover>
  );
}
