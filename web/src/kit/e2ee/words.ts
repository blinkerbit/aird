// Checking typed or pasted words as the person types: the 24 recovery-kit
// words (BIP-39 English, with the checksum in the last word) and the six-word
// code a new device shows (docs/e2ee-format.md §3). The word list loads on
// first use, so screens that never ask for words never fetch it.

/** What the words typed so far amount to. */
export interface WordCheck {
  /** Lower-cased words, in order. */
  readonly words: readonly string[];
  /** Positions (0-based) of words that aren't in the list. */
  readonly unknown: readonly number[];
  /** As many words as wanted, all known. */
  readonly complete: boolean;
  /** Complete, and (for the kit) the checksum fits. */
  readonly valid: boolean;
}

export const KIT_WORDS = 24;
export const DEVICE_WORDS = 6;

let list: Promise<{ readonly words: readonly string[]; readonly index: ReadonlyMap<string, number> }> | null = null;

/** The BIP-39 English list and each word's index. */
export function wordList(): Promise<{ readonly words: readonly string[]; readonly index: ReadonlyMap<string, number> }> {
  list ??= import('@scure/bip39/wordlists/english.js').then(
    ({ wordlist }) => ({ words: wordlist, index: new Map(wordlist.map((word, at) => [word, at])) }),
    (error: unknown) => {
      list = null;
      throw error;
    },
  );
  return list;
}

/** Words in any case, separated by any whitespace, commas or numbers ("1. abandon 2. ability"). */
export function splitWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[̀-ͯ]/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean);
}

/** The BIP-39 checksum: the last 8 bits of 24 words are the first byte of SHA-256 of the other 256. */
async function checksumFits(indexes: readonly number[]): Promise<boolean> {
  let bits = '';
  for (const at of indexes) bits += at.toString(2).padStart(11, '0');
  const entropy = new Uint8Array(32);
  for (let byte = 0; byte < 32; byte += 1) entropy[byte] = Number.parseInt(bits.slice(byte * 8, byte * 8 + 8), 2);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', entropy));
  return Number.parseInt(bits.slice(256, 264), 2) === digest[0];
}

/** Check typed words against the list; `count` 24 also checks the kit's checksum. */
export async function checkWords(text: string, count: number): Promise<WordCheck> {
  const { index } = await wordList();
  const words = splitWords(text);
  const unknown = words.flatMap((word, at) => (index.has(word) ? [] : [at]));
  const complete = words.length === count && unknown.length === 0;
  let valid = complete;
  if (complete && count === KIT_WORDS) valid = await checksumFits(words.map((word) => index.get(word) ?? 0));
  return { words, unknown, complete, valid };
}
