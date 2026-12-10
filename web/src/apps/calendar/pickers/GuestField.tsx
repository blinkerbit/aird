// People on an event: add from Aird users, contacts or contact groups (or type
// an address); each is required or optional, or a room; with their answers.
import { useMemo } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Avatar } from '@kit/avatar';
import { IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { Picker } from '@kit/picker';
import { t } from '@shell';
import type { GuestDraft } from '../draft';
import { guestDraft } from '../draft';
import type { ParticipationStatus } from '../model/types';
import { contactsProvider, groupMembers, isEmail, personHit, usersProvider } from './people';

const STATUS_ICON: Readonly<Record<ParticipationStatus, { icon: string; tone: string }>> = {
  accepted: { icon: 'check', tone: 'text-fg-success' },
  declined: { icon: 'x', tone: 'text-fg-error' },
  tentative: { icon: 'circle-help', tone: 'text-fg-warning' },
  'needs-action': { icon: 'clock', tone: 'text-fg-muted' },
  delegated: { icon: 'share', tone: 'text-fg-muted' },
};

export function statusText(status: ParticipationStatus): string {
  switch (status) {
    case 'accepted':
      return t('calendar.answer.accepted');
    case 'declined':
      return t('calendar.answer.declined');
    case 'tentative':
      return t('calendar.answer.tentative');
    case 'delegated':
      return t('calendar.answer.delegated');
    default:
      return t('calendar.answer.none');
  }
}

export function StatusIcon({ status }: Readonly<{ status: ParticipationStatus }>) {
  const look = STATUS_ICON[status];
  return (
    <span class={`cal-status-icon ${look.tone}`} title={statusText(status)}>
      <Icon name={look.icon} size={14} />
      <span class="sr-only">{statusText(status)}</span>
    </span>
  );
}

export interface GuestFieldProps {
  readonly guests: readonly GuestDraft[];
  readonly onChange: (guests: GuestDraft[]) => void;
  /** Mail domain for Aird users. */
  readonly domain: string | null;
  /** The account whose contacts to search. */
  readonly contactsAccount: string | null;
  /** The organiser's address (shown first, can't be removed). */
  readonly organizer: string | null;
  /** I may change the list (I organise it). */
  readonly editable: boolean;
}

function roleLabel(guest: GuestDraft): string {
  if (guest.resource) return t('calendar.guests.room');
  return guest.optional ? t('calendar.guests.optional') : t('calendar.guests.required');
}

/** Required → optional → room → required. */
function nextRole(guest: GuestDraft): Partial<GuestDraft> {
  if (guest.resource) return { resource: false, optional: false };
  return guest.optional ? { optional: false, resource: true } : { optional: true };
}

function GuestRow({ guest, editable, onChange }: Readonly<{ guest: GuestDraft; editable: boolean; onChange: (patch: Partial<GuestDraft> | null) => void }>) {
  return (
    <li class="cal-guest">
      <Avatar person={{ name: guest.name || undefined, email: guest.address }} size={28} />
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="truncate">{guest.name || guest.address}</span>
        {guest.name ? <span class="text-fg-muted truncate text-xs">{guest.address}</span> : null}
      </span>
      <StatusIcon status={guest.status} />
      {editable ? (
        <>
          <Chip size="sm" label={roleLabel(guest)} title={t('calendar.guests.changeRole')} selected={guest.optional || guest.resource} onClick={() => onChange(nextRole(guest))} />
          <IconButton icon="x" size="sm" variant="ghost" label={t('calendar.guests.remove', { name: guest.name || guest.address })} onClick={() => onChange(null)} />
        </>
      ) : null}
      {!editable && guest.optional ? <span class="text-fg-muted text-xs">{t('calendar.guests.optional')}</span> : null}
    </li>
  );
}

export function GuestField({ guests, onChange, domain, contactsAccount, organizer, editable }: Readonly<GuestFieldProps>) {
  const providers = useMemo(() => [usersProvider(domain), contactsProvider(contactsAccount)], [domain, contactsAccount]);
  const counts = useMemo(() => {
    const out = { accepted: 0, declined: 0, tentative: 0, waiting: 0 };
    for (const guest of guests) {
      if (guest.address === organizer) continue;
      if (guest.status === 'accepted') out.accepted++;
      else if (guest.status === 'declined') out.declined++;
      else if (guest.status === 'tentative') out.tentative++;
      else out.waiting++;
    }
    return out;
  }, [guests, organizer]);

  const add = (hits: readonly SearchHit[]) => {
    const next = [...guests];
    const have = new Set(next.map((guest) => guest.address));
    for (const hit of hits) {
      const members = hit.ref.kind === 'contacts.card' ? (groupMembers.get(hit.ref.id) ?? []) : [{ address: hit.ref.id, name: hit.title === hit.ref.id ? '' : hit.title }];
      for (const member of members) {
        const address = member.address.toLowerCase();
        if (!address || have.has(address)) continue;
        have.add(address);
        next.push(guestDraft(address, member.name));
      }
    }
    onChange(next);
  };

  const update = (index: number, patch: Partial<GuestDraft> | null) => {
    const next = [...guests];
    if (patch === null) next.splice(index, 1);
    else next[index] = { ...next[index]!, ...patch };
    onChange(next);
  };

  return (
    <div class="flex flex-col gap-2">
      {editable ? (
        <Picker
          label={t('calendar.editor.people')}
          placeholder={t('calendar.editor.peoplePlaceholder')}
          providers={providers}
          value={[]}
          multiple
          minChars={2}
          freeEntry={(text) => (isEmail(text) ? personHit(text.trim().toLowerCase(), '') : null)}
          onChange={(hits) => add(hits)}
        />
      ) : (
        <p class="kit-field-label">{t('calendar.editor.people')}</p>
      )}
      {guests.length ? (
        <p class="text-fg-muted text-sm" aria-live="polite">
          {t('calendar.guests.counts', { yes: counts.accepted, no: counts.declined, maybe: counts.tentative, waiting: counts.waiting })}
        </p>
      ) : null}
      <ul class="cal-guests" aria-label={t('calendar.editor.people')}>
        {organizer ? (
          <li class="cal-guest">
            <Avatar person={{ email: organizer }} size={28} />
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate">{organizer}</span>
              <span class="text-fg-muted text-xs">{t('calendar.guests.organizer')}</span>
            </span>
          </li>
        ) : null}
        {guests.map((guest, index) =>
          guest.address === organizer ? null : <GuestRow key={guest.address} guest={guest} editable={editable} onChange={(patch) => update(index, patch)} />,
        )}
      </ul>
    </div>
  );
}
