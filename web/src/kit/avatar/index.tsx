import { useState } from 'preact/hooks';
import type { PersonRef } from '@contracts/wire.generated';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { colorFor, toneClass } from '../tokens';
import { pictureAddress } from './versions';

export { pictureAddress, pictureChanged } from './versions';

export type Presence = 'online' | 'away' | 'busy' | 'offline';

export function displayName(person: PersonRef): string {
  return person.name?.trim() || person.username || person.email || '?';
}

/** One or two letters for a name or address. */
export function initials(person: PersonRef): string {
  const source = person.name?.trim() || person.username || (person.email ?? '').split('@')[0] || '?';
  const words = source.split(/[\s._-]+/u).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : [source];
  return letters
    .map((word) => [...(word ?? '')][0] ?? '')
    .join('')
    .slice(0, 2)
    .toLocaleUpperCase();
}

/** A ring around the avatar: 'new' (coloured) when the person has something you haven't seen, 'seen' (grey) after. */
export type AvatarRing = 'new' | 'seen';

export interface AvatarProps {
  person: PersonRef;
  size?: number;
  presence?: Presence;
  /** Spoken label; defaults to the person's name. Pass '' when the name is already next to it. */
  label?: string;
  class?: string;
  /** A ring around the picture (Blinks: something new to see, or seen). */
  ring?: AvatarRing;
  /**
   * Makes the avatar a button (Blinks: open what the ring is about). Its
   * spoken name is `actionLabel`, else the label or the person's name.
   */
  onClick?: (event: MouseEvent) => void;
  actionLabel?: string;
  /**
   * Inside a row that is itself one control (a listbox option), a button
   * would nest: the avatar then takes pointer clicks only, and the row's own
   * keyboard path stays the way in.
   */
  pointerOnly?: boolean;
}

export function Avatar({ person, size = 32, presence, label, class: className, ring, onClick, actionLabel, pointerOnly = false }: Readonly<AvatarProps>) {
  // The address that failed to load: a changed picture has a new one and gets its try.
  const [broken, setBroken] = useState('');
  const name = displayName(person);
  const seed = person.email ?? person.username ?? name;
  const picture = person.avatarUrl ? pictureAddress(person.avatarUrl) : '';
  const showImage = picture !== '' && picture !== broken;
  const spoken = label ?? name;
  const face = (
    <span
      class={cx('kit-avatar', !showImage && toneClass(colorFor(seed)), ring && `kit-avatar-ring kit-avatar-ring-${ring}`, !onClick && className)}
      style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.max(10, Math.round(size * 0.4))}px` }}
      role={spoken && !onClick ? 'img' : undefined}
      aria-label={spoken && !onClick ? spoken : undefined}
      aria-hidden={spoken && !onClick ? undefined : 'true'}
    >
      {showImage ? (
        <img src={picture} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(picture)} />
      ) : (
        <span aria-hidden="true">{initials(person)}</span>
      )}
      {presence ? (
        <span class={cx('kit-presence', `kit-presence-${presence}`)} title={t(`core.presence.${presence}`)} aria-hidden="true" />
      ) : null}
    </span>
  );
  if (!onClick) return face;
  const click = (event: MouseEvent) => {
    event.stopPropagation();
    onClick(event);
  };
  if (pointerOnly) {
    return (
      <span class={cx('kit-avatar-action kit-avatar-action-pointer', className)} onClick={click} title={actionLabel || spoken || name}>
        {face}
      </span>
    );
  }
  return (
    <button type="button" class={cx('kit-avatar-action', className)} aria-label={actionLabel || spoken || name} onClick={click}>
      {face}
    </button>
  );
}

/** Overlapping avatars with a "+N" for the rest. */
export function AvatarStack({ people, max = 3, size = 28, class: className }: Readonly<{ people: readonly PersonRef[]; max?: number; size?: number; class?: string }>) {
  const shown = people.slice(0, max);
  const rest = people.length - shown.length;
  return (
    <span class={cx('kit-avatar-stack', className)} role="group" aria-label={people.map(displayName).join(', ')}>
      {shown.map((person) => (
        <Avatar key={person.email ?? person.username ?? person.name} person={person} size={size} label="" />
      ))}
      {rest > 0 ? (
        <span class="kit-avatar kit-tone-neutral" style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.38)}px` }} aria-hidden="true">
          +{rest}
        </span>
      ) : null}
    </span>
  );
}
