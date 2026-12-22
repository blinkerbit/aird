// Blinks' requests (docs/blinks-notifications-api.md, "Blinks"). Everything
// but uploads goes through the engine's http, so errors are EngineErrors
// whose message is the server's `detail` (or its `error` code).
import { EngineError, getEngine } from '@engine';
import type { Audience, AudienceInfo, Blink, BlinkList, RingsReply, ViewersReply } from '../source/wire';

export const BLINKS_API = '/api/next/blinks';

const http = () => getEngine().http;

export interface TextBlinkInput {
  /** End to end: the prepared id (its audience was fixed then). */
  readonly id?: string;
  readonly text: string;
  readonly bg: number;
  readonly font: number;
  /** Absent: your last choice. */
  readonly audience?: Audience;
}

export interface MediaBlinkInput {
  /** End to end: the prepared id, when the blink goes plain after all. */
  readonly id?: string;
  readonly kind: 'photo' | 'video';
  readonly file: Blob;
  readonly fileName?: string;
  /** Videos: a JPEG or WebP still, made in the browser. */
  readonly poster?: Blob;
  /** Videos: length in seconds. */
  readonly duration?: number;
  readonly caption?: string;
  readonly audience?: Audience;
}

export const blinksApi = {
  rings: () => http().get<RingsReply>(`${BLINKS_API}/rings`),
  listOf: (username: string) => http().get<BlinkList>(`${BLINKS_API}/list`, { query: { by: username } }),
  postText: async (input: TextBlinkInput): Promise<Blink> => {
    const body = { ...(input.id ? { id: input.id } : {}), text: input.text, bg: input.bg, font: input.font, ...(input.audience ? { audience: input.audience } : {}) };
    return (await http().post<{ blink: Blink }>(`${BLINKS_API}/text`, body)).blink;
  },
  postMedia: (input: MediaBlinkInput, onProgress?: (sent: number, total: number) => void): Promise<Blink> => upload(mediaForm(input), onProgress),
  /** A form made elsewhere (an end-to-end blink, data/e2ee.ts). */
  postForm: (form: FormData, onProgress?: (sent: number, total: number) => void): Promise<Blink> => upload(form, onProgress),
  view: (id: string) => http().post<{ id: string; seen: boolean; first: boolean }>(`${BLINKS_API}/view`, { id }),
  viewers: (id: string) => http().get<ViewersReply>(`${BLINKS_API}/viewers`, { query: { id } }),
  remove: (id: string) => http().post<{ id: string; deleted: boolean }>(`${BLINKS_API}/delete`, { id }),
  mute: (username: string, muted: boolean) => http().post<{ username: string; muted: boolean }>(`${BLINKS_API}/mute`, { username, muted }),
  muted: () => http().get<{ usernames: string[] }>(`${BLINKS_API}/muted`),
  audience: () => http().get<AudienceInfo>(`${BLINKS_API}/audience`),
  saveAudience: async (audience: Audience): Promise<Audience> => (await http().post<{ audience: Audience }>(`${BLINKS_API}/audience`, { audience })).audience,
};

/** The multipart form POST /media takes. */
export function mediaForm(input: MediaBlinkInput): FormData {
  const form = new FormData();
  form.append('kind', input.kind);
  if (input.id) form.append('id', input.id);
  if (input.caption?.trim()) form.append('caption', input.caption.trim());
  if (input.duration !== undefined) form.append('duration', input.duration.toFixed(3));
  if (input.audience) form.append('audience', JSON.stringify(input.audience));
  form.append('file', named(input.file, input.fileName ?? (input.kind === 'photo' ? 'photo' : 'video')));
  if (input.poster) form.append('poster', named(input.poster, input.poster.type === 'image/webp' ? 'poster.webp' : 'poster.jpg'));
  return form;
}

/** A File with this name (a recorded clip or a canvas still is a nameless Blob). */
function named(blob: Blob, name: string): File {
  return blob instanceof File && blob.name ? blob : new File([blob], name, { type: blob.type });
}

const STATUS_CODES: Readonly<Record<number, EngineError['code']>> = {
  400: 'bad_request',
  401: 'auth_expired',
  403: 'forbidden',
  404: 'not_found',
  413: 'too_large',
  429: 'rate_limited',
};

/** An upload with progress (XMLHttpRequest: fetch can't report it). Without a listener, the engine's http. */
async function upload(form: FormData, onProgress?: (sent: number, total: number) => void): Promise<Blink> {
  const url = `${BLINKS_API}/media`;
  if (!onProgress || typeof XMLHttpRequest === 'undefined') {
    return (await http().request<{ blink: Blink }>(url, { method: 'POST', body: form, timeoutMs: 0 })).blink;
  }
  const xsrf = http().xsrf();
  return new Promise<Blink>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', url);
    request.setRequestHeader('X-XSRFToken', xsrf);
    request.setRequestHeader('Accept', 'application/json');
    request.responseType = 'json';
    request.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : 0);
    request.onerror = () => reject(new EngineError({ code: 'offline', message: 'No connection.' }));
    request.onload = () => {
      const body = request.response as { blink?: Blink; error?: string; detail?: string } | null;
      if (request.status >= 200 && request.status < 300 && body?.blink) {
        resolve(body.blink);
        return;
      }
      const code = STATUS_CODES[request.status] ?? (request.status >= 500 ? 'unavailable' : 'bad_request');
      reject(new EngineError({ code, status: request.status, message: body?.detail ?? body?.error ?? `HTTP ${request.status}` }));
    };
    request.send(form);
  });
}
