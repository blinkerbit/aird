// What Blinks sends (docs/blinks-notifications-api.md, Blinks).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { blinksApi, mediaForm } from './api';

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly json?: unknown;
  readonly query?: unknown;
  readonly body?: unknown;
}

interface FakeEngine {
  http: EngineModule.Http | null;
  sent: Sent[];
  reply: unknown;
}

const engine = vi.hoisted((): FakeEngine => ({ http: null, sent: [], reply: null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

beforeEach(() => {
  engine.sent = [];
  engine.reply = {};
  const answer = (method: string, url: string, options: EngineModule.RequestOptions = {}, json?: unknown) => {
    engine.sent.push({ method, url, ...(json === undefined ? {} : { json }), ...(options.query ? { query: options.query } : {}), ...(options.body ? { body: options.body } : {}) });
    return Promise.resolve(engine.reply);
  };
  engine.http = {
    request: (url, options) => answer(options?.method ?? 'GET', url, options),
    get: (url, options) => answer('GET', url, options),
    post: (url, json, options) => answer('POST', url, options, json),
    put: (url, json, options) => answer('PUT', url, options, json),
    patch: (url, json, options) => answer('PATCH', url, options, json),
    del: (url, options) => answer('DELETE', url, options),
    xsrf: () => 'test-xsrf',
  } as EngineModule.Http;
});

describe('blinks api', () => {
  it('reads rings, a person, viewers and the audience', async () => {
    await blinksApi.rings();
    await blinksApi.listOf('ben');
    await blinksApi.viewers('B1');
    await blinksApi.audience();
    await blinksApi.muted();
    expect(engine.sent).toEqual([
      { method: 'GET', url: '/api/next/blinks/rings' },
      { method: 'GET', url: '/api/next/blinks/list', query: { by: 'ben' } },
      { method: 'GET', url: '/api/next/blinks/viewers', query: { id: 'B1' } },
      { method: 'GET', url: '/api/next/blinks/audience' },
      { method: 'GET', url: '/api/next/blinks/muted' },
    ]);
  });

  it('posts text, views, deletes, mutes and saves the audience', async () => {
    engine.reply = { blink: { id: 'B1' }, audience: { mode: 'chats', people: [], tag: null, hide: [] } };
    const audience = { mode: 'only' as const, people: ['ben'], tag: null, hide: [] };
    expect(await blinksApi.postText({ text: 'Hi', bg: 2, font: 1, audience })).toEqual({ id: 'B1' });
    await blinksApi.postText({ text: 'Again', bg: 0, font: 0 });
    await blinksApi.view('B1');
    await blinksApi.remove('B1');
    await blinksApi.mute('ben', true);
    await blinksApi.saveAudience(audience);
    expect(engine.sent).toEqual([
      { method: 'POST', url: '/api/next/blinks/text', json: { text: 'Hi', bg: 2, font: 1, audience } },
      { method: 'POST', url: '/api/next/blinks/text', json: { text: 'Again', bg: 0, font: 0 } },
      { method: 'POST', url: '/api/next/blinks/view', json: { id: 'B1' } },
      { method: 'POST', url: '/api/next/blinks/delete', json: { id: 'B1' } },
      { method: 'POST', url: '/api/next/blinks/mute', json: { username: 'ben', muted: true } },
      { method: 'POST', url: '/api/next/blinks/audience', json: { audience } },
    ]);
  });

  it('sends a video as a form with its poster, length and audience', () => {
    const file = new File([new Uint8Array([0, 0, 0, 24])], 'clip.mp4', { type: 'video/mp4' });
    const poster = new Blob([new Uint8Array([0xff, 0xd8])], { type: 'image/jpeg' });
    const form = mediaForm({ kind: 'video', file, fileName: 'clip.mp4', poster, duration: 12.5, caption: '  Goal  ', audience: { mode: 'chats', people: [], tag: null, hide: ['dee'] } });
    expect(form.get('kind')).toBe('video');
    expect(form.get('duration')).toBe('12.500');
    expect(form.get('caption')).toBe('Goal');
    expect(JSON.parse(form.get('audience') as string)).toEqual({ mode: 'chats', people: [], tag: null, hide: ['dee'] });
    expect((form.get('file') as File).name).toBe('clip.mp4');
    expect((form.get('poster') as File).name).toBe('poster.jpg');
    const photo = mediaForm({ kind: 'photo', file: new Blob(['x'], { type: 'image/png' }) });
    expect(photo.get('poster')).toBeNull();
    expect(photo.get('caption')).toBeNull();
    expect(photo.get('audience')).toBeNull();
  });

  it('uploads through the engine when nobody watches the progress', async () => {
    engine.reply = { blink: { id: 'B2', kind: 'photo' } };
    const blink = await blinksApi.postMedia({ kind: 'photo', file: new Blob(['x'], { type: 'image/jpeg' }) });
    expect(blink).toEqual({ id: 'B2', kind: 'photo' });
    expect(engine.sent[0]).toMatchObject({ method: 'POST', url: '/api/next/blinks/media' });
    expect(engine.sent[0]?.body).toBeInstanceOf(FormData);
  });
});
