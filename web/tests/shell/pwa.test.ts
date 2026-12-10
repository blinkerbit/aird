import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBusy } from '@lib/busy';
import { startServiceWorker } from '../../src/shell/pwa';

describe('a service worker update', () => {
  const postMessage = vi.fn();
  let undo: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    postMessage.mockClear();
    const registration = { waiting: { postMessage }, installing: null, addEventListener: vi.fn() };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register: vi.fn(() => Promise.resolve(registration)), addEventListener: vi.fn() },
    });
    vi.stubGlobal('requestIdleCallback', (run: () => void) => {
      run();
      return 1;
    });
  });

  afterEach(() => {
    undo?.();
    undo = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('takes over straight away when nothing is running', async () => {
    startServiceWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(postMessage).toHaveBeenCalledWith({ type: 'aird-skip-waiting' });
  });

  it('waits while an upload or a call runs, then takes over', async () => {
    let uploading = true;
    undo = registerBusy(() => uploading);
    startServiceWorker();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(postMessage).not.toHaveBeenCalled();
    uploading = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});
