// pdf.js ships its worker as a plain module without types. Mail imports it on
// the page so pdf.js runs in-page (it registers itself on globalThis).
declare module 'pdfjs-dist/build/pdf.worker.mjs';
