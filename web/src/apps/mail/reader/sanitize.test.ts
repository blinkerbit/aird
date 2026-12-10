import { describe, expect, it } from 'vitest';
import { isTrackerUrl } from './sanitize';

describe('isTrackerUrl', () => {
  it('knows open-tracking URLs of mailing services', () => {
    for (const url of [
      'https://x.list-manage.com/track/open.php?u=1',
      'https://list-manage.com/open',
      'https://X.MAILCHIMP.COM/OPEN',
      'https://o1.sendgrid.net/wf/open?upn=1',
      'https://mandrillapp.com/track/open.php',
      'https://email.mailgun.org/o/pixel.gif',
      'https://t.hubspotemail.net/e2t/to/beacon',
      'https://track.hs-analytics.net/open',
      'https://cl.exacttarget.com/open.aspx',
      'https://x.mktoresp.com/trk/open',
      'https://sparkpostmail.com/q/open',
      'https://e.customer.io/e/o/open',
      'https://trk.klclick.com/pixel',
      'https://pixel.example.com/x/open.gif',
      'https://a.track.example/open',
      'https://open.example/pixel',
    ]) {
      expect(isTrackerUrl(url), url).toBe(true);
    }
  });

  it('leaves other URLs alone', () => {
    for (const url of [
      'https://mailchimp.com/about',
      'https://example.com/open',
      'https://notlist-manage.com/open',
      'https://list-manage.com.example/open',
      'https://pixel.exa-mple.com/open',
      'https://pixel/open',
      'https://pixels.example.com/open',
      'https://example.com/opening',
      'not a url /open',
    ]) {
      expect(isTrackerUrl(url), url).toBe(false);
    }
  });
});
