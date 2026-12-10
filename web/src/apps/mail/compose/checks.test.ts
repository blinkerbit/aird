import { beforeEach, describe, expect, it } from 'vitest';
import { setSetting } from '@shell';
import type { MailAccount } from '../data/accounts';
import { cannotSend, sendBlocker, sendQuestions, type CheckInput } from './checks';
import type { Upload } from './prepare';

const upload = (fields: Partial<Upload>): Upload => ({ key: 'k', name: 'a.pdf', type: 'application/pdf', size: 1, blobId: 'b1', progress: 1, error: null, ...fields });

const input = (fields: Partial<CheckInput>): CheckInput => ({
  recipients: [{ email: 'ben@y.example' }],
  subject: 'Plans',
  body: 'See you',
  uploads: [],
  carries: false,
  ownDomains: new Set(['x.example']),
  wrongFrom: null,
  ...fields,
});

const asked = (fields: Partial<CheckInput>) => sendQuestions(input(fields)).filter((question) => question.needed).map((question) => question.title);

beforeEach(async () => {
  await setSetting('mail.check_attachments', true);
  await setSetting('mail.confirm_external', false);
  await setSetting('mail.confirm_send', false);
});

describe('before sending', () => {
  it('stops for no recipients and for attachments not ready', () => {
    expect(sendBlocker(0, [])).toEqual({ key: 'mail.compose.noRecipients', tone: 'error' });
    expect(sendBlocker(1, [upload({ blobId: null })])).toEqual({ key: 'mail.compose.waitUploads', tone: 'warning' });
    expect(sendBlocker(1, [upload({ blobId: null, error: 'Too big' })])).toEqual({ key: 'mail.compose.failedUploads', tone: 'error' });
    expect(sendBlocker(1, [upload({})])).toBeNull();
    expect(cannotSend({ canSubmit: false } as MailAccount, { id: 'i1' })).toBe('mail.compose.cannotSend');
    expect(cannotSend({ canSubmit: true } as MailAccount, null)).toBe('mail.compose.noIdentity');
    expect(cannotSend({ canSubmit: true } as MailAccount, { id: 'i1' })).toBeNull();
  });

  it('asks about a missing subject, an empty message and a forgotten attachment', () => {
    expect(asked({})).toEqual([]);
    expect(asked({ subject: ' ', body: '' })).toEqual(['mail.compose.noSubjectTitle', 'mail.compose.emptyTitle']);
    // Forwarding something, an empty body is fine.
    expect(asked({ body: '', carries: true })).toEqual([]);
    expect(asked({ body: 'The report is attached.' })).toEqual(['mail.compose.forgotTitle']);
    expect(asked({ body: 'The report is attached.', uploads: [upload({})] })).toEqual([]);
  });

  it('asks about leftovers, a reply from another address, people outside, and "send this?" when set', async () => {
    expect(asked({ body: 'Dear {{name}}' })).toEqual(['mail.compose.leftoverTitle']);
    expect(asked({ wrongFrom: { from: 'ana@x.example', to: 'team@x.example' } })).toEqual(['mail.compose.wrongFromTitle']);
    await setSetting('mail.confirm_external', true);
    expect(asked({ recipients: [{ email: 'bo@x.example' }] })).toEqual([]);
    expect(asked({})).toEqual(['mail.compose.externalTitle']);
    await setSetting('mail.confirm_send', true);
    expect(asked({ recipients: [{ email: 'bo@x.example' }] })).toEqual(['mail.compose.confirmTitle']);
  });
});
