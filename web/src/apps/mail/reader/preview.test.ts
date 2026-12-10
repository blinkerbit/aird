// What can be previewed, and the picture viewer's zoom and turn.
import { describe, expect, it } from 'vitest';
import { imageBox, previewKind, zoomStep } from './preview';

describe('previews', () => {
  it('previews pictures, PDFs, text, Markdown and attached messages only', () => {
    expect(previewKind('image/png', 'a.png', 10)).toBe('image');
    expect(previewKind('application/octet-stream', 'scan.pdf', 10)).toBe('pdf');
    expect(previewKind('text/plain', 'notes.txt', 10)).toBe('text');
    expect(previewKind('application/octet-stream', 'README.md', 10)).toBe('markdown');
    expect(previewKind('message/rfc822', 'Fwd.eml', 10)).toBe('eml');
    expect(previewKind('text/calendar', 'invite.ics', 10)).toBe('text');
  });

  it('never previews HTML, SVG, Office files, audio or video, or anything too big', () => {
    expect(previewKind('text/html', 'page.html', 10)).toBeNull();
    expect(previewKind('image/svg+xml', 'logo.svg', 10)).toBeNull();
    expect(previewKind('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a.docx', 10)).toBeNull();
    expect(previewKind('audio/mpeg', 'a.mp3', 10)).toBeNull();
    expect(previewKind('video/mp4', 'a.mp4', 10)).toBeNull();
    expect(previewKind('image/png', 'huge.png', 40_000_000)).toBeNull();
    expect(previewKind('text/markdown', 'big.md', 2_000_000)).toBe('text');
  });

  it('zooms in steps and stops at either end', () => {
    expect(zoomStep(1, 1)).toBe(1.5);
    expect(zoomStep(1, -1)).toBe(0.75);
    expect(zoomStep(0.6, 1)).toBe(0.75);
    expect(zoomStep(4, 1)).toBe(4);
    expect(zoomStep(0.25, -1)).toBe(0.25);
  });

  it('fits a picture without enlarging it, and swaps its sides when turned', () => {
    expect(imageBox({ w: 2000, h: 1000 }, { w: 1000, h: 800 }, null, false)).toEqual({ width: 1000, height: 500, imageWidth: 1000, imageHeight: 500, scale: 0.5 });
    expect(imageBox({ w: 200, h: 100 }, { w: 1000, h: 800 }, null, false).scale).toBe(1);
    expect(imageBox({ w: 2000, h: 1000 }, { w: 1000, h: 800 }, null, true)).toEqual({ width: 400, height: 800, imageWidth: 800, imageHeight: 400, scale: 0.4 });
    expect(imageBox({ w: 200, h: 100 }, { w: 1000, h: 800 }, 2, true)).toEqual({ width: 200, height: 400, imageWidth: 400, imageHeight: 200, scale: 2 });
  });
});
