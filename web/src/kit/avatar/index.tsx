import { useState } from 'preact/hooks';
import type { PersonRef } from '@contracts/wire.generated';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { colorFor, toneClass } from '../tokens';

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

export interface AvatarProps {
  person: PersonRef;
  size?: number;
  presence?: Presence;
  /** Spoken label; defaults to the person's name. Pass '' when the name is already next to it. */
  label?: string;
  class?: string;
}

export function Avatar({ person, size = 32, presence, label, class: className }: Readonly<AvatarProps>) {
  const [broken, setBroken] = useState(false);
  const name = displayName(person);
  const seed = person.email ?? person.username ?? name;
  const showImage = !!person.avatarUrl && !broken;
  const spoken = label ?? name;
  return (
    <span
      class={cx('kit-avatar', !showImage && toneClass(colorFor(seed)), className)}
      style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.max(10, Math.round(size * 0.4))}px` }}
      role={spoken ? 'img' : undefined}
      aria-label={spoken || undefined}
      aria-hidden={spoken ? undefined : 'true'}
    >
      {showImage ? (
        <img src={person.avatarUrl} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setBroken(true)} />
      ) : (
        <span aria-hidden="true">{initials(person)}</span>
      )}
      {presence ? (
        <span class={cx('kit-presence', `kit-presence-${presence}`)} title={t(`core.presence.${presence}`)} aria-hidden="true" />
      ) : null}
    </span>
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
