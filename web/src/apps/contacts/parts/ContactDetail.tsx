// The person page: everything the card holds, the ways to reach them, and
// what they have to do with you in mail and the calendar.
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { formatInstant, todayIn } from '@lib/time';
import { openCommandBar, t } from '@shell';
import { openDialog, groupsOf, useContacts, type ContactsData } from '../context';
import { patchCards } from '../data/changes';
import { removePhotoPatch } from '../data/photos';
import { anniversaryLabel, formatPartialDate, kindLabel } from '../format';
import { addressLines, mapUrl } from '../model/address';
import {
  cardName,
  emailsOf,
  isOrg,
  keywordsOf,
  photoOf,
  ranked,
  timeZoneOf,
  values,
  yearsSince,
  type Anniversary,
  type Card,
  type PartialDate,
} from '../model/card';
import { cardMenu, composeTo, toggleCategory } from '../ops';
import { memberSet } from '../visible';
import { Activity } from './Activity';
import { CardAvatar } from './CardAvatar';
import { PhotoButton } from './PhotoButton';

function Field({ label, children }: Readonly<{ label: string; children: ComponentChildren }>) {
  return (
    <div class="contacts-field">
      <dt class="contacts-field-label text-fg-muted">{label}</dt>
      <dd class="contacts-field-value">{children}</dd>
    </div>
  );
}

function Section({ title, icon, children }: Readonly<{ title: string; icon: string; children: ComponentChildren }>) {
  return (
    <section class="contacts-section" aria-label={title}>
      <h3 class="contacts-section-title">
        <Icon name={icon} size={16} />
        <span>{title}</span>
      </h3>
      <dl class="contacts-fields">{children}</dl>
    </section>
  );
}

function copy(text: string): Promise<void> {
  return navigator.clipboard.writeText(text).then(
    () => {
      toast({ message: t('contacts.detail.copied'), tone: 'success' });
    },
    () => {
      toast({ message: t('contacts.detail.copyFailed'), tone: 'error' });
    },
  );
}

function ContactSection({ card }: Readonly<{ card: Card }>) {
  const emails = ranked(card.emails).filter(([, email]) => email.address);
  const phones = ranked(card.phones).filter(([, phone]) => phone.number);
  const services = ranked(card.onlineServices).filter(([, service]) => service.uri || service.user);
  const links = ranked(card.links).filter(([, link]) => link.uri);
  if (!emails.length && !phones.length && !services.length && !links.length) return null;
  return (
    <Section title={t('contacts.detail.contact')} icon="at-sign">
      {emails.map(([key, email]) => (
        <Field key={`e-${key}`} label={t('contacts.detail.emailKind', { kind: kindLabel(email) })}>
          <button type="button" class="contacts-link" onClick={() => composeTo([email.address])}>
            {email.address}
          </button>
          <IconButton icon="copy" size="xs" variant="ghost" label={t('contacts.detail.copy', { value: email.address })} onClick={() => copy(email.address)} />
        </Field>
      ))}
      {phones.map(([key, phone]) => (
        <Field key={`p-${key}`} label={t('contacts.detail.phoneKind', { kind: kindLabel(phone) })}>
          <a class="contacts-link" href={`tel:${phone.number.replace(/[^\d+*#,;]/gu, '')}`}>
            {phone.number}
          </a>
          <IconButton icon="copy" size="xs" variant="ghost" label={t('contacts.detail.copy', { value: phone.number })} onClick={() => copy(phone.number)} />
        </Field>
      ))}
      {services.map(([key, service]) => (
        <Field key={`s-${key}`} label={service.service || t('contacts.detail.online')}>
          {service.uri && /^https:\/\//iu.test(service.uri) ? (
            <a class="contacts-link" href={service.uri} target="_blank" rel="noopener noreferrer">
              {service.user || service.uri}
            </a>
          ) : (
            <span>{service.user || service.uri}</span>
          )}
        </Field>
      ))}
      {links.map(([key, link]) => (
        <Field key={`l-${key}`} label={link.label || t('contacts.detail.website')}>
          <SafeLink uri={link.uri} />
        </Field>
      ))}
    </Section>
  );
}

function SafeLink({ uri }: Readonly<{ uri: string }>) {
  if (!/^https?:\/\//iu.test(uri)) return <span>{uri}</span>;
  return (
    <a class="contacts-link" href={uri} target="_blank" rel="noopener noreferrer">
      {uri.replace(/^https?:\/\//iu, '').replace(/\/$/u, '')}
      <Icon name="external-link" size={12} />
    </a>
  );
}

function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

function LocalTime({ zone, locale }: Readonly<{ zone: string; locale: string }>) {
  const now = useNow(30_000);
  let text: string;
  try {
    text = formatInstant(now, { hour: 'numeric', minute: '2-digit', weekday: 'short' }, zone, locale);
  } catch {
    return null;
  }
  return (
    <Field label={t('contacts.detail.localTime')}>
      <span>{t('contacts.detail.localTimeValue', { time: text, zone })}</span>
    </Field>
  );
}

function AddressSection({ card, locale }: Readonly<{ card: Card; locale: string }>) {
  const addresses = ranked(card.addresses).filter(([, address]) => address.components?.length || address.full);
  const zone = timeZoneOf(card);
  if (!addresses.length && !zone) return null;
  return (
    <Section title={t('contacts.detail.addresses')} icon="map-pin">
      {addresses.map(([key, address]) => (
        <Field key={key} label={kindLabel(address)}>
          <address class="contacts-address">
            {addressLines(address, locale).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </address>
          <a class="contacts-link text-sm" href={mapUrl(address, locale)} target="_blank" rel="noopener noreferrer">
            {t('contacts.detail.map')}
            <Icon name="external-link" size={12} />
          </a>
        </Field>
      ))}
      {zone ? <LocalTime zone={zone} locale={locale} /> : null}
    </Section>
  );
}

function WorkSection({ card }: Readonly<{ card: Card }>) {
  const orgs = values(card.organizations).filter((org) => org.name || org.units?.length);
  const titles = values(card.titles).filter((title) => title.name);
  if (isOrg(card) || (!orgs.length && !titles.length)) return null;
  return (
    <Section title={t('contacts.detail.work')} icon="building">
      {orgs.map((org) => (
        <Field key={`${org.name ?? ''}-${(org.units ?? []).map((unit) => unit.name).join('/')}`} label={t('contacts.detail.organization')}>
          <span>{[org.name, ...(org.units ?? []).map((unit) => unit.name)].filter(Boolean).join(' · ')}</span>
        </Field>
      ))}
      {titles.map((title) => (
        <Field key={`${title.kind ?? ''}-${title.name}`} label={title.kind === 'role' ? t('contacts.detail.role') : t('contacts.detail.jobTitle')}>
          <span>{title.name}</span>
        </Field>
      ))}
    </Section>
  );
}

function ageText(anniversary: Anniversary, today: PartialDate & { year: number; month: number; day: number }): string {
  if ('utc' in anniversary.date) return '';
  const years = yearsSince(anniversary.date, today);
  if (years === null) return '';
  if (anniversary.kind === 'birth') return t('contacts.detail.age', { years });
  return t('contacts.detail.years', { years });
}

function dateText(anniversary: Anniversary, locale: string): string {
  const date = anniversary.date;
  if ('utc' in date) return formatInstant(Date.parse(date.utc), { day: 'numeric', month: 'long', year: 'numeric' }, 'UTC', locale);
  return formatPartialDate(date, locale);
}

function DatesSection({ card, locale }: Readonly<{ card: Card; locale: string }>) {
  const dates = ranked(card.anniversaries);
  if (!dates.length) return null;
  const today = todayIn();
  return (
    <Section title={t('contacts.detail.dates')} icon="calendar">
      {dates.map(([key, anniversary]) => {
        const age = anniversary.kind === 'death' ? '' : ageText(anniversary, today);
        return (
          <Field key={key} label={anniversaryLabel(anniversary.kind, (anniversary as { label?: string }).label)}>
            <span>{dateText(anniversary, locale)}</span>
            {age ? <span class="contacts-age text-fg-muted">{age}</span> : null}
          </Field>
        );
      })}
    </Section>
  );
}

const RELATIONS = new Set(['spouse', 'child', 'parent', 'sibling', 'friend', 'colleague', 'manager', 'assistant', 'partner', 'kin', 'contact', 'acquaintance', 'co-worker', 'emergency', 'agent']);

function relationWord(word: string): string {
  return RELATIONS.has(word) ? t(`contacts.relation.${word}`) : word;
}

const GENDERS = new Set(['animate', 'common', 'feminine', 'inanimate', 'masculine', 'neuter']);

function languageName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function AboutSection({ card, locale }: Readonly<{ card: Card; locale: string }>) {
  const nicknames = values(card.nicknames).map((nick) => nick.name).filter(Boolean);
  const pronouns = values(card.speakToAs?.pronouns).map((item) => item.pronouns).filter(Boolean);
  const gender = card.speakToAs?.grammaticalGender;
  const languages = ranked(card.preferredLanguages).map(([, item]) => languageName(item.language, locale));
  const notes = values(card.notes).filter((note) => note.note.trim());
  if (!nicknames.length && !pronouns.length && !gender && !languages.length && !notes.length) return null;
  return (
    <Section title={t('contacts.detail.about')} icon="info">
      {nicknames.length ? <Field label={t('contacts.detail.nickname')}>{nicknames.join(', ')}</Field> : null}
      {pronouns.length ? <Field label={t('contacts.detail.pronouns')}>{pronouns.join(', ')}</Field> : null}
      {gender ? <Field label={t('contacts.detail.gender')}>{GENDERS.has(gender) ? t(`contacts.gender.${gender}`) : gender}</Field> : null}
      {languages.length ? <Field label={t('contacts.detail.languages')}>{languages.join(', ')}</Field> : null}
      {notes.map((note) => (
        <Field key={note.note} label={t('contacts.detail.notes')}>
          <p class="contacts-note">{note.note}</p>
        </Field>
      ))}
    </Section>
  );
}

function GroupsSection({ card }: Readonly<{ card: Card }>) {
  const data = useContacts();
  const key = card.uid ?? card.id;
  const groups = groupsOf(data.cards.cards, data.locale).filter((group) => memberSet(group)?.has(key) || memberSet(group)?.has(card.id));
  const words = keywordsOf(card);
  const book = data.books.books.filter((item) => card.addressBookIds?.[item.id]);
  return (
    <Section title={t('contacts.detail.organise')} icon="tag">
      {groups.length ? (
        <Field label={t('contacts.detail.groups')}>
          <span class="contacts-chip-row">
            {groups.map((group) => (
              <Chip key={group.id} label={cardName(group)} icon="users" size="sm" onClick={() => data.open(group.id)} />
            ))}
          </span>
        </Field>
      ) : null}
      {words.length ? (
        <Field label={t('contacts.detail.categories')}>
          <span class="contacts-chip-row">
            {words.map((word) => (
              <Chip key={word} label={word} icon="tag" size="sm" onClick={() => showCategory(data, word)} onRemove={() => void toggleCategory(data, [card], word, false)} />
            ))}
          </span>
        </Field>
      ) : null}
      {book.length ? <Field label={t('contacts.detail.book')}>{book.map((item) => item.name).join(', ')}</Field> : null}
    </Section>
  );
}

function showCategory(data: ContactsData, word: string): void {
  data.ui.filter.value = { ...data.ui.filter.value, category: word, group: null };
}

function RelatedSection({ card }: Readonly<{ card: Card }>) {
  const data = useContacts();
  const related = Object.entries(card.relatedTo ?? {});
  if (!related.length) return null;
  return (
    <Section title={t('contacts.detail.related')} icon="users">
      {related.map(([who, info]) => {
        const relation = Object.keys(info.relation ?? {}).filter((key) => info.relation?.[key]);
        const other = data.cards.byUid.get(who) ?? data.cards.cards.find((item) => emailsOf(item).includes(who.replace(/^mailto:/iu, '')));
        const label = relation.length ? relation.map(relationWord).join(', ') : t('contacts.detail.relatedPerson');
        return (
          <Field key={who} label={label}>
            {other ? (
              <button type="button" class="contacts-link" onClick={() => data.open(other.id)}>
                {cardName(other)}
              </button>
            ) : (
              <span>{who.replace(/^(mailto:|urn:uuid:)/iu, '')}</span>
            )}
          </Field>
        );
      })}
    </Section>
  );
}

function LinksSection({ card }: Readonly<{ card: Card }>) {
  const calendars = values(card.calendars).filter((item) => item.uri);
  const scheduling = values(card.schedulingAddresses).filter((item) => item.uri);
  const keys = values(card.cryptoKeys).filter((item) => item.uri);
  if (!calendars.length && !scheduling.length && !keys.length) return null;
  return (
    <Section title={t('contacts.detail.calendarsKeys')} icon="calendar-clock">
      {calendars.map((calendar) => (
        <Field key={calendar.uri} label={calendar.kind === 'freeBusy' ? t('contacts.detail.freeBusy') : t('contacts.detail.calendar')}>
          <SafeLink uri={calendar.uri} />
        </Field>
      ))}
      {scheduling.map((item) => (
        <Field key={item.uri} label={t('contacts.detail.scheduling')}>
          <span>{item.uri.replace(/^mailto:/iu, '')}</span>
        </Field>
      ))}
      {keys.map((key) => (
        <Field key={key.uri} label={t('contacts.detail.key')}>
          <span class="contacts-key">{key.uri?.startsWith('data:') ? t('contacts.detail.keyInline') : key.uri}</span>
          <IconButton icon="copy" size="xs" variant="ghost" label={t('contacts.detail.copyKey')} onClick={() => copy(key.uri ?? '')} />
        </Field>
      ))}
    </Section>
  );
}

function print(): void {
  const root = document.querySelector('.contacts-detail');
  root?.classList.add('contacts-printing');
  const done = () => {
    root?.classList.remove('contacts-printing');
    globalThis.removeEventListener('afterprint', done);
  };
  globalThis.addEventListener('afterprint', done);
  globalThis.print();
}

function headerMenu(data: ContactsData, card: Card): MenuEntry[] {
  const entries = cardMenu(data, [card]).filter((entry) => !('id' in entry) || !['edit', 'email'].includes(entry.id));
  const extra: MenuEntry[] = [{ id: 'search', label: t('contacts.detail.searchEverywhere'), icon: 'search', run: () => openCommandBar(emailsOf(card)[0] ?? cardName(card)) }];
  if (photoOf(card)) {
    extra.push({
      id: 'photo-remove',
      label: t('contacts.photo.remove'),
      icon: 'camera-off',
      run: async () => {
        const handle = patchCards(data.account, { [card.id]: removePhotoPatch(card) }, t('contacts.photo.removed'));
        if (handle) toast({ message: t('contacts.photo.removed'), undo: () => handle.undo() });
        await handle?.queued;
      },
    });
  }
  return [...extra, { kind: 'separator' }, ...entries];
}

function Header({ card }: Readonly<{ card: Card }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const email = emailsOf(card)[0];
  const phone = ranked(card.phones).find(([, item]) => item.number)?.[1].number;
  const pronouns = values(card.speakToAs?.pronouns)[0]?.pronouns;
  const work = [values(card.titles)[0]?.name, isOrg(card) ? '' : values(card.organizations)[0]?.name].filter(Boolean).join(' · ');
  return (
    <header class="contacts-detail-header">
      {breakpoint === 'phone' ? <IconButton icon="arrow-left" label={t('contacts.detail.back')} variant="ghost" class="contacts-back" onClick={() => data.open(null)} /> : null}
      <div class="contacts-detail-photo">
        <CardAvatar card={card} size={88} />
        <PhotoButton card={card} />
      </div>
      <div class="contacts-detail-names">
        <h2 class="contacts-detail-name">{cardName(card) || t('contacts.list.noName')}</h2>
        {pronouns ? <p class="text-fg-muted text-sm">{pronouns}</p> : null}
        {work ? <p class="contacts-detail-work">{work}</p> : null}
      </div>
      <div class="contacts-detail-actions" role="group" aria-label={t('contacts.detail.actions')}>
        {email ? (
          <Button variant="primary" icon="mail" onClick={() => composeTo([email])}>
            {t('contacts.detail.email')}
          </Button>
        ) : null}
        {phone ? (
          <a class="btn kit-btn kit-btn-secondary contacts-call" href={`tel:${phone.replace(/[^\d+*#,;]/gu, '')}`}>
            <Icon name="phone" size={18} />
            <span>{t('contacts.detail.call')}</span>
          </a>
        ) : null}
        <IconButton
          icon="pencil"
          label={t('contacts.detail.edit')}
          shortcut="E"
          variant="ghost"
          onClick={() => openDialog(data.ui, { kind: 'editor', cardId: card.id })}
        />
        <IconButton icon="printer" label={t('contacts.detail.print')} variant="ghost" onClick={print} />
        <MenuButton entries={headerMenu(data, card)} label={t('contacts.detail.more')} icon="more-vertical" variant="ghost" />
      </div>
    </header>
  );
}

export function ContactDetail({ card }: Readonly<{ card: Card }>) {
  const data = useContacts();
  return (
    <article class="contacts-detail" aria-label={cardName(card)}>
      <Header card={card} />
      <div class="contacts-detail-body">
        <ContactSection card={card} />
        <AddressSection card={card} locale={data.locale} />
        <WorkSection card={card} />
        <DatesSection card={card} locale={data.locale} />
        <AboutSection card={card} locale={data.locale} />
        <GroupsSection card={card} />
        <RelatedSection card={card} />
        <LinksSection card={card} />
        <Activity card={card} />
      </div>
    </article>
  );
}

