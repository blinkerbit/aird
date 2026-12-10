// The details table's sender checks, in plain words.
import { describe, expect, it } from 'vitest';
import { t } from '@shell';
import { explainAuth, verdictOf } from './details';

describe('sender checks in plain words', () => {
  it('sorts results into passed, failed, not set up and could not check', () => {
    expect(['pass', 'fail', 'softfail', 'policy', 'none', 'neutral', 'temperror', 'permerror'].map(verdictOf)).toEqual(['pass', 'fail', 'fail', 'fail', 'none', 'none', 'error', 'error']);
  });

  it('explains each check with the domain it is about', () => {
    expect(explainAuth({ method: 'dkim', result: 'pass', domain: 'shop.example' })).toBe(t('mail.details.dkimPass', { domain: 'shop.example' }));
    expect(explainAuth({ method: 'spf', result: 'softfail', domain: 'shop.example' })).toBe(t('mail.details.spfFail', { domain: 'shop.example' }));
    expect(explainAuth({ method: 'dmarc', result: 'none', domain: 'shop.example' })).toBe(t('mail.details.dmarcNone', { domain: 'shop.example' }));
    expect(explainAuth({ method: 'dmarc', result: 'temperror', domain: 'shop.example' })).toBe(t('mail.details.checkError'));
    expect(explainAuth({ method: 'dkim', result: 'pass', domain: 'shop.example' })).toContain('shop.example');
  });
});
