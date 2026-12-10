// Translate a shown message in place with the browser's own translator (no
// text leaves the device). Where the browser has none, say so.
import { currentLanguage } from '@lib/i18n';

interface Translator {
  translate(text: string): Promise<string>;
  destroy?(): void;
}

interface TranslatorApi {
  availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
  create(options: { sourceLanguage: string; targetLanguage: string }): Promise<Translator>;
}

interface DetectorApi {
  create(): Promise<{ detect(text: string): Promise<readonly { detectedLanguage: string; confidence: number }[]> }>;
}

const MAX_NODES = 3000;
const originals = new WeakMap<Document, Map<Text, string>>();

export function canTranslate(): boolean {
  return 'Translator' in globalThis && 'LanguageDetector' in globalThis;
}

function textNodes(doc: Document): Text[] {
  const out: Text[] = [];
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement;
      if (!parent || ['STYLE', 'SCRIPT', 'CODE', 'PRE'].includes(parent.tagName)) return NodeFilter.FILTER_REJECT;
      return (node.textContent ?? '').trim().length > 1 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  while (walker.nextNode() && out.length < MAX_NODES) out.push(walker.currentNode as Text);
  return out;
}

export function isTranslated(doc: Document): boolean {
  return originals.has(doc);
}

/** Put the original text back. */
export function restoreOriginal(doc: Document): void {
  const saved = originals.get(doc);
  if (!saved) return;
  for (const [node, text] of saved) node.textContent = text;
  originals.delete(doc);
}

export type TranslateResult = { ok: true; from: string } | { ok: false; reason: 'unsupported' | 'same' | 'unavailable' };

export async function translateDocument(doc: Document, target = currentLanguage().split('-')[0] ?? 'en'): Promise<TranslateResult> {
  const api = (globalThis as unknown as { Translator?: TranslatorApi }).Translator;
  const detectorApi = (globalThis as unknown as { LanguageDetector?: DetectorApi }).LanguageDetector;
  if (!api || !detectorApi) return { ok: false, reason: 'unsupported' };
  const nodes = textNodes(doc);
  const sample = nodes
    .map((node) => node.textContent ?? '')
    .join(' ')
    .slice(0, 2000);
  const detector = await detectorApi.create();
  const [best] = await detector.detect(sample);
  const from = best?.detectedLanguage ?? 'und';
  if (from === 'und') return { ok: false, reason: 'unavailable' };
  if (from.split('-')[0] === target) return { ok: false, reason: 'same' };
  const availability = await api.availability({ sourceLanguage: from, targetLanguage: target });
  if (availability === 'unavailable') return { ok: false, reason: 'unavailable' };
  const translator = await api.create({ sourceLanguage: from, targetLanguage: target });
  const saved = new Map<Text, string>();
  try {
    for (const node of nodes) {
      const text = node.textContent ?? '';
      saved.set(node, text);
      // The spaces around the text stay as they were.
      const lead = text.slice(0, text.length - text.trimStart().length);
      const tail = text.slice(text.trimEnd().length);
      node.textContent = `${lead}${await translator.translate(text.trim())}${tail}`;
    }
  } finally {
    translator.destroy?.();
    originals.set(doc, saved);
  }
  return { ok: true, from };
}
