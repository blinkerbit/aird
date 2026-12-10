import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTranslated, restoreOriginal, translateDocument } from './translate';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubTranslator(language: string): void {
  vi.stubGlobal('LanguageDetector', { create: () => Promise.resolve({ detect: () => Promise.resolve([{ detectedLanguage: language, confidence: 0.9 }]) }) });
  vi.stubGlobal('Translator', {
    availability: () => Promise.resolve('available'),
    create: () => Promise.resolve({ translate: (text: string) => Promise.resolve(`[${text}]`) }),
  });
}

describe('translateDocument', () => {
  it('translates text in place, keeping the spaces around it, and puts it back', async () => {
    stubTranslator('fr');
    const doc = new DOMParser().parseFromString('<p>  Bonjour  </p><p>\n\tSalut tout le monde \n</p><pre>  du code  </pre><p>x</p>', 'text/html');
    const texts = () => [...doc.querySelectorAll('p,pre')].map((node) => node.textContent);
    expect(await translateDocument(doc, 'en')).toEqual({ ok: true, from: 'fr' });
    expect(texts()).toEqual(['  [Bonjour]  ', '\n\t[Salut tout le monde] \n', '  du code  ', 'x']);
    expect(isTranslated(doc)).toBe(true);
    restoreOriginal(doc);
    expect(texts()).toEqual(['  Bonjour  ', '\n\tSalut tout le monde \n', '  du code  ', 'x']);
    expect(isTranslated(doc)).toBe(false);
  });

  it('leaves text already in the language alone', async () => {
    stubTranslator('en-GB');
    const doc = new DOMParser().parseFromString('<p>Hello there</p>', 'text/html');
    expect(await translateDocument(doc, 'en')).toEqual({ ok: false, reason: 'same' });
    expect(doc.body.textContent).toBe('Hello there');
  });
});
