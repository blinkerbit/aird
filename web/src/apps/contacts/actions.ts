// Contacts' actions: buttons, shortcuts and command bar rows. Some work on
// contacts anywhere (a contact picked in search); "Open in Contacts" and
// "Trust sender" work on people from any section (a mail's sender, a guest).
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import { CAPABILITIES, getEngine } from '@engine';
import { navigate, t } from '@shell';
import { screenControls } from './bridge';
import { deleteCards } from './data/changes';
import { trustSenders } from './data/trusted';
import { countText } from './format';
import { cardUrl, CARD_TYPE, emailsOf, isGroup, primaryEmail, type Card } from './model/card';
import { composeTo } from './ops';

function cardRefs(ctx: ActionContext): EntityRef[] {
  return ctx.selection.filter((ref) => ref.kind === 'contacts.card' && !ref.id.startsWith('#'));
}

function personRefs(ctx: ActionContext): EntityRef[] {
  return ctx.selection.filter((ref) => ref.kind === 'person' && ref.id.includes('@'));
}

function inContacts(ctx: ActionContext): boolean {
  return ctx.section === 'contacts' && screenControls() !== null;
}

/** The cards the refs point at: from the open screen, else from the server. */
async function cardsFor(refs: readonly EntityRef[]): Promise<{ account: string; cards: Card[] }> {
  const account = refs[0]?.accountId ?? screenControls()?.account ?? '';
  const ids = refs.filter((ref) => (ref.accountId ?? account) === account).map((ref) => ref.id);
  const screen = screenControls();
  if (screen?.account === account) {
    const byId = new Map(screen.cards().map((card) => [card.id, card]));
    const found = ids.map((id) => byId.get(id)).filter((card): card is Card => card !== undefined);
    if (found.length === ids.length) return { account, cards: found };
  }
  const [result] = await getEngine().jmap([[`${CARD_TYPE}/get`, { accountId: account, ids }]]);
  return { account, cards: Array.isArray(result?.list) ? (result.list as Card[]) : [] };
}

function openOnScreen(run: (screen: NonNullable<ReturnType<typeof screenControls>>) => void): Promise<void> {
  const screen = screenControls();
  if (screen) run(screen);
  return Promise.resolve();
}

const actions: readonly ActionDef[] = [
  {
    id: 'contacts.new',
    label: 'contacts.action.new',
    icon: 'user-plus',
    shortcut: 'c',
    group: 'contacts',
    when: inContacts,
    run: () => openOnScreen((screen) => screen.openDialog({ kind: 'editor', cardId: null })),
  },
  {
    id: 'contacts.find',
    label: 'contacts.action.find',
    icon: 'search',
    shortcut: '/',
    group: 'contacts',
    when: inContacts,
    run: () => openOnScreen((screen) => screen.focusSearch()),
  },
  {
    id: 'contacts.edit',
    label: 'contacts.action.edit',
    icon: 'pencil',
    shortcut: 'e',
    group: 'contacts',
    when: (ctx) => inContacts(ctx) && cardRefs(ctx).length === 1,
    run: (ctx) =>
      openOnScreen((screen) => {
        const id = cardRefs(ctx)[0]?.id;
        const card = screen.cards().find((item) => item.id === id);
        if (card && !isGroup(card)) screen.openDialog({ kind: 'editor', cardId: card.id });
        else if (card) screen.openCard(card.id);
      }),
  },
  {
    id: 'contacts.email',
    label: 'contacts.action.email',
    icon: 'mail',
    bulk: true,
    group: 'contacts',
    when: (ctx) => cardRefs(ctx).length > 0,
    run: async (ctx) => {
      const { cards } = await cardsFor(cardRefs(ctx));
      const people = cards.filter((card) => !isGroup(card));
      composeTo(people.map((card) => primaryEmail(card)).filter(Boolean));
    },
  },
  {
    id: 'contacts.open',
    label: 'contacts.action.open',
    icon: 'contact',
    group: 'contacts',
    when: (ctx) => ctx.section !== 'contacts' && cardRefs(ctx).length === 1,
    run: (ctx) => {
      const ref = cardRefs(ctx)[0];
      if (ref?.accountId) navigate(cardUrl(ref.accountId, ref.id));
      return Promise.resolve();
    },
  },
  {
    id: 'contacts.delete',
    label: 'contacts.action.delete',
    icon: 'trash',
    shortcut: '#',
    bulk: true,
    danger: true,
    group: 'contacts',
    when: (ctx) => ctx.section === 'contacts' && cardRefs(ctx).length > 0,
    run: async (ctx) => {
      const { account, cards } = await cardsFor(cardRefs(ctx));
      if (!cards.length) return undefined;
      const message = countText(cards.length, 'contacts.toast.deletedOne', 'contacts.toast.deletedMany');
      const result = deleteCards(account, cards, message);
      await result.handle.queued;
      return { message, undo: result.undo };
    },
  },
  {
    id: 'contacts.import',
    label: 'contacts.action.import',
    icon: 'upload',
    group: 'contacts',
    when: inContacts,
    run: () => openOnScreen((screen) => screen.openDialog({ kind: 'import' })),
  },
  {
    id: 'contacts.export',
    label: 'contacts.action.export',
    icon: 'download',
    group: 'contacts',
    when: inContacts,
    run: (ctx) => openOnScreen((screen) => screen.openDialog({ kind: 'export', ids: cardRefs(ctx).length > 1 ? cardRefs(ctx).map((ref) => ref.id) : null })),
  },
  {
    id: 'contacts.duplicates',
    label: 'contacts.action.duplicates',
    icon: 'copy',
    group: 'contacts',
    when: inContacts,
    run: () => openOnScreen((screen) => screen.openDialog({ kind: 'duplicates', ids: null })),
  },
  {
    id: 'contacts.directory',
    label: 'contacts.action.directory',
    icon: 'globe',
    group: 'contacts',
    when: inContacts,
    run: () => openOnScreen((screen) => screen.openDialog({ kind: 'directory' })),
  },
  {
    id: 'contacts.openPerson',
    label: 'contacts.action.openPerson',
    icon: 'contact',
    group: 'contacts',
    when: (ctx) => personRefs(ctx).length === 1,
    run: async (ctx) => {
      const ref = personRefs(ctx)[0];
      if (!ref) return;
      const session = await getEngine().jmapSession();
      const account = session.primaryAccounts[CAPABILITIES.contacts];
      if (!account) return;
      const email = ref.id.trim().toLowerCase();
      const [query] = await getEngine().jmap([[`${CARD_TYPE}/query`, { accountId: account, filter: { email }, limit: 5 }]]);
      const ids = Array.isArray(query?.ids) ? (query.ids as string[]) : [];
      const { cards } = ids.length ? await cardsFor(ids.map((id) => ({ kind: 'contacts.card', id, accountId: account }))) : { cards: [] };
      const card = cards.find((item) => emailsOf(item).some((address) => address.toLowerCase() === email));
      if (card) navigate(cardUrl(account, card.id));
      else navigate(`/contacts?new=1&email=${encodeURIComponent(ref.id)}&name=${encodeURIComponent(ref.title ?? '')}`);
    },
  },
  {
    id: 'contacts.trust',
    label: 'contacts.action.trust',
    icon: 'shield',
    bulk: true,
    group: 'contacts',
    when: (ctx) => personRefs(ctx).length > 0,
    run: async (ctx) => {
      const session = await getEngine().jmapSession();
      const account = session.primaryAccounts[CAPABILITIES.contacts];
      if (!account) return undefined;
      const people = personRefs(ctx).map((ref) => ({ email: ref.id, ...(ref.title && ref.title !== ref.id ? { name: ref.title } : {}) }));
      const { created } = await trustSenders(account, people, t('contacts.trusted.bookName'), t('contacts.trusted.label'));
      const message = created.length ? countText(created.length, 'contacts.trusted.doneOne', 'contacts.trusted.doneMany') : t('contacts.trusted.already');
      if (!created.length) return { message };
      return {
        message,
        undo: async () => {
          await getEngine().change({ source: 'jmap', account, type: CARD_TYPE, destroy: created, label: t('contacts.trusted.undone') }).done;
        },
      };
    },
  },
];

export default actions;
