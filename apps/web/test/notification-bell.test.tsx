// @vitest-environment jsdom
// S3-17d: the in-app notification bell (US-INB-12; brainstorm §3.8; invariants 2 and 7). The
// realtime hub is a manual emitter, the API a scripted fetch, navigation an in-memory stand-in.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MouseEvent, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from '../components/app/notification-bell';
import { json, mockApi, problem, renderScreen, uid, type Call } from './helpers/api-harness';

const rt = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const state = {
    handlers: new Map<string, Set<Handler>>(),
    syncs: new Set<() => void>(),
    emit(event: string, payload: unknown = {}) {
      for (const handler of [...(state.handlers.get(event) ?? [])]) handler(payload);
    },
    sync() {
      for (const fire of [...state.syncs]) fire();
    },
  };
  return state;
});
vi.mock('@/lib/realtime/realtime-provider', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    useRealtimeEvent: (event: string, handler: (payload: unknown) => void) => {
      const latest = useRef(handler);
      useEffect(() => {
        latest.current = handler;
      });
      useEffect(() => {
        const set = rt.handlers.get(event) ?? new Set<(payload: unknown) => void>();
        rt.handlers.set(event, set);
        const run = (payload: unknown) => latest.current(payload);
        set.add(run);
        return () => void set.delete(run);
      }, [event]);
    },
    useRealtimeSync: (_events: readonly string[], onSync: () => void) => {
      const latest = useRef(onSync);
      useEffect(() => {
        latest.current = onSync;
      });
      useEffect(() => {
        const fire = () => latest.current();
        rt.syncs.add(fire);
        return () => void rt.syncs.delete(fire);
      }, []);
    },
    useRealtimeConnected: () => true,
  };
});

const nav = vi.hoisted(() => ({ go: vi.fn(), path: '/hop-chat' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.path,
  useRouter: () => ({ push: nav.go, replace: nav.go }),
}));
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    onClick,
    ...props
  }: {
    href: string;
    children: ReactNode;
    onClick?: (event: MouseEvent) => void;
    prefetch?: boolean;
  }) => {
    const { prefetch, ...rest } = props;
    void prefetch;
    return (
      <a
        href={href}
        {...rest}
        onClick={(event: MouseEvent) => {
          event.preventDefault();
          onClick?.(event);
          nav.go(href);
        }}
      >
        {children}
      </a>
    );
  },
}));

const CONV = uid(20);
const NOTE = uid(21);
const item = (
  n: number,
  kind: 'mention' | 'assigned' | 'queue' | 'sla',
  conversation: { id: string; name: string | null } | null,
  noteId: string | null = null,
  readAt: string | null = null,
) => ({ id: uid(n), kind, createdAt: '2026-11-12T01:00:00.000Z', readAt, conversation, noteId });

let unreadCount = 3;
let items = [
  item(10, 'assigned', { id: CONV, name: 'Lan Anh' }),
  item(11, 'mention', { id: CONV, name: 'Lan Anh' }, NOTE),
];
let listStatus = 200;
const routes = (call: Call) => {
  if (call.method === 'GET' && call.path === '/notifications') {
    return listStatus === 200
      ? json({ items, nextCursor: null, unreadCount })
      : problem(500, 'INTERNAL');
  }
  if (call.method === 'POST' && call.path === '/notifications/read')
    return json({ unreadCount: 1 });
  return undefined;
};
const gets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/notifications').length;

beforeEach(() => {
  unreadCount = 3;
  items = [
    item(10, 'assigned', { id: CONV, name: 'Lan Anh' }),
    item(11, 'mention', { id: CONV, name: 'Lan Anh' }, NOTE),
  ];
  listStatus = 200;
  nav.go.mockClear();
  rt.handlers.clear();
  rt.syncs.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NotificationBell', () => {
  it.each([
    [3, 'Thông báo, 3 chưa đọc', '3'],
    [100, 'Thông báo, 100 chưa đọc', '99+'],
  ])('unread %i: label and badge', async (count, label, badge) => {
    unreadCount = count;
    mockApi(routes);
    renderScreen(<NotificationBell />);
    const button = await screen.findByRole('button', { name: label });
    expect(within(button).getByText(badge)).toBeTruthy();
  });

  it('zero unread: plain label, no badge', async () => {
    unreadCount = 0;
    items = [];
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await waitFor(() => expect(gets(calls)).toBe(1));
    const button = await screen.findByRole('button', { name: 'Thông báo' });
    expect(button.textContent).toBe('');
  });

  it('opens the panel with the items; an assigned item marks itself read and opens the thread', async () => {
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: /Thông báo, 3/ }));
    const links = await screen.findAllByRole('link');
    expect(links).toHaveLength(2);
    expect(screen.getByText('Bạn được giao khách')).toBeTruthy();
    await userEvent.click(links[0]!);
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/notifications/read')?.body).toEqual({ ids: [uid(10)] }),
    );
    expect(nav.go).toHaveBeenCalledWith(`/hop-chat/${CONV}`);
  });

  it('a mention opens the note', async () => {
    mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: /Thông báo, 3/ }));
    const links = await screen.findAllByRole('link');
    await userEvent.click(links[1]!);
    expect(nav.go).toHaveBeenCalledWith(`/hop-chat/${CONV}?note=${NOTE}`);
  });

  it('a lost conversation is not a link and says why', async () => {
    items = [item(13, 'sla', null)];
    mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: /Thông báo, 3/ }));
    expect(await screen.findByText('Bạn không còn xem được hội thoại này.')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('"Đọc tất cả" sends { all: true }', async () => {
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: /Thông báo, 3/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Đọc tất cả' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/notifications/read')?.body).toEqual({ all: true }),
    );
  });

  it('notifications.changed reads the list again', async () => {
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await waitFor(() => expect(gets(calls)).toBe(1));
    rt.emit('notifications.changed');
    await waitFor(() => expect(gets(calls)).toBe(2));
  });

  it('a resync reads the list again', async () => {
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await waitFor(() => expect(gets(calls)).toBe(1));
    rt.sync();
    await waitFor(() => expect(gets(calls)).toBe(2));
  });

  it('Esc closes the panel and returns focus to the button', async () => {
    mockApi(routes);
    renderScreen(<NotificationBell />);
    const button = await screen.findByRole('button', { name: /Thông báo, 3/ });
    await userEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await userEvent.keyboard('{Escape}');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
  });

  it('empty list', async () => {
    unreadCount = 0;
    items = [];
    mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thông báo' }));
    expect(await screen.findByText('Chưa có thông báo nào.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đọc tất cả' })).toBeNull();
  });

  it('error with "Thử lại"', async () => {
    listStatus = 500;
    const calls = mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thông báo' }));
    expect(await screen.findByText('Không tải được thông báo.')).toBeTruthy();
    listStatus = 200;
    const before = gets(calls);
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(gets(calls)).toBeGreaterThan(before));
    expect(await screen.findAllByRole('link')).toHaveLength(2);
  });

  it('shows only the API conversation name: no message or note text', async () => {
    mockApi(routes);
    renderScreen(<NotificationBell />);
    await userEvent.click(await screen.findByRole('button', { name: /Thông báo, 3/ }));
    const panel = (await screen.findAllByRole('link'))[0]!.closest('ul') as HTMLElement;
    expect(panel.textContent).toContain('Lan Anh');
    expect(panel.textContent).not.toMatch(/ghi chú:|tin nhắn:/i);
    expect(document.body.innerHTML).not.toContain('"text"');
  });

  it('on a phone the bell is a link to /thong-bao', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('max-width: 760px'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    mockApi(routes);
    renderScreen(<NotificationBell />);
    const link = await screen.findByRole('link', { name: /Thông báo, 3/ });
    expect(link.getAttribute('href')).toBe('/thong-bao');
  });
});
