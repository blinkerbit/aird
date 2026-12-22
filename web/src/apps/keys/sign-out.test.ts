// Signing out with the e2ee flag on also wipes this device's keys
// (lib/e2ee signOutClear, after the engine's wipe, before /logout); with it
// off, lib/e2ee is never loaded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { signOut } from '@shell';
// signOut reads the shell's own sign-in state, which only a test sets by hand.
// eslint-disable-next-line aird-web/boundaries -- see above
import { me } from '@shell/state';

vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: { e2ee: true },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

describe('signOut and end-to-end keys', () => {
  const order: string[] = [];

  beforeEach(() => {
    resetFakeE2EE('on');
    fakeE2EE.impl.signOutClear = () => {
      order.push('keys');
      return Promise.resolve();
    };
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {
      order.push('logout');
    });
  });

  afterEach(() => {
    stopEngine();
    order.length = 0;
    me.value = null;
    document.querySelectorAll('form[action="/logout"]').forEach((form) => form.remove());
  });

  it('wipes the keys between the engine wipe and /logout', async () => {
    me.value = ME;
    const { engine } = startTestEngine();
    vi.spyOn(engine, 'wipe').mockImplementation(() => {
      order.push('wipe');
      return Promise.resolve();
    });
    await signOut();
    expect(order).toEqual(['wipe', 'keys', 'logout']);
  });

  it('still signs out when the keys can’t be wiped', async () => {
    me.value = ME;
    fakeE2EE.impl.signOutClear = () => Promise.reject(new Error('blocked'));
    await signOut();
    expect(order).toEqual(['logout']);
  });

  it('leaves lib/e2ee alone with the flag off', async () => {
    me.value = { ...ME, flags: { e2ee: false } };
    await signOut();
    me.value = { ...ME, flags: {} };
    await signOut();
    expect(order).toEqual(['logout', 'logout']);
  });
});
