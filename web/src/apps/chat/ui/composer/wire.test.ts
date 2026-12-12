import { describe, expect, it } from 'vitest';
import { editorHtml, joinWire, wireFromDoc, type DocNode } from './wire';

const text = (value: string, ...marks: string[]): DocNode => ({ type: 'text', text: value, marks: marks.map((type) => ({ type })) });
const p = (...content: DocNode[]): DocNode => ({ type: 'paragraph', content });
const doc = (...content: DocNode[]): DocNode => ({ type: 'doc', content });

describe('composer wire bodies', () => {
  it('sends unformatted text as typed: asterisks are text, lines stay lines', () => {
    expect(wireFromDoc(doc(p(text('a < b & **c**')), p(), p(), p(), p(text('next'))))).toBe('a < b & **c**\n\nnext');
    expect(wireFromDoc(doc(p(text('one'), { type: 'hardBreak' }, text('two'))))).toBe('one\ntwo');
    expect(wireFromDoc(doc(p(), p(text('  ')), p()))).toBe('');
    expect(wireFromDoc(doc(p(text('2 * 3 * 4'))))).toBe('2 * 3 * 4');
    // Text that looks like a tag is escaped, so it isn't read as formatting.
    expect(wireFromDoc(doc(p(text('use <b> here')), p(text('ok'))))).toBe('use &lt;b&gt; here<br>ok');
  });

  it('writes formatting as the HTML subset, nested as little as possible', () => {
    const body = wireFromDoc(doc(p(text('hi '), text('bo', 'bold'), text('th', 'bold', 'italic'), text(' <u>', 'underline'), text('x', 'strike'), text('c', 'code')), p(text('next'))));
    expect(body).toBe('hi <strong>bo<em>th</em></strong><u> &lt;u&gt;</u><s>x</s><code>c</code><br>next');
    const link = (href: string): DocNode => ({ type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href } }] });
    expect(wireFromDoc(doc(p(link('https://aird.example/d?a=1&b="2"'))))).toBe('<a href="https://aird.example/d?a=1&amp;b=&quot;2&quot;">docs</a>');
    // An unsafe link keeps its text and loses the link.
    expect(wireFromDoc(doc(p(link('javascript:alert(1)'), text('!', 'bold'))))).toBe('docs<strong>!</strong>');
  });

  it('writes lists and tables, cells with their bold and italic', () => {
    const li = (...content: DocNode[]): DocNode => ({ type: 'listItem', content });
    expect(wireFromDoc(doc(p(text('Plan:')), { type: 'bulletList', content: [li(p(text('milk'))), li(p(text('bread')), p(text('fresh')))] }, p(text('then'))))).toBe(
      'Plan:<ul><li>milk</li><li>bread<br>fresh</li></ul>then',
    );
    expect(wireFromDoc(doc({ type: 'orderedList', attrs: { start: 1 }, content: [li(p(text('one')))] }))).toBe('<ol><li>one</li></ol>');
    const cell = (type: string, ...content: DocNode[]): DocNode => ({ type, attrs: { colspan: 1 }, content: [p(...content)] });
    const table: DocNode = {
      type: 'table',
      content: [
        { type: 'tableRow', content: [cell('tableHeader', text('Name')), cell('tableHeader', text('Qty'))] },
        { type: 'tableRow', content: [cell('tableCell', text('Tea', 'bold')), cell('tableCell', text('2', 'italic'))] },
      ],
    };
    expect(wireFromDoc(doc(table, p()))).toBe('<table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td><strong>Tea</strong></td><td><em>2</em></td></tr></tbody></table>');
  });

  it('loads bodies into the editor and joins a failed send with what came after', () => {
    expect(editorHtml('a < b & c\n\nd')).toBe('<p>a &lt; b &amp; c</p><p></p><p>d</p>');
    expect(editorHtml('<strong>x</strong>')).toBe('<strong>x</strong>');
    expect(joinWire('one', 'two')).toBe('one\ntwo');
    expect(joinWire('<em>one</em>', 'a < b')).toBe('<em>one</em><br>a &lt; b');
    expect(joinWire('', 'two')).toBe('two');
  });
});
