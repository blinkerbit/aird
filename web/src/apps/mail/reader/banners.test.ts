// The read-receipt banner: who asks, until it's answered.
import { describe, expect, it } from 'vitest';
import { KEYWORD, type Email } from '../data/types';
import { receiptAsker } from './banners';

const mail = (fields: Record<string, unknown>): Email => ({ id: 'm1', keywords: {}, ...fields });
const ASKING = { 'header:Disposition-Notification-To:asAddresses': [{ name: 'Ana Silva', email: 'ana@example.com' }] };

describe('read receipts', () => {
  it('names who asks for one', () => {
    expect(receiptAsker(mail(ASKING), 'ask')).toBe('Ana Silva');
  });

  it('stops asking once answered, and never asks when receipts are off', () => {
    expect(receiptAsker(mail({ ...ASKING, keywords: { [KEYWORD.mdnSent]: true } }), 'ask')).toBeNull();
    expect(receiptAsker(mail(ASKING), 'never')).toBeNull();
  });

  it('says nothing for mail that doesn’t ask', () => {
    expect(receiptAsker(mail({}), 'ask')).toBeNull();
  });
});
