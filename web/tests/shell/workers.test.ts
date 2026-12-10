// Section workers: the page lists their URLs on #app (data-workers), and
// workerUrl() in '@shell' hands them to sections.
import { afterEach, describe, expect, it } from 'vitest';
import { workerUrl } from '@shell';
import { boot, readBoot } from '@shell/state';

function app(attributes: Record<string, string>): HTMLElement {
  const element = document.createElement('div');
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

describe('section workers', () => {
  const before = boot.value;
  afterEach(() => {
    boot.value = before;
  });

  it('come from the page, by name', () => {
    const info = readBoot(
      app({ 'data-user': 'ana', 'data-workers': JSON.stringify({ 'mail-io': '/static/app/worker-mail-io-Z.js' }) }),
    );
    expect([...info.workers]).toEqual([['mail-io', '/static/app/worker-mail-io-Z.js']]);
    boot.value = info;
    expect(workerUrl('mail-io')).toBe('/static/app/worker-mail-io-Z.js');
    expect(workerUrl('calendar-ics')).toBeNull();
    expect(workerUrl('constructor')).toBeNull();
    expect(workerUrl('__proto__')).toBeNull();
  });

  it('are none when the attribute is missing or not a map of paths', () => {
    const values = [undefined, '', 'not json', '[]', 'null', '"x"', '{"x": 1}', '{"x": "https://elsewhere.example/w.js"}'];
    for (const value of values) {
      const info = readBoot(app(value === undefined ? {} : { 'data-workers': value }));
      expect(info.workers.size, String(value)).toBe(0);
    }
  });
});
