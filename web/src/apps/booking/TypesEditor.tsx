// A page's meeting types: each with its length, place and link; turn one on or
// off (with Undo), change its order, edit or delete it (with Undo).
import { useState } from 'preact/hooks';
import type { BookingPage, BookingType } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Button, IconButton } from '@kit/button';
import { Check } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { formatDuration } from '@lib/time';
import { t } from '@shell';
import * as api from './api';
import { copyLink, LOCATION_ICON, LOCATION_LABEL } from './format';
import { forgetType, hidden, putType, refreshPage, removeLater } from './store';
import { QuickTypeButton } from './Readiness';
import { TypeDialog } from './TypeDialog';

/** New positions after moving one type up or down: 10, 20, 30… in the new order. */
export function reorder(types: readonly BookingType[], id: string, by: -1 | 1): { id: string; position: number }[] {
  const order = [...types];
  const at = order.findIndex((type) => type.id === id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= order.length) return [];
  const [moved] = order.splice(at, 1);
  if (moved) order.splice(to, 0, moved);
  return order.map((type, index) => ({ id: type.id, position: (index + 1) * 10 })).filter((next) => types.find((type) => type.id === next.id)?.position !== next.position);
}

export function TypesEditor({ page, online }: Readonly<{ page: BookingPage; online: boolean }>) {
  const [editing, setEditing] = useState<BookingType | 'new' | null>(null);
  const types = page.types.filter((type) => !hidden.value.has(type.id));

  const setActive = async (type: BookingType, active: boolean) => {
    putType({ ...type, active });
    try {
      const saved = await api.updateType(type.id, { active, version: type.version });
      putType(saved);
      toast({
        message: active ? t('booking.type.turnedOn', { title: type.title }) : t('booking.type.turnedOff', { title: type.title }),
        undo: async () => {
          putType({ ...saved, active: !active });
          try {
            putType(await api.updateType(type.id, { active: !active, version: saved.version }));
          } catch (error) {
            putType(saved);
            throw error;
          }
        },
      });
    } catch (error) {
      putType(type);
      toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      if (isEngineError(error, 'conflict')) void refreshPage(page.id);
    }
  };

  const move = async (type: BookingType, by: -1 | 1) => {
    const changes = reorder(types, type.id, by);
    if (!changes.length) return;
    for (const change of changes) {
      const current = types.find((item) => item.id === change.id);
      if (current) putType({ ...current, position: change.position });
    }
    try {
      for (const change of changes) putType(await api.updateType(change.id, { position: change.position }));
    } catch (error) {
      toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      await refreshPage(page.id);
      throw error;
    }
  };

  const remove = (type: BookingType) =>
    removeLater({
      id: type.id,
      message: t('booking.type.deleted', { title: type.title }),
      send: () => api.deleteType(type.id),
      explain: (error) => (isEngineError(error, 'conflict') && error.message === 'open_bookings' ? t('booking.type.hasBookings', { title: type.title }) : null),
      onSent: () => forgetType(type),
    });

  const create = (
    <Button variant="primary" size="sm" icon="plus" disabled={!online} onClick={() => setEditing('new')}>
      {t('booking.type.new')}
    </Button>
  );

  return (
    <div class="booking-types">
      {types.length ? (
        <>
          <div class="booking-part-head">
            <p class="text-sm text-fg-muted">{t('booking.type.intro')}</p>
            {create}
          </div>
          <ul class="booking-cards" aria-label={t('booking.type.list')}>
            {types.map((type, index) => (
              <li key={type.id} class="booking-card" data-off={type.active ? undefined : ''}>
                <div class="booking-card-main">
                  <h4 class="booking-card-title">
                    <button type="button" class="booking-link" disabled={!online} onClick={() => setEditing(type)}>
                      {type.title}
                    </button>
                  </h4>
                  <p class="booking-card-meta">
                    <span class="booking-meta">
                      <Icon name="clock" size={14} />
                      {formatDuration(type.durationMinutes)}
                    </span>
                    <span class="booking-meta">
                      <Icon name={LOCATION_ICON[type.location.kind]} size={14} />
                      {t(LOCATION_LABEL[type.location.kind])}
                    </span>
                    {type.secret ? (
                      <span class="booking-meta">
                        <Icon name="lock" size={14} />
                        {t('booking.type.secret')}
                      </span>
                    ) : null}
                    {type.requireApproval ? (
                      <span class="booking-meta">
                        <Icon name="check" size={14} />
                        {t('booking.type.approval')}
                      </span>
                    ) : null}
                    {type.questions.length ? (
                      <span class="booking-meta">
                        <Icon name="list-checks" size={14} />
                        {type.questions.length === 1 ? t('booking.type.oneQuestion') : t('booking.type.questions', { count: type.questions.length })}
                      </span>
                    ) : null}
                  </p>
                  <p class="booking-card-url">{type.url}</p>
                </div>
                <div class="booking-card-actions">
                  <Check
                    variant="switch"
                    size="sm"
                    label={type.active ? t('booking.type.on') : t('booking.type.off')}
                    checked={type.active}
                    disabled={!online}
                    onChange={(active) => void setActive(type, active)}
                  />
                  <div class="flex items-center gap-1">
                    <IconButton icon="copy" label={t('booking.type.copy', { title: type.title })} size="sm" variant="ghost" onClick={() => copyLink(type.url)} />
                    <a class="btn btn-ghost btn-sm btn-square kit-btn" href={type.url} target="_blank" rel="noopener" aria-label={t('booking.type.open', { title: type.title })} title={t('booking.open')}>
                      <Icon name="external-link" size={16} />
                    </a>
                    <IconButton icon="pencil" label={t('booking.type.edit', { title: type.title })} size="sm" variant="ghost" disabled={!online} onClick={() => setEditing(type)} />
                    <MenuButton
                      label={t('booking.type.more', { title: type.title })}
                      size="sm"
                      variant="ghost"
                      disabled={!online}
                      entries={[
                        { id: 'up', label: t('booking.type.moveUp'), icon: 'chevron-up', disabled: index === 0, run: () => move(type, -1) },
                        { id: 'down', label: t('booking.type.moveDown'), icon: 'chevron-down', disabled: index === types.length - 1, run: () => move(type, 1) },
                        { kind: 'separator' },
                        { id: 'delete', label: t('booking.delete'), icon: 'trash', danger: true, run: () => remove(type) },
                      ]}
                    />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <EmptyState
          icon="list-checks"
          title={t('booking.type.none')}
          body={t('booking.type.noneBody')}
          action={
            <div class="booking-ready-actions justify-center">
              <QuickTypeButton page={page} online={online} />
              <Button variant="secondary" size="sm" disabled={!online} onClick={() => setEditing('new')}>
                {t('booking.ready.addType')}
              </Button>
            </div>
          }
        />
      )}
      <TypeDialog page={page} type={editing === 'new' ? null : editing} open={editing !== null} onClose={() => setEditing(null)} />
    </div>
  );
}
