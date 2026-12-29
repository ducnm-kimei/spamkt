// @vitest-environment jsdom
// S15-11c; ADR 0003: the inbox labels a conversation by its Zalo account (name), not by the branch.
// The API is a scripted fetch (the harness catches any other fetch); the router is an in-memory query string.
import { cleanup, screen, waitFor } from '@testing-library/react';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import InboxLayout from '../app/(main)/(app)/hop-chat/layout';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';
const nav = vi.hoisted(() => {
  const state = {
    search: '',
    params: {} as Record<string, string>,
    listeners: new Set<() => void>(),
    go(href: string) {
      state.search = new URL(href, 'http://spa.localhost').search.slice(1);
      for (const listener of state.listeners) listener();
    },
  };
  return state;
});
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    nav.listeners.add(listener);
    return () => void nav.listeners.delete(listener);
  };
  return {
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => nav.search)),
    usePathname: () => '/hop-chat',
    useParams: () => nav.params,
    useRouter: () => ({ replace: nav.go, push: nav.go }),
  };
});
// A plain anchor that "navigates" through the in-memory router above.
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    replace?: boolean;
    scroll?: boolean;
    prefetch?: boolean;
  }) => {
    // next/link only props must not reach the DOM anchor.
    const { replace, scroll, prefetch, ...rest } = props;
    void [replace, scroll, prefetch];
    return (
      <a
        href={href}
        {...rest}
        onClick={(event: MouseEvent) => {
          event.preventDefault();
          nav.go(href);
        }}
      >
        {children}
      </a>
    );
  },
}));

// jsdom lays nothing out: give every element a 320×600 box so the virtualizer has a viewport.
const VIEWPORT = 600;
const saved = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
};
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => VIEWPORT,
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 320,
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get: () => VIEWPORT,
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    bottom: VIEWPORT,
    right: 320,
    width: 320,
    height: VIEWPORT,
    toJSON: () => ({}),
  });
});
afterAll(() => {
  for (const [key, descriptor] of Object.entries(saved)) {
    const target = key === 'clientHeight' ? Element.prototype : HTMLElement.prototype;
    if (descriptor) Object.defineProperty(target, key, descriptor);
  }
  vi.restoreAllMocks();
});
beforeEach(() => {
  nav.search = '';
  nav.params = {};
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: {
    ...ownerMe.permissions,
    'chat.view': ALL,
    'chat.queue': ALL,
    'channel.view': ALL,
    'channel.connect': ALL,
    'customer.view': ALL,
  },
};
const viewerOnly = {
  ...owner,
  permissions: Object.fromEntries(
    Object.entries(owner.permissions).filter(([k]) => k !== 'channel.connect'),
  ),
};

const A1 = uid(41);
const A2 = uid(42);
const conv = (id: string, accountId: string, name: string) => ({
  id,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: accountId,
  threadType: 'user',
  customerId: null,
  name,
  avatarName: name,
  status: 'new',
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-06T02:41:00.000Z',
  lastMessagePreview: 'Chị ơi',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
});
const statusRows = [
  { channelAccountId: A1, branchId: uid(2), branchName: 'Cơ sở Q1', status: 'ok' },
  { channelAccountId: A2, branchId: uid(3), branchName: 'Cơ sở Q3', status: 'ok' },
];
const account = (id: string, displayName: string | null) => ({
  id,
  branchId: uid(2),
  createdAt: '2026-11-01T00:00:00.000Z',
  desiredState: 'running',
  displayName,
  kind: 'zalo_personal',
  lastConnectedAt: null,
  sessionState: 'connected',
  statusChangedAt: '2026-11-01T00:00:00.000Z',
  statusReason: null,
});

function show(accounts: Response | (() => Response), me: unknown = owner) {
  const calls = mockApi((c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/conversations')
      return json({ items: [conv(uid(60), A1, 'Chị Thu Hà')], nextCursor: null });
    if (c.path === '/conversations/counts') return json({ unassigned: 0 });
    if (c.path === '/channel-accounts/status')
      return json({ items: statusRows, nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
    if (c.path === '/channel-accounts')
      return typeof accounts === 'function' ? accounts() : accounts;
    return undefined;
  });
  renderScreen(
    <InboxLayout>
      <p>Chọn ở đây</p>
    </InboxLayout>,
  );
  return calls;
}

describe('S15-11c inbox channel label', () => {
  it('shows the Zalo account name on the row and as the filter options', async () => {
    show(
      json({
        items: [account(A1, 'Zalo Spa Hoa'), account(A2, 'Zalo Spa Lan')],
        nextCursor: null,
      }),
    );
    const link = await screen.findByRole('link', { name: /Chị Thu Hà/ });
    await waitFor(() => expect(link.textContent).toContain('Zalo Spa Hoa'));
    expect(link.textContent).not.toContain('Cơ sở Q1');
    const select = screen.getByRole('combobox', { name: 'Tài khoản Zalo' });
    const labels = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
    expect(labels).toEqual(['Tất cả tài khoản', 'Zalo Spa Hoa', 'Zalo Spa Lan']);
  });

  it('adds the branch in parentheses when two accounts share a name', async () => {
    show(json({ items: [account(A1, 'Zalo Spa'), account(A2, 'Zalo Spa')], nextCursor: null }));
    await screen.findByRole('link', { name: /Chị Thu Hà/ });
    await waitFor(() =>
      expect(
        Array.from(
          screen.getByRole('combobox', { name: 'Tài khoản Zalo' }).querySelectorAll('option'),
        ).map((o) => o.textContent),
      ).toEqual(['Tất cả tài khoản', 'Zalo Spa (Cơ sở Q1)', 'Zalo Spa (Cơ sở Q3)']),
    );
  });

  it('falls back to the branch name when the account list is refused', async () => {
    show(problem(403, 'PERMISSION_DENIED'));
    const link = await screen.findByRole('link', { name: /Chị Thu Hà/ });
    expect(link.textContent).toContain('Cơ sở Q1');
    const select = screen.getByRole('combobox', { name: 'Tài khoản Zalo' });
    const labels = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
    expect(labels).toEqual(['Tất cả tài khoản', 'Cơ sở Q1', 'Cơ sở Q3']);
  });

  it('does not request the account list without channel.connect and shows branch names', async () => {
    const calls = show(
      json({ items: [account(A1, 'Zalo Spa Hoa')], nextCursor: null }),
      viewerOnly,
    );
    const link = await screen.findByRole('link', { name: /Chị Thu Hà/ });
    expect(link.textContent).toContain('Cơ sở Q1');
    expect(calls.some((c) => c.path === '/channel-accounts')).toBe(false);
  });
});
