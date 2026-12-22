// For tests only (never imported by the app): a fake reference kind and a fake
// /api/refs server, so chips, the peek, the viewer and the suggestions can be
// tried end to end without a section.
//
//   const refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
//   render(<><RefChip token={{ kind: 'list', name: 'groceries' }} /><RefHost /></>);
//   …
//   refs.cleanup();
import type { RefKindDef, RefOption, RefPeekProps, RefToken, RefViewProps, ResolvedRef } from '@contracts/refs';
import { configureRefs, type RefsHttp } from '@lib/refs/config';
import { forgetUses } from '@lib/refs/frecency';
import { registerRefKinds, resetRefKinds, type FullKindDef } from '@lib/refs/registry';
import { resetRefCache } from '@lib/refs/resolve';
import { resetRefUi } from './state';

export interface FakeCall {
  readonly method: 'get' | 'post' | 'del';
  readonly url: string;
  readonly body?: unknown;
  readonly query?: unknown;
}

/** An open list the person can see. */
export function fakeItem(name: string, title: string, more: Partial<ResolvedRef> = {}): ResolvedRef {
  return { kind: 'list', name, state: 'ok', canOpen: true, title, ...more };
}

function FakePeek({ item, compact }: RefPeekProps) {
  return (
    <p data-testid="fake-peek" data-compact={compact ? 'yes' : 'no'}>
      Peek of {item.title}
    </p>
  );
}

function FakeView({ item }: RefViewProps) {
  return <div data-testid="fake-view">Large view of {item.title}</div>;
}

/** A fake 'list' kind: searches the given options, peeks and views by title. */
export function fakeListKind(options: readonly RefOption[] = [], extras: Partial<FullKindDef> = {}): FullKindDef {
  const def: FullKindDef = {
    kind: 'list',
    icon: 'list-checks',
    label: 'core.refs.kind.list',
    search: (text, { limit }) => {
      const query = text.toLowerCase();
      return Promise.resolve(options.filter((option) => option.title.toLowerCase().includes(query)).slice(0, limit));
    },
    name: (option) => Promise.resolve(option.name ?? option.id),
    peek: () => Promise.resolve({ default: FakePeek }),
    view: () => Promise.resolve({ default: FakeView }),
    href: (item) => `/lists?id=${item.name}`,
    ...extras,
  };
  return def;
}

export interface FakeRefs {
  readonly calls: FakeCall[];
  /** Change what the server says about a token from now on. */
  set(item: ResolvedRef): void;
  /** Make every request fail as offline (true) or work again (false). */
  offline(on: boolean): void;
  cleanup(): void;
}

export interface FakeRefsOptions {
  readonly items?: readonly ResolvedRef[];
  readonly kinds?: readonly RefKindDef[];
  readonly user?: string;
}

/** Wire lib/refs to a fake server and the fake kinds (default: fakeListKind()). */
export function setupFakeRefs(options: FakeRefsOptions = {}): FakeRefs {
  const items = new Map<string, ResolvedRef>((options.items ?? []).map((item) => [`${item.kind}:${item.name}`, item]));
  const calls: FakeCall[] = [];
  let down = false;
  const fail = () => Promise.reject(Object.assign(new Error('offline'), { code: 'offline' }));
  const http: RefsHttp = {
    get: <T,>(url: string, request?: { readonly query?: unknown }) => {
      calls.push({ method: 'get', url, query: request?.query });
      if (down) return fail();
      if (url === '/api/refs/linked') return Promise.resolve({ places: [] } as T);
      return Promise.reject(Object.assign(new Error('not found'), { code: 'not_found' }));
    },
    post: <T,>(url: string, body?: unknown) => {
      calls.push({ method: 'post', url, body });
      if (down) return fail();
      if (url === '/api/refs/resolve') {
        const tokens = (body as { tokens: RefToken[] }).tokens;
        const answer = tokens.map((token) => items.get(`${token.kind}:${token.name}`) ?? { ...token, state: 'hidden', canOpen: false, title: '' });
        return Promise.resolve({ items: answer } as T);
      }
      if (url === '/api/refs/access') return Promise.resolve({ requested: true } as T);
      if (url === '/api/refs/names') {
        const asked = body as { kind: string; id: string };
        return Promise.resolve({ kind: asked.kind, name: `${asked.id}-ab12` } as T);
      }
      return Promise.resolve({ ok: true } as T);
    },
    del: <T,>(url: string) => {
      calls.push({ method: 'del', url });
      return down ? fail() : Promise.resolve({ deleted: true } as T);
    },
  };
  resetRefUi();
  resetRefKinds();
  configureRefs({ http, user: options.user ?? 'ana', loadKinds: () => Promise.resolve([]), offKinds: () => Promise.resolve(new Map()) });
  resetRefCache();
  forgetUses();
  const unregister = registerRefKinds(options.kinds ?? [fakeListKind()]);
  return {
    calls,
    set: (item) => items.set(`${item.kind}:${item.name}`, item),
    offline: (on) => {
      down = on;
    },
    cleanup: () => {
      unregister();
      resetRefUi();
      resetRefKinds();
      configureRefs({ http: null, user: null, loadKinds: null, offKinds: null });
      resetRefCache();
    },
  };
}
