// @vitest-environment jsdom
// S3-17c; US-INB-14/15; brainstorm §3.1, §3.7; invariants 2, 7: the inbox filter row. The API is a
// scripted fetch (the harness catches any other fetch); the router is an in-memory query string.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import InboxLayout from '../app/(main)/(app)/hop-chat/layout';
import { json, mockApi, ownerMe, renderScreen, uid, type Call } from './helpers/api-harness';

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
    'customer.view': ALL,
  },
};
/** chat.view in its own scope only: no user.manage, no customer.view. */
const sale = {
  ...ownerMe,
  user: { ...ownerMe.user, id: uid(5), fullName: 'Sale' },
  isOwner: false,
  permissions: { 'chat.view': { all: false, branchIds: [], assigned: true, own: false } },
};
const UPDATED = '2026-11-01T00:00:00.000Z';
const TAG = uid(70);
const STAFF = uid(71);

const conv = (id: string, name: string) => ({
  id,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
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

function routes(me: unknown, items: unknown[] = [conv(uid(60), 'Chị Thu Hà')]) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/conversations') return json({ items, nextCursor: null });
    if (c.path === '/conversations/counts') return json({ unassigned: 0 });
    if (c.path === '/channel-accounts/status')
      return json({ items: [], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
    if (c.path === '/customer-tags')
      return json({
        items: [
          { id: TAG, name: 'VIP', color: 'rose', archived: false, updatedAt: UPDATED },
          { id: uid(72), name: 'Cũ', color: 'slate', archived: true, updatedAt: UPDATED },
        ],
      });
    if (c.path === '/users')
      return json({
        items: [
          { id: uid(1), fullName: 'Chủ Spa' },
          { id: STAFF, fullName: 'KTV Lan' },
        ],
        nextCursor: null,
        total: 2,
      });
    return undefined;
  };
}

const listCalls = (calls: Call[]) => calls.filter((c) => c.path === '/conversations');
const lastList = (calls: Call[]) => new URLSearchParams(listCalls(calls).at(-1)?.search ?? '');
const page = <p>Chọn ở đây</p>;
const show = (me: unknown, items?: unknown[]) => {
  const calls = mockApi(routes(me, items));
  renderScreen(<InboxLayout>{page}</InboxLayout>);
  return calls;
};
const KNOWN = new Set([
  '/me',
  '/conversations',
  '/conversations/counts',
  '/channel-accounts/status',
  '/customer-tags',
  '/users',
]);

describe('S3-17c inbox filter row', () => {
  it('"Chưa đọc" asks unread=true, writes unread=1 and shows the pressed state', async () => {
    const calls = show(owner);
    const button = await screen.findByRole('button', { name: 'Chưa đọc' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(button);
    await waitFor(() => expect(lastList(calls).get('unread')).toBe('true'));
    expect(nav.search).toBe('tab=all&unread=1');
    expect(screen.getByRole('button', { name: 'Chưa đọc' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Chưa đọc' }));
    // Turning the filter off returns to the already cached unfiltered list (no new request needed).
    await waitFor(() => expect(nav.search).toBe('tab=all'));
    expect(screen.getByRole('button', { name: 'Chưa đọc' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('"Quá hạn" asks sla=overdue and writes sla=overdue', async () => {
    const calls = show(owner);
    await userEvent.click(await screen.findByRole('button', { name: 'Quá hạn' }));
    await waitFor(() => expect(lastList(calls).get('sla')).toBe('overdue'));
    expect(nav.search).toBe('tab=all&sla=overdue');
  });

  it('"Tôi phụ trách" asks assigneeUserId = the caller', async () => {
    const calls = show(owner);
    const select = await screen.findByRole('combobox', { name: 'Người phụ trách' });
    await userEvent.selectOptions(select, 'Tôi phụ trách');
    await waitFor(() => expect(lastList(calls).get('assigneeUserId')).toBe(ownerMe.user.id));
    expect(nav.search).toBe(`tab=all&assignee=${ownerMe.user.id}`);
  });

  it('lists the active staff for user.manage, once, as {id, fullName} (the caller only once)', async () => {
    const calls = show(owner);
    const select = await screen.findByRole('combobox', { name: 'Người phụ trách' });
    await screen.findByRole('option', { name: 'KTV Lan' });
    expect([...(select as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      'Tất cả người phụ trách',
      'Tôi phụ trách',
      'KTV Lan',
    ]);
    const users = calls.filter((c) => c.path === '/users');
    expect(users).toHaveLength(1);
    const query = new URLSearchParams(users[0]?.search);
    expect(query.get('status')).toBe('active');
    expect(query.get('limit')).toBe('100');
    await userEvent.selectOptions(select, 'KTV Lan');
    await waitFor(() => expect(lastList(calls).get('assigneeUserId')).toBe(STAFF));
  });

  it('a tag asks tagId; archived tags are not offered', async () => {
    const calls = show(owner);
    const select = await screen.findByRole('combobox', { name: 'Nhãn' });
    await screen.findByRole('option', { name: 'VIP' });
    expect(screen.queryByRole('option', { name: 'Cũ' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Tất cả nhãn' })).toBeTruthy();
    await userEvent.selectOptions(select, 'VIP');
    await waitFor(() => expect(lastList(calls).get('tagId')).toBe(TAG));
    expect(nav.search).toBe(`tab=all&tag=${TAG}`);
  });

  it('without customer.view: no tag select and /customer-tags is never read', async () => {
    const calls = show(sale);
    await screen.findByRole('combobox', { name: 'Trạng thái' });
    expect(screen.queryByRole('combobox', { name: 'Nhãn' })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.some((c) => c.path === '/customer-tags')).toBe(false);
  });

  it('without user.manage: the assignee select has two options and /users is never read', async () => {
    const calls = show(sale);
    const select = await screen.findByRole('combobox', { name: 'Người phụ trách' });
    expect([...(select as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      'Tất cả người phụ trách',
      'Tôi phụ trách',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.some((c) => c.path === '/users')).toBe(false);
  });

  it('keeps the other filters when one changes and reads them back from the URL', async () => {
    nav.search = `tab=all&status=open&unread=1&assignee=${uid(1).toUpperCase()}`;
    const calls = show(owner);
    await waitFor(() => expect(listCalls(calls).length).toBeGreaterThan(0));
    const first = lastList(calls);
    expect(first.get('status')).toBe('open');
    expect(first.get('unread')).toBe('true');
    expect(first.get('assigneeUserId')).toBe(uid(1));
    await userEvent.click(await screen.findByRole('button', { name: 'Quá hạn' }));
    await waitFor(() =>
      expect(nav.search).toBe(`tab=all&status=open&unread=1&sla=overdue&assignee=${uid(1)}`),
    );
  });

  it('says so when a filter leaves nothing, and keeps the old sentence without a filter', async () => {
    show(owner, []);
    expect(await screen.findByText(/Chưa có hội thoại nào/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Chưa đọc' }));
    expect(
      await screen.findByText('Không có hội thoại phù hợp. Hãy thử thay đổi bộ lọc.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Chưa có hội thoại nào/)).toBeNull();
  });

  it('calls nothing but the scripted API', async () => {
    const calls = show(owner);
    await userEvent.click(await screen.findByRole('button', { name: 'Chưa đọc' }));
    await waitFor(() => expect(lastList(calls).get('unread')).toBe('true'));
    expect(calls.every((c) => KNOWN.has(c.path))).toBe(true);
  });
});
