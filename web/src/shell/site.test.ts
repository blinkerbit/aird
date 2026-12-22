// data-site on the app page: the server's public address (AIRD_PUBLIC_BASE_URL),
// which siteOrigin() hands out for links people share; without it, the page's own.
import { afterEach, describe, expect, it } from 'vitest';
import { siteOrigin } from '@lib/site';
import { readBoot } from './state';

function page(site?: string): HTMLElement {
  const root = document.createElement('div');
  root.id = 'app';
  root.dataset.user = 'ana';
  root.dataset.build = 'b1';
  if (site !== undefined) root.dataset.site = site;
  return root;
}

afterEach(() => {
  document.getElementById('app')?.remove();
});

describe('the public address', () => {
  it('reads an http(s) origin from data-site, and nothing else', () => {
    expect(readBoot(page('https://Aird.Example.com')).site).toBe('https://aird.example.com');
    expect(readBoot(page('https://aird.example.com/some/path')).site).toBe('https://aird.example.com');
    expect(readBoot(page('javascript:alert(1)')).site).toBe('');
    expect(readBoot(page('not a url')).site).toBe('');
    expect(readBoot(page()).site).toBe('');
  });

  it('is what siteOrigin() gives, else the page origin', () => {
    expect(siteOrigin({ origin: 'https://host-1.provider.test' })).toBe('https://host-1.provider.test');
    document.body.append(page('https://aird.example.com'));
    expect(siteOrigin({ origin: 'https://host-1.provider.test' })).toBe('https://aird.example.com');
    document.getElementById('app')!.dataset.site = 'ftp://aird.example.com';
    expect(siteOrigin({ origin: 'https://host-1.provider.test' })).toBe('https://host-1.provider.test');
  });
});
