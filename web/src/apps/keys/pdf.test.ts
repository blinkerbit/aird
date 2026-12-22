// The recovery-kit PDF, checked by parsing what the writer gives: a valid
// one-page A4 file (offsets, xref, stream length), the words in reading
// order, the QR code as filled rectangles, and the facts and instructions.
// Also the emailed kit's code.
import { describe, expect, it } from 'vitest';
import { qrModules, qrRuns } from '@kit/e2ee/qr';
import { CODE_ALPHABET, CODE_LENGTH, formatCode, makeCode } from './code';
import { kitText, pdfInput } from './kit';
import { kitPdf, kitPdfBlob, pdfString, textWidth, wrapText } from './pdf';

const WORDS = [
  'abandon', 'ability', 'able', 'about', 'above', 'absent', 'absorb', 'abstract', 'absurd', 'abuse', 'access', 'accident',
  'account', 'accuse', 'achieve', 'acid', 'acoustic', 'acquire', 'across', 'act', 'action', 'actor', 'actress', 'actual',
];

function parse(bytes: Uint8Array) {
  const file = String.fromCodePoint(...bytes);
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(file)?.[1]);
  const xref = file.slice(startxref);
  const size = Number(/\/Size (\d+)/.exec(xref)?.[1]);
  const offsets = [...xref.matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]));
  const objects = new Map<number, string>();
  offsets.forEach((offset, at) => {
    const end = file.indexOf('\nendobj\n', offset);
    objects.set(at + 1, file.slice(offset, end));
  });
  return { file, startxref, xref, size, offsets, objects };
}

const make = () =>
  kitPdf(
    pdfInput(WORDS, { site: 'example.net', user: 'ana', date: '20 December 2026', made: new Date(Date.UTC(2026, 11, 20, 9, 30)) }),
  );

describe('kitPdf', () => {
  it('is a well-formed PDF: header, objects at their xref offsets, startxref', () => {
    const { file, startxref, xref, size, offsets, objects } = parse(make());
    expect(file.startsWith('%PDF-1.4\n')).toBe(true);
    expect(xref.startsWith('xref\n0 9\n0000000000 65535 f \n')).toBe(true);
    expect(size).toBe(9);
    expect(offsets).toHaveLength(8);
    for (const [number, body] of objects) expect(body.startsWith(`${number} 0 obj\n`)).toBe(true);
    expect(file.slice(startxref, startxref + 4)).toBe('xref');
    expect(xref).toContain('/Root 1 0 R /Info 8 0 R');
  });

  it('has one A4 page with the three standard fonts', () => {
    const { objects } = parse(make());
    expect(objects.get(1)).toContain('/Type /Catalog /Pages 2 0 R');
    expect(objects.get(2)).toContain('/Kids [3 0 R] /Count 1');
    expect(objects.get(3)).toContain('/MediaBox [0 0 595.28 841.89]');
    const fonts = [4, 5, 6].map((number) => /\/BaseFont \/(\S+)/.exec(objects.get(number) ?? '')?.[1]);
    expect(fonts).toEqual(['Helvetica', 'Helvetica-Bold', 'Courier-Bold']);
  });

  it('declares the content stream length exactly', () => {
    const { objects } = parse(make());
    const stream = objects.get(7) ?? '';
    const length = Number(/\/Length (\d+)/.exec(stream)?.[1]);
    const body = stream.slice(stream.indexOf('stream\n') + 7, stream.lastIndexOf('\nendstream'));
    expect(body).toHaveLength(length);
  });

  it('writes the 24 words in order, numbered, in two columns of 12', () => {
    const { objects } = parse(make());
    const stream = objects.get(7) ?? '';
    const words = [...stream.matchAll(/\/F3 14 Tf (\S+) (\S+) Td \(([a-z]+)\) Tj/g)];
    expect(words.map((match) => match[3])).toEqual(WORDS);
    const columns = new Set(words.map((match) => match[1]));
    expect(columns.size).toBe(2);
    expect(Number(words[12]?.[2])).toBe(Number(words[0]?.[2])); // 13 sits level with 1
    for (let n = 1; n <= 24; n += 1) expect(stream).toContain(`(${n}.) Tj`);
  });

  it('draws the QR code of the words as filled rectangles', () => {
    const { objects } = parse(make());
    const stream = objects.get(7) ?? '';
    const qr = stream.slice(stream.indexOf('0 g\n'), stream.indexOf('\nf\n') + 2);
    const rects = qr.split('\n').filter((line) => line.endsWith(' re'));
    expect(rects).toHaveLength(qrRuns(qrModules(kitText(WORDS))).length);
    expect(kitText(WORDS)).toBe(WORDS.join(' '));
  });

  it('holds the title, site, username, date and instructions', () => {
    const { objects } = parse(make());
    const stream = objects.get(7) ?? '';
    for (const text of ['Aird recovery kit', 'example.net', 'ana', '20 December 2026', 'How to use it', 'Your 24 words']) expect(stream).toContain(pdfString(text));
    expect(objects.get(8)).toContain('/Title (Aird recovery kit)');
    expect(objects.get(8)).toContain('/CreationDate (D:20261220093000Z)');
  });

  it('is a PDF blob', () => {
    const blob = kitPdfBlob(pdfInput(WORDS, { site: 'x', user: 'y', date: 'z', made: new Date() }));
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeGreaterThan(2000);
  });
});

describe('PDF text', () => {
  it('escapes and keeps to WinAnsi', () => {
    expect(pdfString('a (b) \\ c')).toBe('(a \\(b\\) \\\\ c)');
    expect(pdfString('café')).toBe('(caf\\351)');
    expect(pdfString('日本')).toBe('(??)');
  });

  it('measures and wraps by the font metrics', () => {
    expect(textWidth('abc', 'F3', 10)).toBeCloseTo(18);
    expect(textWidth('W', 'F1', 10)).toBeGreaterThan(textWidth('i', 'F1', 10));
    const lines = wrapText('one two three four five six seven eight nine ten', 'F1', 11, 80);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(textWidth(line, 'F1', 11)).toBeLessThanOrEqual(80);
  });
});

describe('emailed kit code', () => {
  it('is 10 characters with no look-alikes', () => {
    const code = makeCode();
    expect(code).toHaveLength(CODE_LENGTH);
    for (const char of code) expect(CODE_ALPHABET).toContain(char);
    expect(CODE_ALPHABET).not.toMatch(/[01ILO]/);
  });

  it('draws again past the last whole multiple, so every symbol is as likely', () => {
    // 248 = 8 × 31: bytes 248..255 are skipped.
    let call = 0;
    const random = (bytes: Uint8Array) => {
      call += 1;
      bytes.fill(call === 1 ? 250 : 0);
      return bytes;
    };
    expect(makeCode(4, random)).toBe('2222');
    expect(call).toBe(2);
  });

  it('shows in two groups of five', () => {
    expect(formatCode('ABCDEFGHJK')).toBe('ABCDE FGHJK');
  });
});
