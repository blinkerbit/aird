// Live notices: a toast by default, a section's own renderer for its kinds,
// shown by one tab in front only, and left to the web push when hidden.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Notify } from '@contracts/wire.generated';
import { fakeLocks } from '@engine/testing';
import { toasts } from '@kit/toast';
import { registerNoticeRenderer } from '@shell';
import { showNotice, startNotices } from '../../src/shell/notices';

let next = 1;
function notice(kind = 'calendar.alert', extra: Partial<Notify> = {}): Notify {
  return { type: 'notify', notifyId: `n${next++}`, kind, title: 'Stand-up', body: 'in 5 minutes', url: '/calendar', at: Date.now(), ...extra };
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
}

afterEach(() => {
  toasts.value = [];
  Reflect.deleteProperty(document, 'visibilityState');
  vi.restoreAllMocks();
});

describe('notices', () => {
  it('shows a toast that opens the notice', async () => {
    expect(await showNotice(notice('mail.new', { title: 'Ben', body: 'Lunch?' }), null)).toBe(true);
    expect(toasts.value).toHaveLength(1);
    expect(toasts.value[0]).toMatchObject({ message: 'Ben: Lunch?', tone: 'info' });
    expect(toasts.value[0]?.action?.label).toBe('Open');
  });

  it("uses a section's renderer for its kind instead of the toast, until it unregisters", async () => {
    const render = vi.fn();
    const stop = registerNoticeRenderer('calendar.alert', render);
    const alert = notice();
    expect(await showNotice(alert, null)).toBe(true);
    expect(render).toHaveBeenCalledWith(alert);
    expect(toasts.value).toHaveLength(0);
    // Other kinds still toast.
    await showNotice(notice('booking.new'), null);
    expect(toasts.value).toHaveLength(1);
    stop();
    await showNotice(notice(), null);
    expect(render).toHaveBeenCalledTimes(1);
    expect(toasts.value).toHaveLength(2);
  });

  it('falls back to the toast when the renderer declines or fails', async () => {
    const stop = registerNoticeRenderer('calendar.alert', () => false);
    await showNotice(notice(), null);
    expect(toasts.value).toHaveLength(1);
    stop();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stopBroken = registerNoticeRenderer('calendar.alert', () => {
      throw new Error('broken');
    });
    await showNotice(notice(), null);
    expect(toasts.value).toHaveLength(2);
    expect(quiet).toHaveBeenCalled();
    stopBroken();
  });

  it('a later renderer replaces an earlier one, and the earlier unregister leaves it be', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = registerNoticeRenderer('calendar.alert', first);
    const stopSecond = registerNoticeRenderer('calendar.alert', second);
    stopFirst();
    await showNotice(notice(), null);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    stopSecond();
  });

  it('shows each notice in one tab only', async () => {
    vi.useFakeTimers();
    try {
      const locks = fakeLocks();
      const render = vi.fn();
      const stop = registerNoticeRenderer('calendar.alert', render);
      const alert = notice();
      // Two tabs of the same browser get the same frame.
      const shown = await Promise.all([showNotice(alert, locks), showNotice(alert, locks)]);
      expect(shown.sort()).toEqual([false, true]);
      expect(render).toHaveBeenCalledTimes(1);
      // Another notice is its own.
      expect(await showNotice(notice(), locks)).toBe(true);
      expect(render).toHaveBeenCalledTimes(2);
      await vi.runAllTimersAsync();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves notices to the web push while the tab is hidden', async () => {
    setHidden(true);
    const render = vi.fn();
    const stop = registerNoticeRenderer('calendar.alert', render);
    expect(await showNotice(notice(), null)).toBe(false);
    expect(render).not.toHaveBeenCalled();
    expect(toasts.value).toHaveLength(0);
    stop();
  });

  it('shows what the engine hears', async () => {
    let listener: ((frame: Notify) => void) | undefined;
    const stop = startNotices(
      {
        onNotify: (fn) => {
          listener = fn;
          return () => undefined;
        },
      },
      null,
    );
    listener?.(notice('mail.new'));
    await vi.waitFor(() => expect(toasts.value).toHaveLength(1));
    stop();
  });
});
