// rememberZone: the device's zone goes into the Planner settings once, and only when none was saved.
import { afterEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { localTimeZone } from '@lib/time';
import { forgetZoneAsked, rememberZone } from './planner';

function serve(zone: string | null) {
  const server = new FakeJmap();
  const puts: unknown[] = [];
  let gets = 0;
  server.route('GET', '/api/next/planner/settings', () => {
    gets += 1;
    return { digestTime: '08:00', digestEmail: true, zone };
  });
  server.route('PUT', '/api/next/planner/settings', ({ body }) => {
    puts.push(body);
    return { ...(body as Record<string, unknown>) };
  });
  startTestEngine({ server, sources: [] });
  return { puts, gets: () => gets };
}

describe('rememberZone', () => {
  afterEach(() => {
    forgetZoneAsked();
    stopEngine();
  });

  it("saves this device's zone, keeping the rest, when none was ever saved, and asks once a page load", async () => {
    const seen = serve(null);
    await rememberZone();
    await rememberZone();
    expect(seen.gets()).toBe(1);
    expect(seen.puts).toEqual([{ digestTime: '08:00', digestEmail: true, zone: localTimeZone() }]);
  });

  it('asks once a page load even when the save is refused', async () => {
    const server = new FakeJmap();
    let puts = 0;
    server.route('GET', '/api/next/planner/settings', () => ({ digestTime: null, digestEmail: false, zone: null }));
    server.route('PUT', '/api/next/planner/settings', () => {
      puts += 1;
      return { status: 422, body: { error: { code: 'bad_zone' } } };
    });
    startTestEngine({ server, sources: [] });
    await rememberZone();
    await rememberZone();
    expect(puts).toBe(1);
  });

  it('leaves a saved zone alone', async () => {
    const seen = serve('Asia/Kolkata');
    await rememberZone();
    expect(seen.gets()).toBe(1);
    expect(seen.puts).toEqual([]);
  });
});
