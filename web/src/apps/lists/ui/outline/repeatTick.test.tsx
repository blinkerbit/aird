import { render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import type { ItemRecord } from '../../data/model';
import { expectNext, forgetTicks, useNextToast, WAIT_MS } from './repeatTick';

const line = (extra: Partial<ItemRecord> = {}): ItemRecord =>
  ({ id: 'i1', kind: 'checkbox', text: 'Water plants', done: false, dueAt: '2026-12-22T03:30:00.000Z', dueDate: null, repeat: 'FREQ=WEEKLY;BYDAY=TU', ...extra }) as ItemRecord;

function Probe({ items }: Readonly<{ items: readonly ItemRecord[] }>) {
  useNextToast(items);
  return null;
}

const messages = () => toasts.value.map((item) => item.message);

describe("a repeating task's tick in a list", () => {
  afterEach(() => {
    forgetTicks();
    toasts.value = [];
    vi.useRealTimers();
  });

  it('says where it went once the server has moved it', () => {
    const before = line();
    const view = render(<Probe items={[before]} />);
    expectNext(before);
    // Shown ticked at once: nothing yet.
    view.rerender(<Probe items={[{ ...before, done: true }]} />);
    expect(messages()).toEqual([]);
    view.rerender(<Probe items={[{ ...before, done: false, dueAt: '2026-12-29T03:30:00.000Z' }]} />);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatch(/^Done\. It repeats: next \D*29\b/);
    // Once only.
    view.rerender(<Probe items={[{ ...before, dueAt: '2026-12-29T03:30:00.000Z', text: 'Water the plants' }]} />);
    expect(messages()).toHaveLength(1);
  });

  it('says nothing for a refused tick, or a line that does not repeat', () => {
    const before = line();
    const view = render(<Probe items={[before]} />);
    expectNext(before);
    view.rerender(<Probe items={[{ ...before }]} />);
    const plain = line({ id: 'i2', repeat: null });
    expectNext(plain);
    view.rerender(<Probe items={[before, { ...plain, dueAt: '2026-12-29T03:30:00.000Z' }]} />);
    expect(messages()).toEqual([]);
  });

  it('forgets a tick the server never moved', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-22T10:00:00Z') });
    const before = line();
    const view = render(<Probe items={[before]} />);
    expectNext(before);
    vi.setSystemTime(Date.parse('2026-12-22T10:00:00Z') + WAIT_MS + 1);
    view.rerender(<Probe items={[{ ...before, dueAt: '2026-12-29T03:30:00.000Z' }]} />);
    expect(messages()).toEqual([]);
  });
});
