// A PDF's words for this device's search: pdf.js 6 documents have no
// destroy() (the loading task closes them), so a PDF must still give its text
// and be closed through its loading task.
import { describe, expect, it, vi } from 'vitest';
import { extractText, pdfText } from './text';

const closed = vi.fn(() => Promise.resolve());

vi.mock('pdfjs-dist/build/pdf.worker.mjs', () => ({}));
vi.mock('pdfjs-dist', () => ({
  getDocument: () => {
    const loadingTask = { destroy: closed, promise: null as unknown };
    // Shaped like pdf.js 6.5's PDFDocumentProxy: a loadingTask, and no destroy().
    const doc = {
      numPages: 2,
      loadingTask,
      getPage: (number: number) => Promise.resolve({ getTextContent: () => Promise.resolve({ items: [{ str: `Page ${number}` }, { str: 'loquat8080' }] }) }),
    };
    loadingTask.promise = Promise.resolve(doc);
    return loadingTask;
  },
}));

describe('pdfText', () => {
  it('reads every page and closes the document through its loading task', async () => {
    closed.mockClear();
    await expect(pdfText(new ArrayBuffer(8))).resolves.toBe('Page 1 loquat8080\nPage 2 loquat8080\n');
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('gives a PDF its words for search', async () => {
    await expect(extractText(new Blob(['%PDF-1.4']), 'application/pdf')).resolves.toContain('loquat8080');
  });
});
