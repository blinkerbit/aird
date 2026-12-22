// The look every key screen shares: a centred card on wide screens, the whole
// screen on phones (or a narrow tile), a row of progress dots for guides, and
// the actions at the bottom. Also the "check one word" step and the guard
// that keeps a reload from losing words shown only once.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { cx } from '@kit/cx';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { registerBusy, t } from '@shell';
import { loadE2EE } from '@kit/e2ee/lib';

export interface KeysFrameProps {
  readonly title: string;
  readonly lead?: ComponentChildren;
  /** Guides: which step (1-based) of how many. */
  readonly step?: readonly [number, number];
  readonly children?: ComponentChildren;
  /** Buttons, main one last. */
  readonly actions?: ComponentChildren;
  readonly class?: string;
}

/** The progress dots: done, current, still to come. */
export function StepDots({ at, of }: Readonly<{ at: number; of: number }>) {
  return (
    <ol class="keys-dots" aria-label={t('keys.step', { at, of })}>
      {Array.from({ length: of }, (_, index) => (
        <li key={index} class={cx('keys-dot', index + 1 < at && 'is-done', index + 1 === at && 'is-current')} aria-current={index + 1 === at ? 'step' : undefined} />
      ))}
    </ol>
  );
}

export function KeysFrame({ title, lead, step, children, actions, class: className }: KeysFrameProps) {
  const phone = useBreakpoint() === 'phone';
  const heading = useRef<HTMLHeadingElement>(null);
  // A new step's title takes focus, so screen readers and keyboards start there.
  useEffect(() => {
    heading.current?.focus({ preventScroll: false });
  }, [title]);
  return (
    <section class={cx('keys-screen', phone ? 'is-phone' : 'is-wide', className)}>
      <div class="keys-card">
        {step ? <StepDots at={step[0]} of={step[1]} /> : null}
        <h1 ref={heading} class="keys-title" tabIndex={-1}>
          {title}
        </h1>
        {lead ? <div class="keys-lead">{lead}</div> : null}
        {children ? <div class="keys-body">{children}</div> : null}
        {actions ? <div class="keys-actions">{actions}</div> : null}
      </div>
    </section>
  );
}

/** A warning box inside a key screen. */
export function KeysWarning({ children, tone = 'warning' }: Readonly<{ children: ComponentChildren; tone?: 'warning' | 'danger' | 'info' }>) {
  return (
    <p class={cx('keys-warning', `is-${tone}`)} role="note">
      <Icon name={tone === 'info' ? 'info' : 'warning'} size={18} />
      <span>{children}</span>
    </p>
  );
}

/** A line saying how something went. */
export function KeysOutcome({ error, done }: Readonly<{ error?: string | null; done?: string | null }>) {
  if (error) {
    return (
      <p class="keys-outcome is-error" role="alert">
        <Icon name="circle-alert" size={16} />
        <span>{error}</span>
      </p>
    );
  }
  if (done) {
    return (
      <p class="keys-outcome is-done" role="status">
        <Icon name="circle-check" size={16} />
        <span>{done}</span>
      </p>
    );
  }
  return null;
}

/**
 * While words shown only once are on screen: hold the shell's automatic
 * reloads, and ask before the tab closes or reloads.
 */
export function useLeaveGuard(active: boolean): void {
  const held = useRef(active);
  held.current = active;
  useEffect(() => registerBusy(() => held.current), []);
  useEffect(() => {
    if (!active) return;
    const onLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    globalThis.addEventListener('beforeunload', onLeave);
    return () => {
      globalThis.removeEventListener('beforeunload', onLeave);
    };
  }, [active]);
}

/** A word to check, picked once (not the same each time). */
export function pickWord(count: number, random: () => number = Math.random): number {
  return Math.min(count - 1, Math.floor(random() * count));
}

/** "Type word #7 from your kit": proves the kit was kept before moving on. */
export function ConfirmWord({
  words,
  onConfirmed,
  onBack,
  step,
}: Readonly<{ words: readonly string[]; onConfirmed: () => void; onBack: () => void; step?: readonly [number, number] }>) {
  const [index] = useState(() => pickWord(words.length));
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const number = index + 1;

  const check = async () => {
    setError(null);
    const lib = await loadE2EE();
    if (lib.confirmKitWord([...words], index, answer)) {
      onConfirmed();
      return;
    }
    setError(t('keys.confirm.wrong', { n: number }));
    throw new Error('wrong word');
  };

  return (
    <KeysFrame
      step={step}
      title={t('keys.confirm.title')}
      lead={<p>{t('keys.confirm.lead', { n: number })}</p>}
      actions={
        <>
          <Button variant="ghost" icon="arrow-left" onClick={onBack}>
            {t('keys.confirm.back')}
          </Button>
          <Button variant="primary" icon="check" onClick={check} onError={() => undefined} disabled={!answer.trim()}>
            {t('keys.confirm.check')}
          </Button>
        </>
      }
    >
      <form
        class="keys-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (answer.trim()) void check().catch(() => undefined);
        }}
      >
        <TextField
          label={t('keys.confirm.label', { n: number })}
          value={answer}
          onValue={(value) => {
            setAnswer(value);
            setError(null);
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellcheck={false}
          error={error}
        />
      </form>
    </KeysFrame>
  );
}
