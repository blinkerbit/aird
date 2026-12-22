// What a peek, the large view and the /r/ page show for an item, by its state:
// a skeleton while it loads, the section's own peek or view once it can open,
// "Only Ravi can open this" with "Ask for access", "Deleted list", or
// "Lists is turned off for you". Plus "Linked from".
import type { ComponentChildren, ComponentType } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RefGoneProps, RefKindDef, RefPeekProps, RefToken, RefViewProps, ResolvedRef } from '@contracts/refs';
import type { IconName, MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { askAccess, linkedFrom, type LinkedPlace } from '@lib/refs/api';
import { isOffline } from '@lib/refs/config';
import type { RefEntry } from '@lib/refs/resolve';
import { Button } from '../button';
import { cx } from '../cx';
import { Icon } from '../icons';
import { enter } from '../motion';
import { ErrorState, Skeleton } from '../states';
import { toast } from '../toast';
import { goneText, kindName } from './labels';
import { openedText } from './sealed';

type Loader<P> = () => Promise<{ default: ComponentType<P> }>;

/** A section's lazy component (its peek or view chunk), or null while it loads. */
export function useLazyPart<P>(load: Loader<P> | undefined): { readonly Part: ComponentType<P> | null; readonly failed: boolean } {
  const [state, setState] = useState<{ load: Loader<P> | undefined; Part: ComponentType<P> | null; failed: boolean }>({ load, Part: null, failed: false });
  useEffect(() => {
    let live = true;
    if (!load) return;
    setState({ load, Part: null, failed: false });
    load().then(
      (module) => {
        if (live) setState({ load, Part: module.default, failed: false });
      },
      () => {
        if (live) setState({ load, Part: null, failed: true });
      },
    );
    return () => {
      live = false;
    };
  }, [load]);
  return state.load === load ? state : { Part: null, failed: false };
}

/** Content that cross-fades in over the skeleton, in a box that keeps its size. */
function FadeIn({ children }: { readonly children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    enter(ref.current, 'fade', 'fast');
  }, []);
  return (
    <div ref={ref} class="kit-ref-fade">
      {children}
    </div>
  );
}

export function AskAccessButton({ token, owner }: { readonly token: RefToken; readonly owner?: string }) {
  const [asked, setAsked] = useState(false);
  return (
    <Button
      variant="primary"
      size="sm"
      icon="lock-open"
      disabled={asked}
      onClick={async () => {
        try {
          await askAccess(token);
        } catch (error) {
          toast({ message: t(isOffline(error) ? 'core.refs.offline' : 'core.refs.askFailed'), tone: 'error' });
          throw error;
        }
        setAsked(true);
        toast({ message: owner ? t('core.refs.askedNamed', { name: owner }) : t('core.refs.asked'), tone: 'success' });
      }}
    >
      {asked ? t('core.refs.askSent') : t('core.refs.askAccess')}
    </Button>
  );
}

function Notice({ icon, text, children }: { readonly icon: IconName; readonly text: string; readonly children?: ComponentChildren }) {
  return (
    <div class="kit-ref-notice">
      <Icon name={icon} size={20} class="kit-ref-notice-icon" />
      <p>{text}</p>
      {children}
    </div>
  );
}

export interface RefStateBodyProps {
  readonly token: RefToken;
  readonly entry: RefEntry;
  readonly def: (RefKindDef & object) | undefined;
  /** The title of the section that's off for this person, if it is. */
  readonly off: MessageKey | null;
  /** The answer is from after the peek opened (access is checked each time). */
  readonly fresh: boolean;
  /** A small card (peek), the large view, or the /r/ page. */
  readonly mode: 'peek' | 'view' | 'page';
  readonly onOpenLarge: () => void;
  readonly onClose: () => void;
}

/** What shows for an item that can open: the section's view (large) or its peek. */
function OpenBody({ item, def, mode, onOpenLarge, onClose }: { readonly item: ResolvedRef; readonly def: RefKindDef | undefined; readonly mode: RefStateBodyProps['mode']; readonly onOpenLarge: () => void; readonly onClose: () => void }) {
  const wantsView = mode !== 'peek' && !!def?.view;
  const view = useLazyPart<RefViewProps>(wantsView ? def?.view : undefined);
  const peek = useLazyPart<RefPeekProps>(!wantsView ? def?.peek : undefined);
  if (!def) return <Notice icon="circle-help" text={item.title} />;
  if (view.failed || peek.failed) return <ErrorState title={t('core.refs.failed')} class="kit-ref-error" />;
  if (wantsView && view.Part) {
    const View = view.Part;
    return (
      <FadeIn>
        <View item={item} onClose={onClose} />
      </FadeIn>
    );
  }
  if (!wantsView && peek.Part) {
    const Peek = peek.Part;
    return (
      <FadeIn>
        <Peek item={item} onOpenLarge={onOpenLarge} compact={mode === 'peek'} />
      </FadeIn>
    );
  }
  return <Skeleton lines={3} class="kit-ref-skeleton" />;
}

/** "Deleted file", and what the kind offers there (Files: "Find by name"). */
function GoneBody({ token, item, def, offline }: { readonly token: RefToken; readonly item: ResolvedRef; readonly def: RefKindDef | undefined; readonly offline: boolean | undefined }) {
  const gone = useLazyPart<RefGoneProps>(offline ? undefined : def?.gone);
  const Part = gone.Part;
  return (
    <Notice icon="trash" text={goneText(token.kind, item.title)}>
      {Part ? <Part token={token} item={item} /> : null}
    </Notice>
  );
}

export function RefStateBody({ token, entry, def, off, fresh, mode, onOpenLarge, onClose }: RefStateBodyProps) {
  if (off) return <Notice icon="ban" text={t('core.refs.off', { section: t(off) })} />;
  const item = entry.value;
  if (!item || (!fresh && !entry.offline && !entry.failed)) {
    if (!item && entry.failed) return <ErrorState title={t('core.refs.failed')} class="kit-ref-error" />;
    if (!item && entry.offline) return <Notice icon="wifi-off" text={t('core.refs.offline')} />;
    return <Skeleton lines={3} class="kit-ref-skeleton" />;
  }
  if (item.state === 'gone') return <GoneBody token={token} item={item} def={def} offline={entry.offline} />;
  if (item.state === 'hidden' || !item.canOpen) {
    const owner = item.owner?.trim();
    return (
      <Notice icon="lock" text={owner ? t('core.refs.onlyNamed', { name: owner }) : t('core.refs.only')}>
        {entry.offline ? null : <AskAccessButton token={token} owner={owner} />}
      </Notice>
    );
  }
  return <OpenBody item={item} def={def} mode={mode} onOpenLarge={onOpenLarge} onClose={onClose} />;
}

const PLACE_ICONS: Readonly<Record<string, IconName>> = {
  'chat.conversation': 'message',
  'chat.message': 'message',
  'lists.list': 'list-checks',
  'lists.item': 'list-checks',
  'polls.poll': 'vote',
  'mail.email': 'mail',
  'calendar.event': 'calendar',
  'meet.room': 'video',
};

/** "Linked from": where the item is referenced, only places you can open. */
export function LinkedFrom({ token, class: className }: { readonly token: RefToken; readonly class?: string }) {
  const [places, setPlaces] = useState<readonly LinkedPlace[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    setPlaces([]);
    linkedFrom(token, abort.signal).then(
      (found) => {
        if (!abort.signal.aborted) setPlaces(found);
      },
      () => undefined,
    );
    return () => abort.abort();
  }, [token.kind, token.name]);
  if (!places.length) return null;
  return (
    <div class={cx('kit-ref-linked', className)}>
      <span class="kit-ref-linked-label">{t('core.refs.linkedFrom')}</span>
      <ul>
        {places.map((place) => (
          <li key={`${place.place_kind}:${place.place_id}`}>
            <a href={place.url} class="kit-ref-linked-link">
              <Icon name={PLACE_ICONS[place.place_kind] ?? 'link'} size={12} />
              <span>{openedText(place)}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The kind's name and icon above a title, for card and page headers. */
export function kindLabel(token: RefToken, def: RefKindDef | undefined): string {
  return kindName(token.kind, def);
}
