import { afterEach, describe, expect, it } from 'vitest';
import { toasts } from '@kit/toast';
import { installAttachBlob } from './attach-blob';
import { composerFor } from './composer-state';

type Host = { __AIRD_ATTACH_BLOB__?: (name: string, mime: string, b64: string) => void };

describe('Android attach hook', () => {
  afterEach(() => {
    toasts.value = [];
  });

  it("stages the app's image in the open composer", () => {
    const stop = installAttachBlob(() => 'c-blob');
    (globalThis as Host).__AIRD_ATTACH_BLOB__?.('', '', btoa('GIF89a'));
    const [file] = composerFor('c-blob').files.value;
    expect(file?.name).toBe('sticker.png');
    expect(file?.type).toBe('image/png');
    expect(file?.size).toBe(6);
    stop();
    expect((globalThis as Host).__AIRD_ATTACH_BLOB__).toBeUndefined();
  });

  it('says so when no conversation is open, and on bad data', () => {
    let key: string | null = null;
    const stop = installAttachBlob(() => key);
    (globalThis as Host).__AIRD_ATTACH_BLOB__?.('a.png', 'image/png', 'AAAA');
    key = 'c-bad';
    (globalThis as Host).__AIRD_ATTACH_BLOB__?.('a.png', 'image/png', '%%%');
    expect(toasts.value.map((x) => x.tone)).toEqual(['warning', 'error']);
    stop();
  });
});
