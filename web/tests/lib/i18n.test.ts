// Translation: messages with placeholders, English underneath, and guest pages
// loading only the namespaces they name.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentLanguage, formatMessage, setLanguage, t } from '@lib/i18n';

afterEach(async () => {
  await setLanguage('en');
});

describe('formatMessage', () => {
  const events = '{count, plural, =0 {No events} one {# event} other {# events}}';

  it('picks the plural form for the number, exact matches first', () => {
    expect(formatMessage(events, { count: 0 }, 'en')).toBe('No events');
    expect(formatMessage(events, { count: 1 }, 'en')).toBe('1 event');
    expect(formatMessage(events, { count: 1234 }, 'en')).toBe('1,234 events');
    expect(formatMessage(events, { count: 1234 }, 'hi')).toBe('1,234 events'); // Indian grouping from 1 lakh
    expect(formatMessage(events, { count: 123456 }, 'hi')).toBe('1,23,456 events');
  });

  it('follows the language: categories it lacks fall back to other', () => {
    const items = '{n, plural, one {# item} few {# items (few)} other {# items}}';
    expect(formatMessage(items, { n: 3 }, 'en')).toBe('3 items');
    expect(formatMessage(items, { n: 3 }, 'pl')).toBe('3 items (few)');
    expect(formatMessage(items, { n: 1 }, 'ta')).toBe('1 item');
  });

  it('fills placeholders inside forms, and # of the nearest plural', () => {
    expect(formatMessage('{name} has {count, plural, one {# new message} other {# new messages}}', { name: 'Ana', count: 2 }, 'en')).toBe(
      'Ana has 2 new messages',
    );
    const nested = '{a, plural, one {# list with {b, plural, one {# item} other {# items}}} other {# lists}}';
    expect(formatMessage(nested, { a: 1, b: 5 }, 'en')).toBe('1 list with 5 items');
  });

  it('leaves what it cannot fill as it is', () => {
    expect(formatMessage('{count, plural, one {# event} other {# events}}', {}, 'en')).toBe('{count, plural, one {# event} other {# events}}');
    expect(formatMessage('{count, plural, one {# event}}', { count: 2 }, 'en')).toBe('{count, plural, one {# event}}');
    expect(formatMessage('Hello {name} and {other}', { name: 'Ana' }, 'en')).toBe('Hello Ana and {other}');
    expect(formatMessage('Broken {name', { name: 'Ana' }, 'en')).toBe('Broken {name');
  });
});

describe('t', () => {
  it('fills placeholders and leaves unknown ones and keys as they are', () => {
    expect(t('core.notify.open')).toBe('Open');
    expect(t('core.command.goToSection', { section: 'Mail' })).toBe('Go to Mail');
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

  it('leaves lazy namespaces out until loadStrings asks for them, and keeps them across a language change', async () => {
    vi.resetModules(); // a fresh copy: tests/setup.ts already loaded the lazy ones into the shared one
    const fresh = await import('@lib/i18n');
    await fresh.setLanguage('en');
    expect(fresh.t('keys.title')).toBe('keys.title');
    await fresh.loadStrings('keys');
    expect(fresh.t('keys.title')).not.toBe('keys.title');
    await fresh.setLanguage('en');
    expect(fresh.t('keys.title')).not.toBe('keys.title');
  });

  it('never loads guest pages\' strings in the app, except the P2P screen the share section shows', async () => {
    vi.resetModules();
    const fresh = await import('@lib/i18n');
    await fresh.setLanguage('en');
    expect(fresh.t('public-vault.retry')).toBe('public-vault.retry');
    expect(fresh.t('public-booking.retry')).toBe('public-booking.retry');
    expect(fresh.t('public-share.p2p.title')).toBe('Send files directly');
    expect(fresh.lazySpaces()).toEqual(expect.arrayContaining(['keys', 'public-vault', 'public-booking']));
    expect(fresh.lazySpaces()).not.toContain('public-share');
    // A guest page names its own.
    await fresh.setLanguage('en', { spaces: ['core', 'public-vault'] });
    expect(fresh.t('public-vault.retry')).toBe('Try again');
  });
});
