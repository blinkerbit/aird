import { describe, expect, it } from 'vitest';
import { pasteKind, pastedFiles, tidyImage } from './clipboard';

function transfer(files: File[], html = ''): DataTransfer {
  return {
    files: files as unknown as FileList,
    getData: (type: string) => (type === 'text/html' ? html : ''),
    items: [] as unknown as DataTransferItemList,
    types: files.length ? ['Files'] : ['text/html'],
  } as unknown as DataTransfer;
}

describe('paste and drop', () => {
  it('tells files, inline images and plain text apart', () => {
    expect(pasteKind(transfer([new File(['x'], 'a.txt')]))).toBe('files');
    expect(pasteKind(transfer([], '<p><img src="data:image/png;base64,AAAA"></p>'))).toBe('inline');
    expect(pasteKind(transfer([], '<p>just text</p>'))).toBeNull();
    expect(pasteKind(null)).toBeNull();
    // Excel and Word put a picture of the copy beside its HTML: the HTML is what was meant.
    const picture = new File(['x'], 'image.png', { type: 'image/png' });
    expect(pasteKind(transfer([picture], '<table><tr><td>1</td></tr></table>'))).toBeNull();
    // A picture copied from a web page has HTML with no text: still a picture.
    expect(pasteKind(transfer([picture], '<meta charset="utf-8"><img src="https://x.example/a.png">'))).toBe('files');
  });

  it('renames generic pasted images to screenshot.<ext>', async () => {
    const named = await tidyImage(new File(['x'], 'image.png', { type: 'image/png' }));
    expect(named.name).toBe('screenshot.png');
    const kept = await tidyImage(new File(['x'], 'holiday photo.jpg', { type: 'image/jpeg' }));
    expect(kept.name).toBe('holiday photo.jpg');
  });

  it('recognises a GIF from its bytes', async () => {
    const gif = await tidyImage(new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], 'image.png', { type: 'image/png' }));
    expect(gif.type).toBe('image/gif');
    expect(gif.name).toBe('screenshot.gif');
  });

  it('turns inline data images into files but never SVG', async () => {
    const files = await pastedFiles(transfer([], '<img src="data:image/png;base64,iVBORw0KGgo="><img src="data:image/svg+xml;base64,PHN2Zz4=">'));
    expect(files?.map((f) => f.type)).toEqual(['image/png']);
  });
});
