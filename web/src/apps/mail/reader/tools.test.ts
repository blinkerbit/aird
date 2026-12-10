// Printing a message: its headers, the body as shown, and the attachment list.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import type { Email, EmailBodyPart } from '../data/types';
import { attachmentBlock, pauseReading, printPage, readAloud, restartReading, resumeReading, speaking, stopReading } from './tools';

const part = (fields: Partial<EmailBodyPart>): EmailBodyPart => ({ type: 'application/pdf', size: 2048, disposition: 'attachment', ...fields });

const ATTACHMENTS = [
  part({ blobId: 'b1', name: 'Invoice <May>.pdf' }),
  part({ blobId: 'b2', name: 'logo.png', type: 'image/png', disposition: 'inline', cid: 'logo@x' }),
  part({ blobId: 'b3', name: 'photo.jpg', type: 'image/jpeg', disposition: 'inline', cid: 'photo@x' }),
];

const EMAIL = {
  id: 'm1',
  subject: 'Your <b>invoice</b>',
  from: [{ name: 'Shop', email: 'shop@example.com' }],
  to: [{ name: null, email: 'me@example.com' }],
  sentAt: '2026-12-09T10:00:00Z',
  preview: 'Thanks for your order',
  attachments: ATTACHMENTS,
} as unknown as Email;

describe('printing', () => {
  it('lists the attachments, leaving out pictures the body showed', () => {
    const block = attachmentBlock(ATTACHMENTS, new Set(['b2']));
    expect(block).toContain('Invoice &#60;May&#62;.pdf');
    expect(block).toContain('photo.jpg');
    expect(block).not.toContain('logo.png');
    expect(block).toContain(t('mail.attachment.label', { count: 2 }));
  });

  it('leaves out inline pictures with a Content-ID while the body is unknown, and lists nothing when there are no files', () => {
    const block = attachmentBlock(ATTACHMENTS, null);
    expect(block).toContain('Invoice');
    expect(block).not.toContain('photo.jpg');
    expect(attachmentBlock([], null)).toBe('');
    expect(attachmentBlock(undefined)).toBe('');
  });

  it('prints the headers, the body as shown and the files, with held-back pictures hidden', () => {
    const doc = new DOMParser().parseFromString('<!doctype html><html><head><style>p{color:red}</style></head><body><p>Hello</p><img data-aird-held="1" alt="held"></body></html>', 'text/html');
    const html = printPage(EMAIL, doc, new Set(['b2', 'b3']));
    expect(html).toContain('<h1>Your &#60;b&#62;invoice&#60;/b&#62;</h1>');
    expect(html).toContain('shop@example.com');
    expect(html).toContain('<p>Hello</p>');
    expect(html).toContain('p{color:red}');
    expect(html).toContain('img[data-aird-held]{display:none!important}');
    expect(html).toContain('Invoice &#60;May&#62;.pdf');
    expect(html).not.toContain('photo.jpg');
    expect(html).toContain('Content-Security-Policy');
    expect(html).not.toContain('<script');
  });

  it('prints the preview when the body isn’t on screen', () => {
    expect(printPage(EMAIL, null)).toContain('Thanks for your order');
  });
});

// A stand-in for the browser's speech: it keeps what it was asked to say.
class Utterance {
  rate = 1;
  voice: unknown = null;
  lang = '';
  onboundary: ((event: { name: string; charIndex: number; charLength: number }) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

function fakeSpeech() {
  const spoken: Utterance[] = [];
  const synth = { speak: (utterance: Utterance) => spoken.push(utterance), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), getVoices: () => [{ voiceURI: 'amelie', lang: 'fr-FR', name: 'Amélie' }] };
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
  return { spoken, synth };
}

describe('read aloud', () => {
  afterEach(async () => {
    stopReading();
    vi.unstubAllGlobals();
    await setSetting('mail.read_rate', 1);
    await setSetting('mail.read_voice', '');
  });

  const doc = () => new DOMParser().parseFromString('<!doctype html><html><head><style>p{color:red}</style></head><body><p>Hello</p><p>world</p><details class="aird-quote"><summary>Show quoted text</summary>Old quote</details></body></html>', 'text/html');

  it('reads the subject, then the words of the message, leaving out folded quotes', () => {
    const { spoken } = fakeSpeech();
    readAloud(doc(), EMAIL, 'k1');
    expect(spoken.map((utterance) => utterance.text)).toEqual(['Your <b>invoice</b>. Hello world']);
    expect(speaking.value).toEqual({ key: 'k1', paused: false });
  });

  it('pauses and goes on, and stops when asked again', () => {
    const { synth } = fakeSpeech();
    readAloud(doc(), EMAIL, 'k1');
    pauseReading();
    expect(speaking.value).toEqual({ key: 'k1', paused: true });
    expect(synth.pause).toHaveBeenCalled();
    resumeReading();
    expect(speaking.value).toEqual({ key: 'k1', paused: false });
    readAloud(doc(), EMAIL, 'k1');
    expect(speaking.value).toBeNull();
    expect(synth.cancel).toHaveBeenCalled();
  });

  it('carries on from the last word with a new voice and speed', async () => {
    const { spoken } = fakeSpeech();
    readAloud(doc(), EMAIL, 'k1');
    const text = spoken[0]?.text ?? '';
    spoken[0]?.onboundary?.({ name: 'word', charIndex: text.indexOf('world'), charLength: 5 });
    await setSetting('mail.read_rate', 1.5);
    await setSetting('mail.read_voice', 'amelie');
    restartReading();
    expect(spoken[1]).toMatchObject({ text: 'world', rate: 1.5, lang: 'fr-FR' });
    // The first one ending (it was cancelled) doesn't stop the new one.
    spoken[0]?.onend?.();
    expect(speaking.value).toEqual({ key: 'k1', paused: false });
    spoken[1]?.onend?.();
    expect(speaking.value).toBeNull();
  });
});
