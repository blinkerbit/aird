import { describe, expect, it } from 'vitest';
import { isBusy, registerBusy } from '@lib/busy';

describe('busy work', () => {
  it('is busy while any registered check says so, until it is undone', () => {
    let uploading = true;
    let calling = false;
    const stopUploads = registerBusy(() => uploading);
    const stopCalls = registerBusy(() => calling);
    expect(isBusy()).toBe(true);
    uploading = false;
    expect(isBusy()).toBe(false);
    calling = true;
    expect(isBusy()).toBe(true);
    stopCalls();
    expect(isBusy()).toBe(false);
    stopUploads();
  });

  it('registers the same check twice as two, each with its own undo', () => {
    const always = () => true;
    const first = registerBusy(always);
    const second = registerBusy(always);
    first();
    expect(isBusy()).toBe(true);
    second();
    expect(isBusy()).toBe(false);
  });

  it('treats a check that throws as idle', () => {
    const stop = registerBusy(() => {
      throw new Error('engine gone');
    });
    expect(isBusy()).toBe(false);
    stop();
  });
});
