// Words of a file for this device's search (Encrypted storage's content
// search runs here: the server can't read the files). Text files give their
// first megabyte; PDFs their text layer, read with pdf.js on this device.

/** Text kept per file at most. */
const TEXT_MAX = 1_000_000;
/** PDF pages read at most. */
const PDF_PAGES = 200;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'xml', 'yaml', 'yml', 'ini', 'conf', 'cfg', 'toml',
  'js', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'cs', 'sh', 'sql', 'html', 'css', 'tex', 'srt', 'vtt',
]);

/** Whether a file is text people read and edit as text. */
export function isTextLike(name: string, type: string): boolean {
  if (type.startsWith('text/')) return true;
  if (/^application\/(json|xml|x-yaml|yaml|toml|sql|javascript)$/.test(type)) return true;
  return TEXT_EXT.has(name.split('.').pop()?.toLowerCase() ?? '');
}

interface PdfTextItem {
  readonly str?: string;
}
interface PdfTextPage {
  getTextContent(): Promise<{ readonly items: readonly PdfTextItem[] }>;
}
interface PdfTextDoc {
  readonly numPages: number;
  getPage(number: number): Promise<PdfTextPage>;
  /** pdf.js 6 closes a document through its loading task: the document itself has no destroy(). */
  readonly loadingTask: { destroy(): Promise<void> };
}

/** The text layer of a PDF, page by page, up to TEXT_MAX characters. */
export async function pdfText(data: ArrayBuffer): Promise<string> {
  // The worker code runs on the page, as in Files' PDF viewer.
  await import('pdfjs-dist/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist');
  const doc = (await pdfjs.getDocument({ data: new Uint8Array(data), useWasm: false, isOffscreenCanvasSupported: false }).promise) as unknown as PdfTextDoc;
  try {
    let out = '';
    for (let number = 1; number <= Math.min(doc.numPages, PDF_PAGES) && out.length < TEXT_MAX; number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      out += content.items.map((item) => item.str ?? '').join(' ') + '\n';
    }
    return out.slice(0, TEXT_MAX);
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

/** The words of a file for search ('' when it has none this device can read). */
export async function extractText(file: Blob, type: string): Promise<string> {
  if (type === 'application/pdf') return pdfText(await file.arrayBuffer());
  return (await file.slice(0, TEXT_MAX).text()).replace(/\0/g, ' ');
}
