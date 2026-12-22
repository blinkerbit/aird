// The recovery kit, shown once: the 24 words in a numbered grid, and three
// ways to keep them: a PDF to download, a printed page, or the kit emailed
// to the person locked with a code that only the screen shows. Used by the
// setup guide, "Make a new recovery kit" and "Start over". The site's admin
// recovery kit (./AdminKeyPage) is the same page with its own words (no
// username, its key id instead) and no email. A managed account's kit leaves
// out "not even the admin" (docs/e2ee-admin-recovery.md §7).
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { WordGrid } from '@kit/e2ee/word-grid';
import { e2eeErrorText } from '@kit/e2ee';
import { loadE2EE } from '@kit/e2ee/lib';
import { QrCode } from '@kit/e2ee/qr';
import { Check } from '@kit/field';
import { Icon } from '@kit/icons';
import { currentLanguage, t, useMe } from '@shell';
import { formatCode, makeCode } from './code';
import { isManaged } from './managed';
import { kitPdfBlob, type KitPdfInput, type KitPdfText } from './pdf';

export type SavedHow = 'pdf' | 'print' | 'email' | 'written';

/** What the kit says about itself: the site, the person, the day. */
export interface KitFacts {
  readonly site: string;
  /** The username; on the admin kit, the key id in groups of four. */
  readonly user: string;
  readonly date: string;
  readonly made: Date;
  /** A managed account: the kit drops "not even the admin" (pdf.how4). */
  readonly managed?: boolean;
  /** The site's admin recovery kit (Admin → Security), not a person's. */
  readonly admin?: boolean;
}

export function kitFacts(user: string, now = new Date(), managed = false): KitFacts {
  return {
    site: globalThis.location?.host || 'aird',
    user,
    date: new Intl.DateTimeFormat(currentLanguage(), { dateStyle: 'long' }).format(now),
    made: now,
    ...(managed ? { managed: true } : {}),
  };
}

/** A key id in groups of four, for reading out ("AbCd EfGh …"). */
export function groupKeyId(id: string): string {
  return id.replace(/(.{4})(?!$)/g, '$1 ');
}

/** The admin recovery kit's facts: the site, its key id, the day. */
export function adminKitFacts(keyId: string, now = new Date()): KitFacts {
  return { ...kitFacts(groupKeyId(keyId), now), admin: true };
}

/** The words as the QR code and the kit's text hold them. */
export function kitText(words: readonly string[]): string {
  return words.join(' ');
}

/** The kit's words: a person's kit (without how4 when managed), or the admin kit's own. */
export function kitWords(facts: KitFacts): KitPdfText {
  if (facts.admin) {
    return {
      title: t('keys.pdf.adminTitle'),
      subtitle: t('keys.pdf.adminSubtitle'),
      site: t('keys.pdf.site'),
      user: t('keys.pdf.adminKey'),
      date: t('keys.pdf.date'),
      wordsTitle: t('keys.pdf.adminWords'),
      qrCaption: t('keys.pdf.qr'),
      howTitle: t('keys.pdf.howTitle'),
      how: [t('keys.pdf.adminHow1'), t('keys.pdf.adminHow2'), t('keys.pdf.adminHow3')],
      footer: t('keys.pdf.adminFooter'),
    };
  }
  const how = [t('keys.pdf.how1'), t('keys.pdf.how2'), t('keys.pdf.how3')];
  if (!facts.managed) how.push(t('keys.pdf.how4'));
  return {
    title: t('keys.pdf.title'),
    subtitle: t('keys.pdf.subtitle'),
    site: t('keys.pdf.site'),
    user: t('keys.pdf.user'),
    date: t('keys.pdf.date'),
    wordsTitle: t('keys.pdf.words'),
    qrCaption: t('keys.pdf.qr'),
    howTitle: t('keys.pdf.howTitle'),
    how,
    footer: t('keys.pdf.footer'),
  };
}

export function pdfInput(words: readonly string[], facts: KitFacts): KitPdfInput {
  const { site, user, date, made } = facts;
  return { site, user, date, made, words, qrText: kitText(words), text: kitWords(facts) };
}

/** The PDF's file name. */
export function kitFileName(facts: KitFacts): string {
  return facts.admin ? `aird-admin-recovery-kit-${facts.site.replaceAll(/[^\w.-]+/g, '-')}.pdf` : `aird-recovery-kit-${facts.user}.pdf`;
}

/** Save the kit as a PDF file. */
export function downloadKit(words: readonly string[], facts: KitFacts): void {
  const url = URL.createObjectURL(kitPdfBlob(pdfInput(words, facts)));
  const link = document.createElement('a');
  link.href = url;
  link.download = kitFileName(facts);
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  // Long enough for the browser to start saving; the words shouldn't linger in memory.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The printed page: the same as the PDF, drawn with the page's own styles. */
function PrintSheet({ words, facts }: Readonly<{ words: readonly string[]; facts: KitFacts }>) {
  const text = kitWords(facts);
  return (
    <div class="keys-print-sheet">
      <h1>{text.title}</h1>
      <p>{text.subtitle}</p>
      <dl class="keys-print-facts">
        <dt>{text.site}</dt>
        <dd>{facts.site}</dd>
        <dt>{text.user}</dt>
        <dd>{facts.user}</dd>
        <dt>{text.date}</dt>
        <dd>{facts.date}</dd>
      </dl>
      <QrCode text={kitText(words)} label={text.qrCaption} size="9rem" class="keys-print-qr" />
      <h2>{text.wordsTitle}</h2>
      <WordGrid words={words} />
      <h2>{text.howTitle}</h2>
      <ul>
        {text.how.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p class="keys-print-footer">{text.footer}</p>
    </div>
  );
}

/**
 * Print the kit: the sheet goes in its own element under <body> and the print
 * styles (keys.css) hide everything else; it is taken away again afterwards.
 */
export function printKit(words: readonly string[], facts: KitFacts): void {
  const root = document.createElement('div');
  root.className = 'keys-print-root';
  document.body.append(root);
  render(<PrintSheet words={words} facts={facts} />, root);
  document.documentElement.classList.add('keys-printing');
  let done = false;
  const clean = () => {
    if (done) return;
    done = true;
    globalThis.removeEventListener('afterprint', clean);
    document.documentElement.classList.remove('keys-printing');
    render(null, root);
    root.remove();
  };
  globalThis.addEventListener('afterprint', clean);
  try {
    globalThis.print();
  } finally {
    // Browsers whose print() returns at once print after it, so the sheet waits
    // for afterprint; one that never sends it still loses the words in a minute.
    // The sheet shows only in print (keys.css), so waiting changes nothing on screen.
    setTimeout(clean, 60_000);
  }
}

type EmailPhase = { step: 'idle' } | { step: 'code'; code: string } | { step: 'sent'; to: string };

export interface KitStepProps {
  readonly words: readonly string[];
  /** Each way the person kept the kit (to let them go on). */
  readonly onSaved: (how: SavedHow) => void;
  /** What the kit says about itself; by default the signed-in person's kit. */
  readonly facts?: KitFacts;
  /** Offer "Email it to me locked" (not for the admin kit). */
  readonly email?: boolean;
}

export function KitStep({ words, onSaved, facts: given, email: canEmail = true }: KitStepProps) {
  const who = useMe();
  const facts = given ?? kitFacts(who?.user.username ?? '', undefined, isManaged(who));
  const [email, setEmail] = useState<EmailPhase>({ step: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState(false);

  const send = async (code: string) => {
    setError(null);
    try {
      const lib = await loadE2EE();
      const blob = await lib.kitBlob([...words], code);
      // A write to /api/keys, so lib/e2ee signs it with this device's key.
      const sent = await lib.emailKit(blob);
      setEmail({ step: 'sent', to: sent.sentTo });
      onSaved('email');
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
  };

  return (
    <div class="keys-kit">
      <WordGrid words={words} />
      <div class="keys-kit-actions">
        <Button
          variant="secondary"
          icon="download"
          onClick={() => {
            downloadKit(words, facts);
            onSaved('pdf');
          }}
        >
          {t('keys.kit.download')}
        </Button>
        <Button
          variant="secondary"
          icon="printer"
          onClick={() => {
            printKit(words, facts);
            onSaved('print');
          }}
        >
          {t('keys.kit.print')}
        </Button>
        {canEmail ? (
          <Button variant="secondary" icon="mail" aria-expanded={email.step !== 'idle'} onClick={() => setEmail(email.step === 'idle' ? { step: 'code', code: makeCode() } : email)}>
            {t('keys.kit.email')}
          </Button>
        ) : null}
      </div>
      {email.step === 'code' ? (
        <div class="keys-kit-email" role="group" aria-label={t('keys.kit.emailTitle')}>
          <p class="keys-kit-email-title">{t('keys.kit.writeCode')}</p>
          <p class="keys-code" aria-label={t('keys.kit.codeLabel', { code: email.code.split('').join(' ') })}>
            {formatCode(email.code)}
          </p>
          <p class="keys-hint">{t('keys.kit.codeHint')}</p>
          <div class="keys-row-actions">
            <Button variant="ghost" onClick={() => setEmail({ step: 'idle' })}>
              {t('keys.cancel')}
            </Button>
            <Button variant="primary" icon="send" onClick={() => send(email.code)} onError={() => undefined}>
              {t('keys.kit.send')}
            </Button>
          </div>
        </div>
      ) : null}
      {email.step === 'sent' ? (
        <p class="keys-outcome is-done" role="status">
          <Icon name="circle-check" size={16} />
          <span>{t('keys.kit.sent', { to: email.to })}</span>
        </p>
      ) : null}
      {error ? (
        <p class="keys-outcome is-error" role="alert">
          <Icon name="circle-alert" size={16} />
          <span>{error}</span>
        </p>
      ) : null}
      <Check
        label={t('keys.kit.written')}
        checked={written}
        onChange={(on) => {
          setWritten(on);
          if (on) onSaved('written');
        }}
      />
    </div>
  );
}
