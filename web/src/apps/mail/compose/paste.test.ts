import { describe, expect, it } from 'vitest';
import { inlineOfficeStyles, listsFromText, pastedImages, pastedLists } from './paste';

const clipboard = (data: Readonly<Record<string, string>>, files: readonly File[] = []): DataTransfer => ({ getData: (type: string) => data[type] ?? '', files }) as unknown as DataTransfer;

describe('pasting', () => {
  it('keeps the HTML of an Excel or Word copy, which carries a picture of itself too', () => {
    const picture = new File(['x'], 'image.png', { type: 'image/png' });
    expect(pastedImages(clipboard({ 'text/html': '<table><tr><td>1</td></tr></table>', 'text/plain': '1' }, [picture]))).toEqual([]);
    // A screenshot on its own goes in as a picture; other files don't.
    expect(pastedImages(clipboard({}, [picture, new File(['y'], 'a.txt', { type: 'text/plain' })]))).toEqual([picture]);
    expect(pastedImages(null)).toEqual([]);
  });

  it('turns pasted bullets and numbers into lists', () => {
    expect(listsFromText('Shopping:\n- milk\n• bread\n\n1. first\n2) second')).toBe('<p>Shopping:</p><ul><li><p>milk</p></li><li><p>bread</p></li></ul><p></p><ol><li><p>first</p></li><li><p>second</p></li></ol>');
    expect(listsFromText('- <b>&\r\n- "x"')).toBe('<ul><li><p>&#60;b&#62;&#38;</p></li><li><p>&#34;x&#34;</p></li></ul>');
    // One list line, or dashes with no space after them, is an ordinary paste.
    expect(listsFromText('- only one\nplain line')).toBeNull();
    expect(listsFromText('-not a bullet\n-nor this')).toBeNull();
    // HTML that comes with the text keeps its own lists.
    expect(pastedLists(clipboard({ 'text/plain': '- a\n- b', 'text/html': '<ul><li>a</li><li>b</li></ul>' }))).toBeNull();
    expect(pastedLists(clipboard({ 'text/plain': '- a\n- b' }))).toBe('<ul><li><p>a</p></li><li><p>b</p></li></ul>');
  });

  it('folds Excel’s class styling into each cell, and onto its text', () => {
    const html =
      '<html><head><style><!--.xl65 {color:red; font-weight:700; mso-number-format:General;} td.xl66 {background:yellow;} @media print { .xl67 {color:blue;} }--></style></head>' +
      '<body><table><tr><td class="xl65">5</td><td class="xl66" style="text-align:right">6</td></tr></table></body></html>';
    const out = new DOMParser().parseFromString(inlineOfficeStyles(html), 'text/html');
    const [first, second] = [...out.querySelectorAll('td')];
    expect(first?.getAttribute('style')).toContain('font-weight:700');
    expect(first?.getAttribute('style')).not.toContain('mso-');
    expect(first?.querySelector('span')?.getAttribute('style')).toBe('color:red;font-weight:700');
    expect(first?.textContent).toBe('5');
    // The cell's own style wins over its class; a fill stays on the cell.
    expect(second?.getAttribute('style')).toBe('background:yellow;text-align:right');
    expect(second?.querySelector('span')).toBeNull();
  });

  it('folds Word’s paragraph styles in, and leaves other HTML as it is', () => {
    const out = inlineOfficeStyles('<style>p.MsoNormal {margin:0; font-family:Calibri;}</style><p class="MsoNormal">Hi</p>');
    expect(out).toContain('<p class="MsoNormal" style="font-family:Calibri;">Hi</p>');
    expect(inlineOfficeStyles('<p>Just text</p>')).toBe('<p>Just text</p>');
  });
});
