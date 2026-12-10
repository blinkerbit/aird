// The new UI's sections answer only for people whose switch is on. The kit
// seeds them off, so the specs turn them on for everyone first, the way an
// admin does (PUT /api/ui-next/<section>/policy as adam; idempotent).
import { expect, type PlaywrightWorkerArgs } from '@playwright/test';
import { signInRequest, xsrfToken } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';

export async function switchOn(playwright: PlaywrightWorkerArgs['playwright'], sections: readonly string[]): Promise<void> {
  const baseURL = stagingBaseURL();
  const request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: baseURL.startsWith('https:') });
  try {
    await signInRequest(request, 'adam');
    const xsrf = await xsrfToken(request);
    for (const section of sections) {
      const reply = await request.put(`/api/ui-next/${section}/policy`, {
        headers: { 'X-XSRFToken': xsrf, 'Content-Type': 'application/json', Accept: 'application/json' },
        data: { default: 1, optIn: true },
      });
      expect(reply.ok(), `switching ${section} on for everyone: HTTP ${reply.status()}`).toBe(true);
    }
  } finally {
    await request.dispose();
  }
}
