import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import { largeLimit, linkHtml, linkText, saveToFiles, shareFile } from './large';

const fake = vi.hoisted(() => ({ posts: [] as unknown[][] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    http: {
      post: (url: string, body: unknown) => {
        fake.posts.push([url, body]);
        return Promise.resolve(url === '/share/create' ? { url: '/share/abc', secret_token: (body as { disable_token: boolean }).disable_token ? undefined : 'K3Y' } : { path: 'Mail attachments/big.zip' });
      },
    },
  }),
}));

beforeEach(() => {
  fake.posts.length = 0;
});

describe('large files as links', () => {
  it('sends files over the set size as links (20 MB unless set)', async () => {
    await setSetting('mail.large_file_limit', 0);
    expect(largeLimit()).toBe(20 * 1024 * 1024);
    await setSetting('mail.large_file_limit', 5);
    expect(largeLimit()).toBe(5 * 1024 * 1024);
  });

  it('puts an uploaded file in Files, then shares it, expiring and with an access code when asked', async () => {
    expect(await saveToFiles('a1', 'b1', 'big.zip', 'application/zip')).toBe('Mail attachments/big.zip');
    expect(fake.posts[0]).toEqual(['/api/mail/files/save', { accountId: 'a1', blobId: 'b1', name: 'big.zip', type: 'application/zip', folder: t('mail.large.folder') }]);

    const before = Date.now();
    const link = await shareFile('Mail attachments/big.zip', { name: 'big.zip', size: 30 * 1024 * 1024 }, { days: 7, code: true });
    const sent = fake.posts[1]?.[1] as { paths: string[]; share_type: string; disable_token: boolean; expiry_date: string };
    expect(sent).toMatchObject({ paths: ['Mail attachments/big.zip'], share_type: 'static', disable_token: false });
    expect(Date.parse(sent.expiry_date) - before).toBeGreaterThanOrEqual(7 * 86_400_000 - 1000);
    expect(link).toMatchObject({ url: `${location.origin}/share/abc`, name: 'big.zip', code: 'K3Y' });

    const open = await shareFile('Reports/q3.pdf', { name: 'q3 <final>.pdf', size: 1024 }, { days: null, code: false });
    expect(fake.posts[2]?.[1]).toEqual({ paths: ['Reports/q3.pdf'], share_type: 'static', disable_token: true });
    expect(open.code).toBeNull();
    expect(linkHtml(open)).toMatch(/^<p><a href="http[^"]+\/share\/abc">q3 &#60;final&#62;\.pdf<\/a> \(.+\)<\/p>$/);
    expect(linkText(open)).toMatch(/^q3 <final>\.pdf \(.+\): http.+\/share\/abc$/);
  });
});
