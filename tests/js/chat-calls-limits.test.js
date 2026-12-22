// The call limits on the call screen (docs/meetings-plan.md): "Are you still
// there?" after an hour alone, and what the server's call_closed reasons say.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_LIMITS, callClosedText, createAloneWatch, limitsFrom } from '/static/js/chat-calls.js';

describe('the alone watch', () => {
  let alone;
  let asked;
  let cleared;
  let left;
  let watch;

  beforeEach(() => {
    vi.useFakeTimers();
    alone = true;
    asked = [];
    cleared = 0;
    left = 0;
    watch = createAloneWatch({
      isAlone: () => alone,
      limits: () => CALL_LIMITS,
      onAsk: (ms) => asked.push(ms),
      onClear: () => { cleared += 1; },
      onLeave: () => { left += 1; },
    });
  });

  afterEach(() => {
    watch.stop();
    vi.useRealTimers();
  });

  it('asks after an hour alone and leaves two minutes later', () => {
    watch.sync();
    vi.advanceTimersByTime(3600 * 1000 - 1);
    expect(asked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(asked).toEqual([120 * 1000]);
    expect(watch.asking()).toBe(true);
    vi.advanceTimersByTime(120 * 1000);
    expect(left).toBe(1);
    expect(watch.asking()).toBe(false);
  });

  it('Stay starts the hour again', () => {
    watch.sync();
    vi.advanceTimersByTime(3600 * 1000);
    watch.stay();
    expect(cleared).toBe(1);
    vi.advanceTimersByTime(120 * 1000);
    expect(left).toBe(0);
    vi.advanceTimersByTime(3600 * 1000 - 120 * 1000);
    expect(asked).toHaveLength(2);
  });

  it('someone joining puts the question away, and the clock starts again when they go', () => {
    watch.sync();
    vi.advanceTimersByTime(3600 * 1000);
    alone = false;
    watch.sync();
    expect(cleared).toBe(1);
    vi.advanceTimersByTime(10 * 3600 * 1000);
    expect(left).toBe(0);
    alone = true;
    watch.sync();
    watch.sync(); // a second change does not restart the clock
    vi.advanceTimersByTime(3600 * 1000);
    expect(asked).toHaveLength(2);
  });

  it('a session can set its own times', () => {
    const limits = limitsFrom({ limits: { alone_check_s: 60, alone_answer_s: 5, max_call_s: 'x' } });
    expect(limits).toEqual({ ...CALL_LIMITS, alone_check_s: 60, alone_answer_s: 5 });
    expect(limitsFrom({})).toEqual(CALL_LIMITS);
    const quick = createAloneWatch({
      isAlone: () => true,
      limits: () => limits,
      onAsk: (ms) => asked.push(ms),
      onClear: () => {},
      onLeave: () => { left += 1; },
    });
    quick.sync();
    vi.advanceTimersByTime(65 * 1000);
    expect(left).toBe(1);
  });
});

describe('server close reasons', () => {
  it('says why the call ended', () => {
    expect(callClosedText('max_length')).toMatch(/24-hour limit/);
    expect(callClosedText('alone')).toMatch(/nobody else/);
    expect(callClosedText('ended')).toMatch(/ended for everyone/);
    expect(callClosedText('deleted')).toMatch(/deleted/);
    expect(callClosedText('something-new')).toBe('Call ended');
  });
});
