// Which attachments show, their sizes and icons.
import { describe, expect, it } from 'vitest';
import type { EmailBodyPart } from '../data/types';
import { downloadUrl, fileIcon, formatSize, likelyInline, visibleAttachments } from './attachments-data';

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

  it('writes sizes and picks icons', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(25 * 1024 * 1024)).toBe('25 MB');
    expect(fileIcon('image/png', 'a.png')).toBe('image');
    expect(fileIcon('application/octet-stream', 'report.PDF')).toBe('file-text');
    expect(fileIcon('text/calendar', 'invite.ics')).toBe('calendar');
    expect(fileIcon('application/octet-stream', 'thing.bin')).toBe('file');
  });

  it('builds download links with every part escaped', () => {
    expect(downloadUrl('a b', 'G/1', 'Q&A #2.pdf')).toBe('/api/mail/download/a%20b/G%2F1/Q%26A%20%232.pdf');
    expect(downloadUrl('a', 'b', '')).toBe('/api/mail/download/a/b/attachment');
  });
});
