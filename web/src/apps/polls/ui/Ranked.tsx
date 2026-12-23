// A ranked poll's ballot (the Planner): every option in your order, best
// first. Drag an option by its handle, use its up and down buttons, or focus
// the handle and press the arrow keys; then "Vote" sends the order. Each row
// says how many people put it first; the full ballots are counted by instant
// runoff, so far while the poll is open and for good once it closes (see
// Outcome.tsx).
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren, TargetedKeyboardEvent, TargetedPointerEvent } from 'preact';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { formatLocale } from '@lib/time';
import { t } from '@shell';
import type { PollRecord } from '../data/model';
import { fullOrder, moved, optionText, sameOrder, storedRanking, tally } from '../data/model';
import { voteRanking } from '../data/store';
import { VotersLine } from './Slots';

interface Drag {
  readonly from: number;
  readonly to: number;
  readonly pointer: number;
}

/** Where the dragged option would go, on the row it is over: above it or below it. */
function dropSide(drag: Drag | null, index: number): 'before' | 'after' | undefined {
  if (drag?.to !== index || drag.from === index) return undefined;
  return drag.to < drag.from ? 'before' : 'after';
}

/** The row under `y` among `rows` (the last one past the end). */
function rowAt(rows: readonly HTMLElement[], y: number): number {
  for (let index = 0; index < rows.length; index += 1) {
    const box = rows[index]?.getBoundingClientRect();
    if (box && y < box.top + box.height / 2) return index;
  }
  return Math.max(0, rows.length - 1);
}

export function RankedBallot({ poll, closed, footer }: Readonly<{ poll: PollRecord; closed: boolean; footer: (voters: number) => ComponentChildren }>) {
  const stored = storedRanking(poll);
  const saved = fullOrder(poll, stored);
  const [draft, setDraft] = useState<readonly string[] | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [said, setSaid] = useState('');
  const rows = useRef<HTMLElement[]>([]);
  const order = draft ?? saved;
  const voted = stored.length > 0;
  const changed = !voted || !sameOrder(order, saved);
  const locale = formatLocale();

  // Once the engine shows the order sent, the draft has done its job.
  useEffect(() => {
    if (draft && voted && sameOrder(draft, saved)) setDraft(null);
  }, [draft, saved.join('\n'), voted]);

  const byId = new Map(poll.options.map((option) => [option.id, option]));
  const labelOf = (id: string) => {
    const option = byId.get(id);
    return option ? optionText(option, locale) : '';
  };
  // First choices as stored (yours included once you've voted).
  const counts = new Map(tally(poll, voted && stored[0] ? [stored[0]] : []).rows.map((row) => [row.option.id, row.votes]));
  const voters = poll.othersVoted + (voted ? 1 : 0);

  const move = (from: number, to: number) => {
    if (closed || to < 0 || to >= order.length || from === to) return;
    const next = moved(order, from, to);
    setDraft(next);
    setSaid(t('polls.ranked.movedTo', { label: labelOf(next[to] ?? ''), place: to + 1 }));
  };

  const send = async () => {
    const next = [...order];
    setDraft(next);
    const handle = voteRanking(poll.id, next);
    handle.done.catch(() => setDraft(null));
    await handle.queued;
  };
  const takeBack = async () => {
    setDraft(null);
    await voteRanking(poll.id, []).queued;
  };

  const onHandleKey = (index: number, event: TargetedKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const to = index + (event.key === 'ArrowUp' ? -1 : 1);
      move(index, to);
      // Keep the focus on the handle of the option that moved.
      requestAnimationFrame(() => rows.current[Math.max(0, Math.min(to, order.length - 1))]?.querySelector<HTMLElement>('.polls-rank-handle')?.focus());
    }
  };

  const onPointerDown = (index: number, event: TargetedPointerEvent<HTMLButtonElement>) => {
    if (closed || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ from: index, to: index, pointer: event.pointerId });
  };
  const onPointerMove = (event: TargetedPointerEvent<HTMLButtonElement>) => {
    if (drag?.pointer !== event.pointerId) return;
    const to = rowAt(rows.current, event.clientY);
    if (to !== drag.to) setDrag({ ...drag, to });
  };
  const onPointerUp = (event: TargetedPointerEvent<HTMLButtonElement>) => {
    if (drag?.pointer !== event.pointerId) return;
    setDrag(null);
    move(drag.from, drag.to);
  };

  return (
    <section class="polls-ballot" aria-label={t('polls.ballot')}>
      {closed ? null : <p class="polls-hint">{t('polls.hint.ranked')}</p>}
      <ol class="polls-rank-list">
        {order.map((id, index) => {
          const label = labelOf(id);
          const option = byId.get(id);
          return (
            <li
              key={id}
              ref={(element) => {
                if (element) rows.current[index] = element;
              }}
              class="polls-rank-row"
              data-dragging={drag?.from === index ? '' : undefined}
              data-drop={dropSide(drag, index)}
            >
              <span class="polls-rank-place" aria-hidden="true">
                {index + 1}
              </span>
              <button
                type="button"
                class="polls-rank-handle"
                aria-label={t('polls.ranked.handle', { label, place: index + 1, count: order.length })}
                aria-describedby={`polls-rank-help-${poll.id}`}
                disabled={closed}
                onKeyDown={(event) => onHandleKey(index, event)}
                onPointerDown={(event) => onPointerDown(index, event)}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={() => setDrag(null)}
              >
                <Icon name="grip" size={16} />
              </button>
              <span class="polls-rank-label">
                {label}
                {option && poll.showVoters ? <VotersLine names={option.voters ?? []} /> : null}
              </span>
              <span class="polls-rank-count">{t('polls.ranked.firsts', { count: counts.get(id) ?? 0 })}</span>
              {closed ? null : (
                <span class="polls-rank-moves">
                  <IconButton icon="chevron-up" size="sm" variant="ghost" label={t('polls.ranked.up', { label })} disabled={index === 0} onClick={() => move(index, index - 1)} />
                  <IconButton icon="chevron-down" size="sm" variant="ghost" label={t('polls.ranked.down', { label })} disabled={index === order.length - 1} onClick={() => move(index, index + 1)} />
                </span>
              )}
            </li>
          );
        })}
      </ol>
      <p id={`polls-rank-help-${poll.id}`} class="sr-only">
        {t('polls.ranked.keys')}
      </p>
      <p class="sr-only" aria-live="polite">
        {said}
      </p>
      <footer class="polls-ballot-foot">
        {footer(voters)}
        {closed ? null : (
          <span class="polls-rank-actions">
            {voted ? (
              <Button size="sm" variant="ghost" icon="undo" onClick={takeBack}>
                {t('polls.takeBack')}
              </Button>
            ) : null}
            <Button size="sm" variant="primary" icon="vote" disabled={!changed} onClick={send}>
              {voted ? t('polls.ranked.update') : t('polls.ranked.vote')}
            </Button>
          </span>
        )}
      </footer>
    </section>
  );
}
