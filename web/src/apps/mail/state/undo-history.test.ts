import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Done } from '../data/mutate';
import { forget, remember, takeLast, undoStack } from './context';

const done = (until?: number): Done => ({ handles: [], count: 1, undo: () => Promise.resolve(), done: Promise.resolve([]), ...(until === undefined ? {} : { until }) });

afterEach(() => {
  vi.useRealTimers();
  undoStack.value = [];
});

describe('the Ctrl+Z history', () => {
  it('walks back the last ten actions, newest first', () => {
    const all = Array.from({ length: 12 }, () => done());
    all.forEach((item, index) => remember(`a${index}`, item));
    expect(undoStack.value.map((item) => item.label)).toEqual(['a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10', 'a11']);
    expect(takeLast()?.label).toBe('a11');
    expect(takeLast()?.label).toBe('a10');
    forget(all[9] as Done);
    expect(takeLast()?.label).toBe('a8');
  });

  it("drops a deletion for good once it has been sent: the server can't bring it back", () => {
    vi.useFakeTimers();
    const now = Date.now();
    remember('move', done());
    remember('delete forever', done(now + 8000));
    // Within the hold, Ctrl+Z still cancels it.
    expect(takeLast(now + 1000)?.label).toBe('delete forever');
    remember('delete forever', done(now + 8000));
    // After it, Ctrl+Z skips it and undoes the action before.
    expect(takeLast(now + 9000)?.label).toBe('move');
    remember('delete again', done(now + 8000));
    vi.advanceTimersByTime(8001);
    expect(undoStack.value).toEqual([]);
  });
});
