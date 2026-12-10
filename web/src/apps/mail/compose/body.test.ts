import { beforeEach, describe, expect, it } from 'vitest';
import { setSetting } from '@shell';
import { assembleBody, signatureOf, splitDraft, textToParagraphs, type BodyInput } from './body';
import type { MailEditor } from './editor';

const editor = (html: string, text: string): MailEditor => ({ getHTML: () => html, getText: () => text }) as unknown as MailEditor;

const QUOTE = { html: '<p>On Monday, Ben wrote:</p><blockquote><p>Old news</p></blockquote>', text: 'On Monday, Ben wrote:\n> Old news' };

const input = (fields: Partial<BodyInput>): BodyInput => ({
  plain: false,
  text: '',
  editor: editor('<p>Hello <strong>Ben</strong></p>', 'Hello Ben'),
  signature: { html: '<p>Ana</p>', text: 'Ana' },
  quote: QUOTE,
  footer: true,
  fields: { name: 'Ana <Lima>', first_name: 'Ana', email: 'ana@x.example', date: '10 December 2026' },
  images: new Map(),
  ...fields,
});

beforeEach(async () => {
  await setSetting('mail.signature_delimiter', true);
  await setSetting('mail.signature_placement', 'below');
  await setSetting('mail.company_signature', { html: '<p>{{name}} at Example Co</p>', text: '{{name}} at Example Co' });
  await setSetting('mail.compose_direction', 'auto');
  await setSetting('mail.compose_language', '');
});

describe('the body as it goes out', () => {
  it('puts the signature under what was written, then the quote and the company footer', () => {
    const body = assembleBody(input({}));
    expect(body.html).toMatch(/^<div class="aird-body" dir="auto" style="[^"]+"><p>Hello <strong>Ben<\/strong><\/p><\/div><br><div class="aird-signature">-- <br><p>Ana<\/p><\/div><br><div class="aird-quote">/);
    expect(body.html).toContain('<div class="aird-footer"><p>Ana &#60;Lima&#62; at Example Co</p></div>');
    expect(body.text).toBe('Hello Ben\n\n-- \nAna\n\nOn Monday, Ben wrote:\n> Old news\n\nAna <Lima> at Example Co');
  });

  it('puts the signature at the very end when asked, and goes plain without HTML', async () => {
    await setSetting('mail.signature_placement', 'bottom');
    expect(assembleBody(input({ footer: false })).text).toBe('Hello Ben\n\nOn Monday, Ben wrote:\n> Old news\n\n-- \nAna');
    const plain = assembleBody(input({ plain: true, text: 'Typed', editor: null, quote: null, footer: false }));
    expect(plain).toEqual({ html: null, text: 'Typed\n\n-- \nAna', inline: [], own: 'Typed' });
  });

  it('writes in the font, size, direction and language set as defaults', async () => {
    await setSetting('mail.compose_font', 'serif');
    await setSetting('mail.compose_size', 'large');
    await setSetting('mail.compose_direction', 'rtl');
    await setSetting('mail.compose_language', 'ar');
    const html = assembleBody(input({ signature: null, quote: null, footer: false })).html ?? '';
    expect(html).toBe(`<div class="aird-body" dir="rtl" lang="ar" style="font-family:Georgia, 'Times New Roman', serif;font-size:17px"><p>Hello <strong>Ben</strong></p></div>`);
    await setSetting('mail.compose_font', 'sans');
    await setSetting('mail.compose_size', 'normal');
  });

  it('uses what the editor starts from while it is still loading', () => {
    const body = assembleBody(input({ editor: null, html: '<p>Draft text</p>', text: 'Draft text', signature: null, quote: null, footer: false }));
    expect(body.html).toContain('><p>Draft text</p></div>');
    expect(body.text).toBe('Draft text');
  });

  it('sends the pictures in the text as cid: parts, and only those', () => {
    const images = new Map([
      ['blob:one', { blobId: 'b1', cid: 'c1@aird', type: 'image/png', name: 'one.png', size: 10 }],
      ['blob:gone', { blobId: 'b2', cid: 'c2@aird', type: 'image/png', name: 'gone.png', size: 10 }],
    ]);
    const body = assembleBody(input({ editor: editor('<p><img src="blob:one"></p>', ''), images, quote: null, signature: null, footer: false }));
    expect(body.html).toContain('<img src="cid:c1@aird">');
    expect(body.inline).toEqual([{ blobId: 'b1', type: 'image/png', name: 'one.png', size: 10, cid: 'c1@aird' }]);
  });
});

describe('signatures', () => {
  it('takes the HTML or the text signature of the address, each made from the other when missing', () => {
    expect(signatureOf({ id: 'i1', textSignature: 'Ana\n<CEO>' })).toEqual({ html: 'Ana<br>&#60;CEO&#62;', text: 'Ana\n<CEO>' });
    expect(signatureOf({ id: 'i1', htmlSignature: '<p>Ana <b>Lima</b></p>' })).toEqual({ html: '<p>Ana <b>Lima</b></p>', text: 'Ana Lima' });
    expect(signatureOf({ id: 'i1', textSignature: ' ', htmlSignature: '' })).toBeNull();
    expect(signatureOf(null)).toBeNull();
  });
});

describe('a draft continued', () => {
  it('gets back exactly what was written, without the signature, quote or footer added again', () => {
    const saved = assembleBody(input({})).html ?? '';
    const parts = splitDraft(saved);
    expect(parts.own).toBe('<p>Hello <strong>Ben</strong></p>');
    expect(parts.signature).toBe(true);
    expect(parts.footer).toBe(true);
    expect(parts.quote?.html).toBe(QUOTE.html);
    expect(parts.quote?.text).toBe('On Monday, Ben wrote:\n> Old news');

    // Saved again from what was taken apart: the same message, nothing doubled.
    const again = assembleBody(input({ editor: editor(parts.own, 'Hello Ben'), quote: parts.quote })).html;
    expect(again).toBe(saved);
  });

  it('keeps a draft without any of the added parts as it is', () => {
    expect(splitDraft('<p>Only text</p>')).toEqual({ own: '<p>Only text</p>', quote: null, signature: false, footer: false });
  });

  it('turns plain text into paragraphs for the rich editor', () => {
    expect(textToParagraphs('One\r\nTwo <3\n')).toBe('<p>One</p><p>Two &#60;3</p><p></p>');
  });
});
