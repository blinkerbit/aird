// Signing out from anywhere ('@shell' signOut): wipe, forget cached pages, post /logout.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { signOut } from '@shell';

describe('signOut', () => {
  const posted: { action: string; method: string; xsrf: string | null }[] = [];
  const order: string[] = [];

  afterEach(() => {
    stopEngine();
    posted.length = 0;
    order.length = 0;
    document.querySelectorAll('form[action="/logout"]').forEach((form) => form.remove());
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  function watch(): void {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
      order.push('logout');
      posted.push({
        action: new URL(this.action, location.href).pathname,
        method: this.method,
        xsrf: (this.elements.namedItem('_xsrf') as HTMLInputElement | null)?.value ?? null,
      });
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: { postMessage: (message: { type?: string }) => order.push(message.type ?? '?') } },
    });
  }

  it('wipes this device, forgets cached pages, then posts /logout with the token', async () => {
    const { engine } = startTestEngine();
    watch();
    vi.spyOn(engine, 'wipe').mockImplementation(() => {
      order.push('wipe');
      return Promise.resolve();
    });
    await signOut();
    expect(order).toEqual(['wipe', 'aird-clear-pages', 'logout']);
    expect(posted).toEqual([{ action: '/logout', method: 'post', xsrf: 'test-xsrf' }]);
  });

  it('still signs out when there is no engine, or the wipe fails', async () => {
    watch();
    await signOut();
    const { engine } = startTestEngine();
    vi.spyOn(engine, 'wipe').mockRejectedValue(new Error('blocked'));
    await signOut();
    expect(posted.map((one) => one.action)).toEqual(['/logout', '/logout']);
  });
});
