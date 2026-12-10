import { describe, expect, it } from 'vitest';
import { t } from '@shell';
import { MAX_IDENTITIES, newIdentityProblem } from './identities';

describe('adding an address', () => {
  const mine = [{ id: 'i1', email: 'ana@x.example' }];

  it('takes only my own addresses, each once', () => {
    expect(newIdentityProblem('ana.lima@X.example', mine, 'ana@x.example')).toBeNull();
    expect(newIdentityProblem('ana@team.example', mine, 'ana@team.example')).toBeNull();
    expect(newIdentityProblem('not an address', mine, null)).toBe(t('mail.settings.badAddress'));
    expect(newIdentityProblem('ana@gmail.com', mine, 'ana@x.example')).toBe(t('mail.settings.identityNotYours', { domains: 'x.example' }));
    expect(newIdentityProblem(' ANA@x.example ', mine, null)).toBe(t('mail.settings.identityExists'));
  });

  it('stops at twenty addresses', () => {
    expect(MAX_IDENTITIES).toBe(20);
  });
});
