// The sign bar on phones: a thin strip just above the keyboard that inserts a
// sign in one tap (@ # $$ %% // >> !! ~/), and a ➕ that opens the picker for
// every kind, and ⓘ for the signs guide. Its buttons never take focus, so the
// keyboard stays up.
import { useEffect, useState } from 'preact/hooks';
import type { RefKind } from '@contracts/refs';
import { SIGNS } from '@contracts/refs';
import { t } from '@lib/i18n';
import { kindDefsNow } from '@lib/refs/registry';
import { Icon } from '../icons';
import { Layer } from '../layer';
import { kindName } from './labels';

/** The signs on the bar, in order. */
export const BAR_KINDS: readonly RefKind[] = ['person', 'tag', 'list', 'poll', 'meet', 'mail', 'event', 'file'];

export interface SignBarProps {
  /** Shown (the text box has focus, on a phone). */
  readonly open: boolean;
  /** Only these kinds (default: every kind the person has). */
  readonly kinds?: readonly RefKind[];
  readonly onSign: (sign: string, kind: RefKind) => void;
  readonly onPicker: () => void;
  /** Shows ⓘ, which opens the signs guide. */
  readonly onGuide?: () => void;
}

/** How far the keyboard (or anything else) covers the bottom of the screen. */
export function useKeyboardInset(active: boolean): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const viewport = globalThis.visualViewport;
    if (!active || !viewport) return;
    const measure = () => setInset(Math.max(0, globalThis.innerHeight - (viewport.height + viewport.offsetTop)));
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
    };
  }, [active]);
  return inset;
}

/** The kinds the bar offers: those the person has (all of them until the kinds have loaded). */
export function barKinds(allowed?: readonly RefKind[]): RefKind[] {
  const have = new Set(kindDefsNow().map((def) => def.kind));
  return BAR_KINDS.filter((kind) => {
    if (allowed && !allowed.includes(kind) && !(kind === 'person' && allowed.includes('contact'))) return false;
    if (!have.size) return true;
    return have.has(kind) || (kind === 'person' && have.has('contact'));
  });
}

export function SignBar({ open, kinds, onSign, onPicker, onGuide }: SignBarProps) {
  const inset = useKeyboardInset(open);
  if (!open) return null;
  const offered = barKinds(kinds);
  const defs = kindDefsNow();
  return (
    <Layer name="popover">
      <div class="kit-ref-signbar" role="toolbar" aria-label={t('core.refs.signBar.label')} style={{ bottom: `${inset}px` }}>
        {offered.map((kind) => (
          <button
            key={kind}
            type="button"
            class="kit-ref-sign"
            aria-label={t('core.refs.signBar.insert', { sign: SIGNS[kind], kind: kindName(kind, defs.find((def) => def.kind === kind)) })}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onSign(SIGNS[kind], kind)}
          >
            {SIGNS[kind]}
          </button>
        ))}
        {/* ➕ and ⓘ stay in view at the end while the signs scroll under them. */}
        <span class="kit-ref-signbar-end">
          <button type="button" class="kit-ref-sign kit-ref-sign-more" aria-label={t('core.refs.signBar.more')} onPointerDown={(event) => event.preventDefault()} onClick={onPicker}>
            <Icon name="plus" size={16} />
          </button>
          {onGuide ? (
            <button type="button" class="kit-ref-sign" aria-label={t('core.refs.guide.open')} onPointerDown={(event) => event.preventDefault()} onClick={onGuide}>
              <Icon name="info" size={16} />
            </button>
          ) : null}
        </span>
      </div>
    </Layer>
  );
}
