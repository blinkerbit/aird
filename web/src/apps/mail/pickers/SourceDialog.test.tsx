// Show original: the headers and the source as they arrived, to copy or save as .eml.
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import { SourceDialog } from './SourceDialog';

// Hoisted above the imports, so the source is written out here.
const download = vi.hoisted(() => vi.fn(() => Promise.resolve(new Blob(['Subject: Hello\r\nFrom: Ana <ana@example.com>\r\n\r\nThe body.\r\n']))));
vi.mock('@engine', async (load) => ({ ...(await load<Record<string, unknown>>()), getEngine: () => ({ download }) }));

afterEach(cleanup);

describe('show original', () => {
  it('shows the headers and the body apart, and offers the .eml', async () => {
    render(<SourceDialog account="a1" blobId="G1" name="Hello.eml" onDone={() => undefined} />);
    expect(await screen.findByText(/Subject: Hello/)).toBeTruthy();
    expect(screen.getByText(/The body\./)).toBeTruthy();
    expect(screen.getByRole('heading', { name: t('mail.source.headers') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('mail.source.download') })).toBeTruthy();
    expect(download).toHaveBeenCalledWith('a1', 'G1', 'Hello.eml', 'message/rfc822', expect.anything());
  });
});
