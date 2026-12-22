// Blinks' actions. Other sections run them on people: Chat's ring strip and
// avatars run blinks.open with the people to watch (the first is shown
// first) and blinks.post for its "+"; a ring's menu runs blinks.mute or
// blinks.unmute. Each person ref carries a /blinks… url, so these never show
// for a person picked anywhere else.
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import { t } from '@shell';
import { blinksApi } from './data/api';

/** Refs for these actions: `{ kind: 'person', id: username, url: blinkRefUrl('open') }`. */
export const blinkRefUrl = (verb: 'open' | 'post' | 'mute') => `/blinks?${verb}=1`;

const about = (verb: 'open' | 'post' | 'mute') => (ref: EntityRef | undefined) => ref?.kind === 'person' && ref.url === blinkRefUrl(verb) && !!ref.id;
const here = (ctx: ActionContext) => ctx.section === 'blinks' && ctx.selection.length === 0;

async function mute(ctx: ActionContext, muted: boolean) {
  const person = ctx.selection[0];
  if (!person) return;
  await blinksApi.mute(person.id, muted);
  return { message: t(muted ? 'blinks.muted.on' : 'blinks.muted.off', { name: person.title || person.id }) };
}

const actions: readonly ActionDef[] = [
  {
    id: 'blinks.post',
    label: 'blinks.action.post',
    icon: 'plus',
    shortcut: 'c',
    group: 'blinks',
    when: (ctx) => here(ctx) || (ctx.selection.length === 1 && about('post')(ctx.selection[0])),
    run: async () => {
      const { openComposer } = await import('./ui/Composer');
      await openComposer();
    },
  },
  {
    id: 'blinks.open',
    label: 'blinks.action.open',
    icon: 'sparkles',
    group: 'blinks',
    when: (ctx) => ctx.selection.length > 0 && ctx.selection.every(about('open')),
    run: async (ctx) => {
      const { openViewer } = await import('./ui/Viewer');
      await openViewer({ people: ctx.selection.map((ref) => ref.id) });
    },
  },
  {
    id: 'blinks.mute',
    label: 'blinks.action.mute',
    icon: 'bell-off',
    group: 'blinks',
    when: (ctx) => ctx.selection.length === 1 && about('mute')(ctx.selection[0]),
    run: (ctx) => mute(ctx, true),
  },
  {
    id: 'blinks.unmute',
    label: 'blinks.action.unmute',
    icon: 'bell',
    group: 'blinks',
    when: (ctx) => ctx.selection.length === 1 && about('mute')(ctx.selection[0]),
    run: (ctx) => mute(ctx, false),
  },
];

export default actions;
