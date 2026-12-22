// End-to-end blinks as shown (docs/build-notes/e2ee-built-G.md "Blinks"): the text,
// caption and files opened on this device; a plain blink as it came. The
// e2ee code loads only for a blink that is end to end.
import { useEffect, useState } from 'preact/hooks';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import type { OpenedBlink, Readiness } from '../data/e2ee';
import type { Audience, Blink } from '../source/wire';

function withoutFiles(blink: Blink): Blink {
  const copy: { -readonly [K in keyof Blink]: Blink[K] } = { ...blink };
  delete copy.mediaUrl;
  delete copy.thumbUrl;
  return copy;
}

/** An end-to-end blink opened on this device (data/e2ee.ts); a plain one as it came. */
export function useOpened(blink: Blink, onReady: () => void, withVideo = true): Blink & { readonly opened: OpenedBlink['state'] } {
  const sealed = blink.e2e === true && typeof blink.space === 'string';
  const [opened, setOpened] = useState<OpenedBlink | null>(null);
  useEffect(() => {
    if (!sealed) return undefined;
    let live = true;
    let made: OpenedBlink | null = null;
    setOpened(null);
    void import('../data/e2ee')
      .then((e2ee) => e2ee.openBlink(blink, withVideo))
      .then(
        (result) => {
          made = result;
          if (live) setOpened(result);
        },
        () => {
          if (live) setOpened({ state: 'locked' });
        },
      );
    return () => {
      live = false;
      void import('../data/e2ee').then((e2ee) => e2ee.revokeOpened(made));
    };
  }, [blink.id, sealed]);
  useEffect(() => {
    // Nothing will load: let the timer run.
    if (sealed && (opened?.state === 'locked' || (opened && blink.kind === 'text'))) onReady();
  }, [opened, sealed]);
  if (!sealed) return { ...blink, opened: 'plain' };
  // The server's URLs hold ciphertext: only the opened copies are shown.
  const rest = withoutFiles(blink);
  if (!opened) return { ...rest, text: '…', caption: '', opened: 'opening' };
  return {
    ...rest,
    text: opened.text ?? '🔒',
    caption: opened.caption ?? '',
    ...(opened.mediaUrl ? { mediaUrl: opened.mediaUrl } : {}),
    ...(opened.thumbUrl ? { thumbUrl: opened.thumbUrl } : {}),
    opened: opened.state,
  };
}

export function E2EEMark({ state }: Readonly<{ state: OpenedBlink['state'] }>) {
  if (state === 'plain') return null;
  return (
    <span class="blinks-e2e" data-state={state} title={t(state === 'locked' ? 'blinks.e2e.locked' : 'blinks.e2e.on')}>
      <Icon name="lock" size={12} />
      <span>{t(state === 'locked' ? 'blinks.e2e.locked' : 'blinks.e2e.on')}</span>
    </span>
  );
}

/** At most this many names in the composer's note, then "and 3 more". */
const NAMES = 3;

/**
 * Whether a blink to `audience` would be end to end (the e2ee flag on and this
 * device's keys open; null otherwise, and while it is asked). Asked again a
 * moment after the audience changes; nothing is drafted.
 */
export function useReadiness(audience: Audience | null, enabled: boolean): Readiness | null {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const key = audience ? JSON.stringify(audience) : '';
  useEffect(() => {
    setReadiness(null);
    if (!enabled || !audience) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      void import('../data/e2ee')
        .then((e2ee) => e2ee.readinessFor(audience))
        .then(
          (answer) => {
            if (live) setReadiness(answer);
          },
          () => undefined,
        );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, enabled]);
  return readiness;
}

function namesOf(waiting: Readiness['waiting']): string {
  const names = waiting.slice(0, NAMES).map((person) => person.name || person.username);
  if (waiting.length <= NAMES) return names.join(', ');
  return t('blinks.composer.e2e.andMore', { names: names.join(', '), count: waiting.length - NAMES });
}

/** Before posting: "End-to-end", or "Not end-to-end: Ana hasn't turned on encryption" (it would go readable). */
export function E2EENote({ readiness }: Readonly<{ readiness: Readiness | null }>) {
  if (!readiness) return null;
  if (readiness.ready) {
    return (
      <p class="blinks-note blinks-e2e-note" data-state="on">
        <Icon name="lock" size={14} />
        <span>{t('blinks.composer.e2e.on')}</span>
      </p>
    );
  }
  const names = namesOf(readiness.waiting);
  return (
    <p class="blinks-note blinks-e2e-note" data-state="waiting" role="status">
      <Icon name="lock-open" size={14} />
      <span>{t(readiness.waiting.length === 1 ? 'blinks.composer.e2e.waitingOne' : 'blinks.composer.e2e.waitingMany', { names })}</span>
    </p>
  );
}
