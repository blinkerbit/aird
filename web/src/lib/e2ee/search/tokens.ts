// Search tokens (docs/e2ee-api.md §2.5): lower-cased, accent-folded words, and
// each word's prefixes of 2 to 10 characters (a longer word is found by its
// first 10). A query word matches by its own first 10 characters.

export const MIN_TOKEN = 2;
export const MAX_TOKEN = 10;
/** Tokens kept per document, so one huge text can't fill the index. */
export const MAX_DOC_TOKENS = 4000;

/** "Crème Brûlée" → ['creme', 'brulee']. */
export function words(text: string): string[] {
  const folded = text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
  return folded.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Every prefix of 2–10 characters of every word, once each. */
export function docTokens(text: string): string[] {
  const out = new Set<string>();
  for (const word of words(text)) {
    const chars = [...word];
    for (let n = MIN_TOKEN; n <= Math.min(MAX_TOKEN, chars.length); n++) {
      out.add(chars.slice(0, n).join(''));
      if (out.size >= MAX_DOC_TOKENS) return [...out];
    }
  }
  return [...out];
}

/** The tokens a query looks up: each word cut to 10 characters. */
export function queryTokens(text: string): string[] {
  const out = new Set<string>();
  for (const word of words(text)) {
    const chars = [...word];
    if (chars.length >= MIN_TOKEN) out.add(chars.slice(0, MAX_TOKEN).join(''));
  }
  return [...out];
}
