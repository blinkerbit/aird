// Which attachments show, their sizes and icons; saving one into Files.
import { describe, expect, it, vi } from 'vitest';
import type { EmailBodyPart } from '../data/types';
import { downloadUrl, likelyInline, saveToFiles, visibleAttachments } from './attachments-data';

const posts = vi.hoisted(() => [] as unknown[][]);
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    http: {
      post: (url: string, body: unknown) => {
        posts.push([url, body]);
        return Promise.resolve({ path: 'Mail attachments/plan.pdf', name: 'plan.pdf', size: 1 });
      },
    },
  }),
}));

const part = (fields: Partial<EmailBodyPart>): EmailBodyPart => ({ blobId: 'b', type: 'application/pdf', size: 1, ...fields });

describe('attachments', () => {
  it('takes an inline picture with a Content-ID for part of the body', () => {
    expect(likelyInline(part({ type: 'image/png', cid: 'x@y' }))).toBe(true);
    expect(likelyInline(part({ type: 'image/png', cid: 'x@y', disposition: 'inline' }))).toBe(true);
    expect(likelyInline(part({ type: 'image/png', cid: 'x@y', disposition: 'attachment' }))).toBe(false);
    expect(likelyInline(part({ type: 'image/png' }))).toBe(false);
    expect(likelyInline(part({ type: 'application/pdf', cid: 'x@y' }))).toBe(false);
  });

  it('shows real files, and pictures the body didn’t show', () => {
    const parts = [part({ blobId: 'pdf' }), part({ blobId: 'logo', type: 'image/png', cid: 'logo' }), part({ blobId: 'pic', type: 'image/jpeg', cid: 'pic' }), part({ blobId: null })];
    expect(visibleAttachments(parts, null).map((one) => one.blobId)).toEqual(['pdf']);
    expect(visibleAttachments(parts, new Set(['logo'])).map((one) => one.blobId)).toEqual(['pdf', 'pic']);
    expect(visibleAttachments(undefined, null)).toEqual([]);
  });

  it('saves into Files naming the message it came from (for the "Email attachment" tag)', async () => {
    posts.length = 0;
    await saveToFiles('a1', part({ blobId: 'B1', name: 'plan.pdf' }), undefined, 'plan.pdf', { emailId: 'M1', subject: 'The plan' });
    await saveToFiles('a1', part({ blobId: 'B2', name: 'x.pdf' }), 'Work');
    expect(posts).toEqual([
      ['/api/mail/files/save', { accountId: 'a1', blobId: 'B1', name: 'plan.pdf', emailId: 'M1', subject: 'The plan' }],
      ['/api/mail/files/save', { accountId: 'a1', blobId: 'B2', name: 'x.pdf', folder: 'Work' }],
    ]);
  });

  it('builds download links with every part escaped', () => {
    expect(downloadUrl('a b', 'G/1', 'Q&A #2.pdf')).toBe('/api/mail/download/a%20b/G%2F1/Q%26A%20%232.pdf');
    expect(downloadUrl('a', 'b', '')).toBe('/api/mail/download/a/b/attachment');
  });
});
