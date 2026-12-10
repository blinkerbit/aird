// Contact photos: cropped to a centred square of at most 512 px, sent as JPEG,
// set in place of the old photo, and loaded once per visit.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEngine, stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests drive the engine against FakeJmap (engine/testing/index.ts); the rule lacks the test exception for sections
import { FakeJmap, startTestEngine } from '@engine/testing';
import type { Card, Media } from '../model/card';
import { photoUrl, removePhotoPatch, resizePhoto, uploadPhoto } from './photos';

/** A canvas that records what is drawn on it (happy-dom has no 2D canvas). */
function fakeCanvas() {
  const drawn: number[][] = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillStyle: '', fillRect: () => undefined, drawImage: (_image: unknown, ...box: number[]) => drawn.push(box) }),
    toBlob: (done: (blob: Blob | null) => void, type: string) => done(new Blob(['jpeg'], { type })),
  };
  const create = document.createElement.bind(document);
  const fake = (tag: string) => (tag === 'canvas' ? canvas : create(tag));
  vi.spyOn(document, 'createElement').mockImplementation(fake as unknown as typeof document.createElement);
  return { canvas, drawn };
}

function bitmap(width: number, height: number) {
  const image = { width, height, close: vi.fn() };
  vi.stubGlobal('createImageBitmap', vi.fn(() => Promise.resolve(image)));
  return image;
}

const card = (media?: Record<string, Media>): Card => ({ id: 'c1', ...(media ? { media } : {}) });

describe('contact photos', () => {
  afterEach(() => {
    stopEngine();
    vi.unstubAllGlobals();
  });

  it('crops a centred square of at most 512 px and saves it as JPEG', async () => {
    const image = bitmap(1200, 800);
    const { canvas, drawn } = fakeCanvas();
    const out = await resizePhoto(new Blob(['png'], { type: 'image/png' }));
    expect(out.type).toBe('image/jpeg');
    expect([canvas.width, canvas.height]).toEqual([512, 512]);
    expect(drawn).toEqual([[200, 0, 800, 800, 0, 0, 512, 512]]);
    expect(image.close).toHaveBeenCalled();
  });

  it('keeps a small photo at its own size', async () => {
    bitmap(300, 400);
    const { canvas, drawn } = fakeCanvas();
    await resizePhoto(new Blob(['png'], { type: 'image/png' }));
    expect([canvas.width, canvas.height]).toEqual([300, 300]);
    expect(drawn).toEqual([[0, 50, 300, 300, 0, 0, 300, 300]]);
  });

  it('uploads a photo and puts it in place of the old one, leaving a logo alone', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    startTestEngine({ server: new FakeJmap() });
    const photo = new Blob(['jpeg'], { type: 'image/jpeg' });

    const replaced = await uploadPhoto('a1', card({ m1: { kind: 'photo', blobId: 'old' }, m2: { kind: 'logo', uri: 'https://logo.example/l.png' } }), photo);
    expect(Object.keys(replaced)).toEqual(['media/m1']);
    const sent = replaced['media/m1'] as Media;
    expect(sent.kind).toBe('photo');
    expect(sent.mediaType).toBe('image/jpeg');
    expect(sent.blobId).toMatch(/^blob/u);

    expect(Object.keys(await uploadPhoto('a1', card({ m1: { kind: 'logo', uri: 'https://logo.example/l.png' } }), photo))).toEqual(['media/m2']);
    expect(Object.keys(await uploadPhoto('a1', card(), photo))).toEqual(['media']);
  });

  it('removes only photos', () => {
    expect(removePhotoPatch(card({ m1: { kind: 'photo', blobId: 'b1' }, m2: { kind: 'logo', uri: 'https://logo.example/l.png' }, m3: { blobId: 'b3' } }))).toEqual({ 'media/m1': null, 'media/m3': null });
  });

  it('loads each photo once and reuses it, and shows linked photos as they are', async () => {
    startTestEngine({ server: new FakeJmap() });
    const { blobId } = await getEngine().upload('a1', new Blob(['jpeg'], { type: 'image/jpeg' }));
    const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo');
    const media: Media = { kind: 'photo', blobId, mediaType: 'image/jpeg' };
    const first = photoUrl('a1', media);
    expect(photoUrl('a1', { ...media })).toBe(first);
    expect(await first).toBe('blob:photo');
    expect(made).toHaveBeenCalledTimes(1);
    expect(await photoUrl('a1', { kind: 'photo', uri: 'https://photos.example/p.jpg' })).toBe('https://photos.example/p.jpg');
  });
});
