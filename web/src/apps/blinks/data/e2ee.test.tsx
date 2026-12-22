// End-to-end blinks on the device: the composer prepares, seals the text and
// caption, cleans the photo (cleanPhoto at 1080 px) and makes the poster frame
// small (makeThumb), then posts only ciphertext; a space that isn't ready, or
// a device without keys, posts plain as before; the viewer side opens the
// text and decrypts the files. The real file format (lib/e2ee/files) is used,
// with a stand-in space.
import type { Signal } from '@preact/signals';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { forgetE2EE } from '@kit/e2ee/lib';
import type { AudienceInfo, Blink } from '../source/wire';
import { Composer } from '../ui/Composer';
import { openBlink, openTagNames, sealedMediaForm, sealerFor, sealText, type Sealer } from './e2ee';

const engine = vi.hoisted(() => ({
  posts: [] as { url: string; body: unknown }[],
  prepared: { id: 'blinkid0000000000000', space: 'blink:blinkid0000000000000', ready: true, waiting: [] as string[] },
  ready: { ready: true, waiting: [] as { username: string; name: string }[] },
  files: new Map<string, Blob>(),
}));
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<typeof EngineModule>()),
  getEngine: () => ({
    http: {
      post: (url: string, body: unknown) => {
        engine.posts.push({ url, body });
        if (url.endsWith('/ready')) return Promise.resolve(engine.ready);
        return Promise.resolve({ ...engine.prepared, audience: { mode: 'chats', people: [], tag: null, hide: [] } });
      },
      get: (url: string) => Promise.resolve(engine.files.get(url)),
    },
  }),
}));

const shell = vi.hoisted(() => {
  const flags: Record<string, boolean> = {};
  return { flags };
});
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({ flags: shell.flags, plugins: { blinks: true } }),
}));

const api = vi.hoisted(() => ({ audience: vi.fn(), postText: vi.fn(), postMedia: vi.fn(), postForm: vi.fn() }));
vi.mock('./api', async (original) => ({ ...(await original<Record<string, unknown>>()), blinksApi: api }));

const lib = vi.hoisted(() => ({
  state: null as unknown as Signal<string>,
  key: null as CryptoKey | null,
  cleaned: [] as [Blob, number][],
  thumbs: [] as Blob[],
  ensure: true,
}));
vi.mock('@lib/e2ee', async () => {
  const { signal: make } = await import('@preact/signals');
  const { encryptFile } = await import('@lib/e2ee/files/encrypt');
  const { decryptBlob } = await import('@lib/e2ee/files/decrypt');
  lib.state = make('on');
  const space = (id: string) => ({
    id,
    epoch: 1,
    ensure: () => Promise.resolve(lib.ensure),
    // A stand-in seal: the space, field and text, readable to the test only.
    seal: (field: string, text: string) => {
      const inner = [id, field, text].join('|');
      return Promise.resolve('e2e1.1.AAAAAAAAAAAAAAAA.' + btoa(inner).replace(/=/g, ''));
    },
    open: (field: string, sealed: string) => {
      const [space0, field0, text] = atob(sealed.split('.')[3] ?? '').split('|');
      return space0 === id && field0 === field ? Promise.resolve(text ?? '') : Promise.reject(new Error('wrong field'));
    },
    fileKey: () => Promise.resolve(lib.key!),
  });
  return {
    e2ee: { state: lib.state, me: make(null), deviceId: make('dev') },
    space,
    isSealed: (v: unknown) => typeof v === 'string' && v.startsWith('e2e1.'),
    openSafe: async (handle: ReturnType<typeof space>, field: string, value: string) => {
      try {
        return await handle.open(field, value);
      } catch {
        return '🔒';
      }
    },
    encryptFile,
    decryptBlob,
    cleanPhoto: (file: Blob, side: number) => {
      lib.cleaned.push([file, side]);
      return Promise.resolve(new Blob(['clean-photo-bytes'], { type: 'image/webp' }));
    },
    makeThumb: (file: Blob) => {
      lib.thumbs.push(file);
      return Promise.resolve(new Blob(['small-poster'], { type: 'image/webp' }));
    },
  };
});

async function bytesOf(blob: Blob): Promise<string> {
  return new TextDecoder().decode(await blob.arrayBuffer());
}

beforeEach(async () => {
  await import('@lib/e2ee');
  forgetE2EE();
  lib.key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  lib.state.value = 'on';
  lib.ensure = true;
  lib.cleaned = [];
  lib.thumbs = [];
  engine.posts = [];
  engine.files.clear();
  engine.prepared = { id: 'blinkid0000000000000', space: 'blink:blinkid0000000000000', ready: true, waiting: [] };
  engine.ready = { ready: true, waiting: [] };
  shell.flags = { e2ee: true };
  api.postText.mockResolvedValue({ id: 'B1', kind: 'text' });
  api.postForm.mockResolvedValue({ id: 'B2', kind: 'photo' });
  api.postMedia.mockResolvedValue({ id: 'B3', kind: 'photo' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sealing a blink', () => {
  it('prepares with the audience, keys the space and seals the text', async () => {
    const sealer = await sealerFor({ mode: 'chats', people: [], tag: null, hide: [] });
    expect(engine.posts[0]).toEqual({ url: '/api/next/blinks/prepare', body: { audience: { mode: 'chats', people: [], tag: null, hide: [] } } });
    expect(sealer?.space?.id).toBe('blink:blinkid0000000000000');
    const sealed = await sealText(sealer!, 'Morning!');
    expect(sealed.id).toBe('blinkid0000000000000');
    expect(sealed.text).toMatch(/^e2e1\.1\./);
    expect(sealed.text).not.toContain('Morning');
    expect(await sealer!.space!.open('body', sealed.text)).toBe('Morning!');
  });

  it('posts plain (with the prepared id) when someone in the audience is not on, and nothing new without keys', async () => {
    engine.prepared = { ...engine.prepared, ready: false, waiting: ['cleo'] };
    const notReady = await sealerFor(undefined);
    expect(notReady?.space).toBeNull();
    expect((await sealText(notReady!, 'Plain')).text).toBe('Plain');
    lib.state.value = 'locked';
    expect(await sealerFor(undefined)).toBeNull();
  });

  it('cleans the photo on the device and sends only ciphertext that opens back to it', async () => {
    const sealer = (await sealerFor(undefined)) as Sealer & { space: NonNullable<Sealer['space']> };
    const photo = new File(['raw-jpeg-with-gps'], 'p.jpg', { type: 'image/jpeg' });
    const form = await sealedMediaForm(sealer, { kind: 'photo', file: photo, caption: ' Beach ' });
    expect(lib.cleaned).toEqual([[photo, 1080]]);
    expect(form.get('id')).toBe('blinkid0000000000000');
    expect(form.get('e2e')).toBe('1');
    expect(form.get('epoch')).toBe('1');
    expect(form.get('mediaType')).toBe('image/webp');
    expect(form.get('caption') as string).toMatch(/^e2e1\./);
    const file = form.get('file') as File;
    const cipher = new Uint8Array(await file.arrayBuffer());
    expect(new TextDecoder().decode(cipher.slice(0, 8))).toBe('AIRDE2E\x01');
    expect(await bytesOf(file)).not.toContain('clean-photo-bytes');
    const { decryptBlob } = await import('@lib/e2ee/files/decrypt');
    expect(await bytesOf(await decryptBlob(file, lib.key!, 'image/webp'))).toBe('clean-photo-bytes');
  });

  it('a video goes encrypted with a small poster frame made by makeThumb', async () => {
    const sealer = (await sealerFor(undefined)) as Sealer & { space: NonNullable<Sealer['space']> };
    const poster = new Blob(['big-poster-still'], { type: 'image/jpeg' });
    const video = new Blob(['video-bytes'], { type: 'video/mp4' });
    const form = await sealedMediaForm(sealer, { kind: 'video', file: video, poster, duration: 9.5, width: 720, height: 1280 });
    expect(lib.thumbs).toEqual([poster]);
    expect(form.get('mediaType')).toBe('video/mp4');
    expect(form.get('duration')).toBe('9.500');
    const { decryptBlob } = await import('@lib/e2ee/files/decrypt');
    expect(await bytesOf(await decryptBlob(form.get('poster') as File, lib.key!))).toBe('small-poster');
    expect(await bytesOf(await decryptBlob(form.get('file') as File, lib.key!))).toBe('video-bytes');
  });
});

describe('opening a blink', () => {
  it('opens the text and decrypts the photo into an object URL', async () => {
    const sealer = (await sealerFor(undefined)) as Sealer & { space: NonNullable<Sealer['space']> };
    const form = await sealedMediaForm(sealer, { kind: 'photo', file: new Blob(['p']), caption: 'Beach' });
    engine.files.set('/api/next/blinks/media/blinkid0000000000000', form.get('file') as File);
    const made: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      made.push(blob as Blob);
      return 'blob:opened';
    });
    const blink: Blink = {
      id: 'blinkid0000000000000',
      by: 'ana',
      kind: 'photo',
      createdAt: 1,
      expiresAt: 2,
      seen: false,
      caption: form.get('caption') as string,
      mediaUrl: '/api/next/blinks/media/blinkid0000000000000',
      mediaType: 'image/webp',
      e2e: true,
      space: 'blink:blinkid0000000000000',
      epoch: 1,
    };
    const opened = await openBlink(blink);
    expect(opened).toEqual({ state: 'opened', caption: 'Beach', mediaUrl: 'blob:opened' });
    expect(await bytesOf(made[0]!)).toBe('clean-photo-bytes');
    // A value sealed as a caption doesn't open as the text (the field is part of the seal).
    const { caption: sealedCaption, ...rest } = blink;
    const other = await openBlink({ ...rest, kind: 'text', text: sealedCaption ?? '' });
    expect(other).toEqual({ state: 'locked', text: '🔒' });
  });

  it('opens sealed tag names for the audience picker', async () => {
    const space = (await import('@lib/e2ee')).space('self:ana');
    const name = await space.seal('tag:5:name', 'Family');
    const info: AudienceInfo = {
      audience: { mode: 'chats', people: [], tag: null, hide: [] },
      chats: [],
      tags: [
        { id: 5, name, count: 3, nameSpace: 'self:ana', nameField: 'tag:5:name' },
        { id: 6, name: 'Work', count: 2 },
      ],
    };
    const opened = await openTagNames(info);
    expect(opened.tags.map((tag) => tag.name)).toEqual(['Family', 'Work']);
  });
});

describe('the composer', () => {
  async function showAndPost(text: string) {
    api.audience.mockResolvedValue({ audience: { mode: 'chats', people: [], tag: null, hide: [] }, chats: [], tags: [] });
    const onDone = vi.fn();
    render(<Composer onDone={onDone} />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.input(screen.getByRole('textbox', { name: 'Text of the blink' }), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: /Post blink/ }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return onDone;
  }

  it('seals a text blink when the e2ee flag is on', async () => {
    const onDone = await showAndPost('Hello there');
    const sent = api.postText.mock.calls[0]![0] as { id: string; text: string };
    expect(sent.id).toBe('blinkid0000000000000');
    expect(sent.text).toMatch(/^e2e1\./);
    expect(onDone).toHaveBeenCalled();
  });

  it('changes nothing with the flag off', async () => {
    shell.flags = {};
    await showAndPost('Hello there');
    expect(engine.posts).toEqual([]);
    const sent = api.postText.mock.calls[0]![0] as { id?: string; text: string };
    expect(sent.text).toBe('Hello there');
    expect(sent.id).toBeUndefined();
  });
});

describe('saying before posting whether it is end to end', () => {
  async function showComposer() {
    api.audience.mockResolvedValue({ audience: { mode: 'chats', people: [], tag: null, hide: [] }, chats: [], tags: [] });
    render(<Composer onDone={vi.fn()} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
  }

  it('names who has not turned encryption on, without drafting anything', async () => {
    engine.ready = { ready: false, waiting: [{ username: 'cleo', name: 'Cleo' }] };
    await showComposer();
    expect((await screen.findByRole('status', {}, { timeout: 3000 })).textContent).toBe("Not end-to-end: Cleo hasn't turned on encryption");
    expect(engine.posts.map((sent) => sent.url)).toEqual(['/api/next/blinks/ready']);
  });

  it('says end-to-end when everyone is on', async () => {
    await showComposer();
    expect(await screen.findByText('End-to-end', {}, { timeout: 3000 })).toBeTruthy();
  });

  it('puts several names in one line', async () => {
    engine.ready = { ready: false, waiting: ['ana', 'ben', 'cleo', 'dee'].map((username) => ({ username, name: username.toUpperCase() })) };
    await showComposer();
    expect((await screen.findByRole('status', {}, { timeout: 3000 })).textContent).toBe("Not end-to-end: ANA, BEN, CLEO and 1 more haven't turned on encryption");
  });

  it('asks nothing when this device has no keys, or with the flag off', async () => {
    lib.state.value = 'locked';
    await showComposer();
    expect(screen.queryByRole('status')).toBeNull();
    expect(engine.posts).toEqual([]);
    cleanup();
    lib.state.value = 'on';
    shell.flags = {};
    await showComposer();
    expect(screen.queryByText('End-to-end')).toBeNull();
    expect(engine.posts).toEqual([]);
  });
});
