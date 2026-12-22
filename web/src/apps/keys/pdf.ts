// The recovery kit as a one-page A4 PDF, written here in the browser: no PDF
// library, no fonts to embed (the three standard fonts every reader has), and
// the QR code drawn as filled rectangles. What it holds: the title, the site,
// the username, the date, the 24 words in two columns, the QR code of the
// words, and short instructions (all words given in already translated).
//
// Text uses WinAnsi encoding: Latin letters, digits and common punctuation.
// Anything else (another script) prints as '?'; the words themselves are
// always plain a–z.
import { QR_QUIET, qrModules, qrRuns } from '@kit/e2ee/qr';

export interface KitPdfText {
  readonly title: string;
  readonly subtitle: string;
  readonly site: string;
  readonly user: string;
  readonly date: string;
  readonly wordsTitle: string;
  readonly qrCaption: string;
  readonly howTitle: string;
  /** One paragraph each, shown as a bulleted list. */
  readonly how: readonly string[];
  readonly footer: string;
}

export interface KitPdfInput {
  /** "example.net" */
  readonly site: string;
  readonly user: string;
  /** Already formatted for the person ("20 Dec 2026"). */
  readonly date: string;
  /** For the file's own creation date. */
  readonly made: Date;
  readonly words: readonly string[];
  /** What the QR code holds: the words, lower case, one space apart. */
  readonly qrText: string;
  readonly text: KitPdfText;
}

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 56;

type Font = 'F1' | 'F2' | 'F3';
/** F1 Helvetica, F2 Helvetica-Bold, F3 Courier-Bold. */
const FONTS: Readonly<Record<Font, string>> = { F1: 'Helvetica', F2: 'Helvetica-Bold', F3: 'Courier-Bold' };

// Glyph widths (1/1000 em) for ASCII 32–126, from the fonts' AFM files.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/** WinAnsi codes for the few characters outside Latin-1 that it has. */
const WIN_ANSI: Readonly<Record<string, number>> = {
  '€': 0x80,
  '…': 0x85,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
};

/** One WinAnsi byte for a character ('?' when it has none). */
function ansiByte(char: string): number {
  const special = WIN_ANSI[char];
  if (special !== undefined) return special;
  const code = char.codePointAt(0) ?? 63;
  if (code >= 32 && code <= 126) return code;
  if (code >= 0xa0 && code <= 0xff) return code;
  return 63;
}

/** A PDF string literal: (…) with \ ( ) escaped and bytes past ASCII as octal. */
export function pdfString(text: string): string {
  let out = '(';
  for (const char of text.normalize('NFC')) {
    const byte = ansiByte(char);
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += `\\${String.fromCodePoint(byte)}`;
    else if (byte < 32 || byte > 126) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCodePoint(byte);
  }
  return `${out})`;
}

/** Width of `text` in points. */
export function textWidth(text: string, font: Font, size: number): number {
  let units = 0;
  for (const char of text) {
    if (font === 'F3') {
      units += 600;
      continue;
    }
    const byte = ansiByte(char);
    const table = font === 'F2' ? HELVETICA_BOLD : HELVETICA;
    units += byte >= 32 && byte <= 126 ? (table[byte - 32] ?? 556) : 556;
  }
  return (units * size) / 1000;
}

/** Lines of at most `width` points, broken at spaces (a word longer than a line stays whole). */
export function wrapText(text: string, font: Font, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, font, size) > width) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** A number as PDF writes it: at most two decimals, no trailing zeros. */
function num(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** The page's drawing commands. */
class Page {
  readonly ops: string[] = [];

  text(x: number, y: number, font: Font, size: number, text: string, grey = 0): void {
    this.ops.push(`BT ${num(grey)} g /${font} ${num(size)} Tf ${num(x)} ${num(y)} Td ${pdfString(text)} Tj ET`);
  }

  /** Right-aligned at `x`. */
  textRight(x: number, y: number, font: Font, size: number, text: string, grey = 0): void {
    this.text(x - textWidth(text, font, size), y, font, size, text, grey);
  }

  strokeRect(x: number, y: number, w: number, h: number, grey = 0.75): void {
    this.ops.push(`${num(grey)} G 0.8 w ${num(x)} ${num(y)} ${num(w)} ${num(h)} re S`);
  }

  /** The QR code, its top-left corner at (x, top), `side` points square with the quiet zone. */
  qr(text: string, x: number, top: number, side: number): void {
    const modules = qrModules(text);
    const cell = side / (modules.size + QR_QUIET * 2);
    const rects = qrRuns(modules).map(
      ([row, start, length]) => `${num(x + (start + QR_QUIET) * cell)} ${num(top - (row + QR_QUIET + 1) * cell)} ${num(length * cell)} ${num(cell)} re`,
    );
    this.ops.push('0 g', ...rects, 'f');
  }
}

function drawKit(input: KitPdfInput): Page {
  const page = new Page();
  const { text } = input;
  const right = PAGE_W - MARGIN;
  const qrSide = 132;

  page.text(MARGIN, 778, 'F2', 22, text.title);
  for (const [at, line] of wrapText(text.subtitle, 'F1', 11, right - MARGIN - qrSide - 16).entries()) page.text(MARGIN, 756 - at * 14, 'F1', 11, line, 0.3);

  const rows: [string, string][] = [
    [text.site, input.site],
    [text.user, input.user],
    [text.date, input.date],
  ];
  rows.forEach(([label, value], at) => {
    const y = 712 - at * 18;
    page.text(MARGIN, y, 'F1', 11, label, 0.35);
    page.text(MARGIN + 92, y, 'F2', 11, value);
  });

  page.qr(input.qrText, right - qrSide, 790, qrSide);
  page.textRight(right, 790 - qrSide - 12, 'F1', 8, text.qrCaption, 0.35);

  // The words: 1–12 down the left, 13–24 down the right, in a light box.
  page.text(MARGIN, 628, 'F2', 13, text.wordsTitle);
  const perColumn = Math.ceil(input.words.length / 2);
  const lineH = 22;
  const firstY = 596;
  const boxTop = 614;
  const boxBottom = firstY - (perColumn - 1) * lineH - 14;
  page.strokeRect(MARGIN, boxBottom, right - MARGIN, boxTop - boxBottom);
  const columnW = (right - MARGIN) / 2;
  input.words.forEach((word, at) => {
    const column = Math.floor(at / perColumn);
    const row = at % perColumn;
    const x = MARGIN + 16 + column * columnW;
    const y = firstY - row * lineH;
    page.textRight(x + 20, y, 'F1', 11, `${at + 1}.`, 0.45);
    page.text(x + 30, y, 'F3', 14, word);
  });

  let y = boxBottom - 34;
  page.text(MARGIN, y, 'F2', 13, text.howTitle);
  y -= 22;
  for (const paragraph of text.how) {
    const lines = wrapText(paragraph, 'F1', 11, right - MARGIN - 16);
    page.text(MARGIN + 2, y, 'F1', 11, '•');
    for (const line of lines) {
      page.text(MARGIN + 16, y, 'F1', 11, line);
      y -= 15;
    }
    y -= 6;
  }

  for (const [at, line] of wrapText(text.footer, 'F1', 9, right - MARGIN).entries()) page.text(MARGIN, 64 - at * 12, 'F1', 9, line, 0.35);
  return page;
}

/** D:YYYYMMDDHHmmSSZ */
function pdfDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/** Objects in order (object n is objects[n - 1]), then the cross-reference table and trailer. */
function assemble(objects: readonly string[], infoRef: number): string {
  // A comment with bytes past 127 marks the file as binary for old tools.
  let out = '%PDF-1.4\n%âãÏÓ\n';
  const offsets: number[] = [];
  objects.forEach((body, at) => {
    offsets.push(out.length);
    out += `${at + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoRef} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** The kit as PDF bytes. */
export function kitPdf(input: KitPdfInput): Uint8Array<ArrayBuffer> {
  const content = drawKit(input).ops.join('\n');
  const fontRefs = (Object.keys(FONTS) as Font[]).map((font, at) => `/${font} ${4 + at} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << ${fontRefs} >> >> /Contents 7 0 R >>`,
    ...(Object.values(FONTS).map((base) => `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`)),
    // Content is ASCII only (pdfString escapes the rest), so its length in characters is its length in bytes.
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Title ${pdfString(input.text.title)} /Creator (Aird) /Producer (Aird) /CreationDate (${pdfDate(input.made)}) >>`,
  ];
  const file = assemble(objects, 8);
  // Every character is one byte (Latin-1) by construction.
  return Uint8Array.from(file, (char) => char.codePointAt(0) ?? 0);
}

export function kitPdfBlob(input: KitPdfInput): Blob {
  return new Blob([kitPdf(input)], { type: 'application/pdf' });
}
