// The person card for a name in a message: copy, write, find their mail, add
// to contacts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import { personActions } from './people';

const navigate = vi.hoisted(() => vi.fn<(url: string, options?: { readonly replace?: boolean }) => void>());
vi.mock('@shell', async (load) => ({ ...(await load<Record<string, unknown>>()), navigate }));

const ANA = { name: 'Ana Silva', email: 'ana@example.com' };
const lastUrl = () => new URL(navigate.mock.calls.at(-1)?.[0] ?? '/', 'https://mail.test');

afterEach(() => navigate.mockReset());

describe('person card', () => {
  it('offers to add someone who isn’t in contacts', () => {
    expect(personActions(ANA, null).map((item) => item.label)).toEqual([t('mail.person.copy'), t('mail.person.write'), t('mail.person.find'), t('mail.person.add')]);
  });

  it('doesn’t offer to add someone already there, or before the lookup answers', () => {
    expect(personActions(ANA, { id: 'c1', accountId: 'a', name: 'Ana Silva', organization: null }).map((item) => item.id)).toEqual(['copy', 'write', 'find']);
    expect(personActions(ANA, undefined).map((item) => item.id)).toEqual(['copy', 'write', 'find']);
  });

  it('finds their mail in every folder', () => {
    void personActions(ANA, null)
      .find((item) => item.id === 'find')
      ?.run?.();
    expect(lastUrl().searchParams.get('q')).toBe('from:ana@example.com');
  });

  it('starts a message to them', () => {
    void personActions(ANA, null)
      .find((item) => item.id === 'write')
      ?.run?.();
    expect(lastUrl().search).toContain('ana%40example.com');
  });
});
