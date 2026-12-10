// Links in messages: the site a link's text claims, and whether the link
// really goes somewhere else (the classic phishing trick). Pure, so the
// sanitizer can count such links and the reader can warn before the click.

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

const HOST_CHAR = /[a-z0-9.-]/i;

/**
 * The site a link's text names when the text starts with one ("example.com/offer",
 * "https://www.example.com"); null for other text. The last part must have a letter,
 * so "2.0 release notes" isn't taken for a site.
 */
export function siteNamed(text: string): string | null {
  const rest = text.trim().replace(/^https?:\/\//i, '');
  let end = 0;
  while (end < rest.length && HOST_CHAR.test(rest.charAt(end))) end += 1;
  const labels: string[] = [];
  for (const label of rest.slice(0, end).toLowerCase().split('.')) {
    if (!label) break;
    labels.push(label);
  }
  if (labels.length < 2 || !/[a-z]/.test(labels[labels.length - 1] ?? '')) return null;
  return labels.join('.').replace(/^www\./, '');
}

/** The real host when the link's text claims a different site than the link goes to; else null. */
export function deceptiveLink(href: string, text: string): string | null {
  const shown = siteNamed(text);
  if (!shown) return null;
  const real = hostOf(href);
  if (!real || real === shown || real.endsWith(`.${shown}`) || shown.endsWith(`.${real}`)) return null;
  return real;
}
