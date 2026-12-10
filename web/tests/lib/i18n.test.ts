// Translation: messages with placeholders, English underneath, and guest pages
// loading only the namespaces they name.
import { afterEach, describe, expect, it } from 'vitest';
import { currentLanguage, setLanguage, t } from '@lib/i18n';

afterEach(async () => {
  await setLanguage('en');
});

describe('t', () => {
  it('fills placeholders and leaves unknown ones and keys as they are', () => {
    expect(t('core.notify.open')).toBe('Open');
    expect(t('core.newLook.switchedOn', { section: 'Mail' })).toContain('Mail');
    expect(t('core.nothing.here')).toBe('core.nothing.here');
  });

  it('loads only the namespaces a guest page names', async () => {
    await setLanguage('en', { spaces: ['core'] });
    expect(t('core.notify.open')).toBe('Open');
    expect(t('devkit.title')).toBe('devkit.title');
    await setLanguage('en');
    expect(t('devkit.title')).toBe('Kit gallery');
  });

  it('falls back to English for languages it does not have, including object property names', async () => {
    await setLanguage('xx');
    expect(currentLanguage()).toBe('en');
    await setLanguage('constructor');
    expect(currentLanguage()).toBe('en');
    expect(t('core.notify.open')).toBe('Open');
  });
});
