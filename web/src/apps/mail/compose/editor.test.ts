import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type MailEditor } from './editor';
import { inlineOfficeStyles } from './paste';

let current: MailEditor | null = null;

function editor(html = ''): MailEditor {
  const element = document.createElement('div');
  document.body.append(element);
  current = createEditor({ element, html, placeholder: 'Write', label: 'Message', dir: 'auto', spellcheck: true, lang: '', onChange: vi.fn(), onImage: () => Promise.resolve(null), onFiles: vi.fn(), onSubmit: vi.fn() });
  return current;
}

afterEach(() => {
  current?.destroy();
  current = null;
  document.body.innerHTML = '';
});

describe('the rich editor', () => {
  it('formats text: bold, headings, lists, alignment, colour and safe links only', () => {
    const api = editor('<p>Hello</p>');
    api.focus('end');
    api.insertHTML('<strong>bold</strong>');
    expect(api.getHTML()).toBe('<p>Hello<strong>bold</strong></p>');
    api.heading(2);
    expect(api.getHTML()).toMatch(/^<h2>Hello<strong>bold<\/strong><\/h2>/);
    api.heading(null);
    api.list('bullet');
    expect(api.getHTML()).toContain('<ul><li><p>Hello');
    api.list('bullet');
    api.align('center');
    expect(api.getHTML()).toContain('<p style="text-align: center;">Hello');
    api.insertHTML('<a href="javascript:alert(1)">bad</a> <a href="https://x.example">good</a>');
    expect(api.getHTML()).not.toContain('javascript:');
    expect(api.getHTML()).toContain('href="https://x.example"');
    // Undo takes back the last changes (quick ones go together).
    api.undo();
    expect(api.getHTML()).not.toContain('https://x.example');
    expect(api.getText('\n')).toContain('Hello');
    api.redo();
    expect(api.getHTML()).toContain('https://x.example');
  });

  it('makes tables with lines that show in other mail apps, and row and colour tools', () => {
    const api = editor('<p>Figures</p>');
    api.focus('end');
    api.table();
    const html = api.getHTML();
    expect(html).toContain('<table style="border-collapse: collapse;');
    expect(html.match(/<tr>/g)).toHaveLength(3);
    // Lines and padding on each cell, so the table looks like one in other mail apps.
    expect(html).toContain('<td style="border: 1px solid rgb(191, 191, 191); padding: 4px 8px;');
    api.tableAction('addRowAfter');
    expect(api.getHTML().match(/<tr>/g)).toHaveLength(4);
    api.cellColor('#ffff00');
    expect(api.getHTML()).toContain('background-color: #ffff00;');
    api.tableAction('deleteTable');
    expect(api.getHTML()).not.toContain('<table');
  });

  it('keeps Excel’s cell colours and text styling when its HTML is pasted', () => {
    const api = editor('<p></p>');
    api.focus('end');
    api.insertHTML(inlineOfficeStyles('<style>.xl65 {background:#ffc000; font-weight:700;}</style><table><tr><td class="xl65">42</td><td>17</td></tr></table>'));
    const html = api.getHTML();
    expect(html).toMatch(/<td[^>]*style="[^"]*background-color:\s*(?:#ffc000|rgb\(255, 192, 0\))/);
    expect(html).toContain('<strong>42</strong>');
  });

  it('puts pictures in the text, with their alt text, and resize handles', () => {
    const api = editor('<p>See</p>');
    api.focus('end');
    api.image('blob:chart', 'Sales chart');
    expect(api.getHTML()).toContain('<img src="blob:chart" alt="Sales chart"');
    expect(document.querySelector('[data-resize-handle]')).not.toBeNull();
  });

  it('notices an @mention being typed', () => {
    const api = editor('<p>Hi</p>');
    api.focus('end');
    api.insertHTML(' @an');
    expect(api.mentionAt()).toMatchObject({ query: 'an' });
    api.insertHTML(' and more');
    expect(api.mentionAt()).toBeNull();
  });
});
