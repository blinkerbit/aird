// Remote images: the setting, senders the person trusts, never in Junk.
import { afterEach, describe, expect, it } from 'vitest';
import { setSetting } from '@shell';
import { isTrusted, showImagesFor, trustSender } from './images';

afterEach(async () => {
  await setSetting('mail.remote_images', 'ask');
  await setSetting('mail.trusted_senders', []);
});

describe('remote images', () => {
  it('asks first, except for senders and domains the person trusts', async () => {
    await setSetting('mail.remote_images', 'ask');
    await setSetting('mail.trusted_senders', ['ana@example.com', '@shop.example']);
    expect(showImagesFor('ana@example.com', false)).toBe(true);
    expect(showImagesFor('Orders@Shop.Example', false)).toBe(true);
    expect(showImagesFor('ben@example.com', false)).toBe(false);
    expect(showImagesFor(undefined, false)).toBe(false);
  });

  it('“Always show” shows them, “Never show” never does, trusted or not', async () => {
    await setSetting('mail.trusted_senders', ['ana@example.com']);
    await setSetting('mail.remote_images', 'allow');
    expect(showImagesFor('ben@example.com', false)).toBe(true);
    await setSetting('mail.remote_images', 'block');
    expect(showImagesFor('ana@example.com', false)).toBe(false);
    expect(showImagesFor('ben@example.com', false)).toBe(false);
  });

  it('never shows them in Junk', async () => {
    await setSetting('mail.remote_images', 'allow');
    await setSetting('mail.trusted_senders', ['ana@example.com']);
    expect(showImagesFor('ana@example.com', true)).toBe(false);
  });

  it('trusts a sender once, whatever the case', async () => {
    await setSetting('mail.trusted_senders', []);
    trustSender('ana@example.com');
    trustSender('ANA@example.com');
    expect(isTrusted('ana@example.com')).toBe(true);
    expect(isTrusted('ana@example.co')).toBe(false);
    trustSender('@example.org');
    expect(isTrusted('anyone@example.org')).toBe(true);
    expect(isTrusted('anyone@sub.example.org')).toBe(false);
  });
});
