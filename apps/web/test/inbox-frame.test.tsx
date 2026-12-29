// @vitest-environment jsdom
// S3-00c1: presentation contracts; the API and router remain scripted as in inbox-list.
import { cleanup, screen, within } from '@testing-library/react';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import InboxLayout from '../app/(main)/(app)/hop-chat/layout';
import { CONVERSATION_ROW_HEIGHT } from '../components/inbox/conversation-list';
import { InboxWelcome } from '../components/inbox/inbox-welcome';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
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
  },
};
const sale = {
  ...managerMe,
  permissions: {
    'chat.view': { all: false, branchIds: [], assigned: true, own: false },
    'chat.queue': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};

const conv = (id: string, name: string | null, over: Record<string, unknown> = {}) => ({
  id,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: null,
  name,
  avatarName: name,
  status: 'new',
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-06T02:41:00.000Z',
  lastMessagePreview: 'Chị ơi còn lịch chiều nay không ạ?',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
  ...over,
});
const statusItem = (n: number) => ({
  channelAccountId: uid(40 + n),
  branchId: uid(1 + n),
  branchName: `Cơ sở Q${n}`,
  status: 'ok',
});

function routes(
  me: unknown,
  options: {
    list?: (c: Call) => Response | Promise<Response>;
    items?: unknown[];
    unassigned?: number;
    status?: unknown[];
  } = {},
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/conversations')
      return options.list
        ? options.list(c)
        : json({ items: options.items ?? [conv(uid(60), 'Chị Thu Hà')], nextCursor: null });
    if (c.path === '/conversations/counts') return json({ unassigned: options.unassigned ?? 0 });
    if (c.path === '/channel-accounts/status')
      return json({
        items: options.status ?? [statusItem(1)],
        nextCursor: null,
        asOf: '2026-11-06T02:42:00.000Z',
      });
    return undefined;
  };
}

const frame = (
  <InboxLayout>
    <p>Thread content</p>
  </InboxLayout>
);
const list = () => screen.findByRole('list', { name: 'Danh sách hội thoại' });
const rowLink = (element: HTMLElement) => element.closest('a')!;

describe('Inbox frame presentation', () => {
  it('has one page heading without an unread total', async () => {
    mockApi(routes(owner));
    renderScreen(frame);
    await list();
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe('Inbox');
    expect(screen.getByText('Kết nối và chăm sóc')).toBeTruthy();
    expect(headings[0]?.parentElement?.textContent).not.toMatch(/chưa đọc/i);
  });

  it('keeps the forbidden screen without a heading or conversation request', async () => {
    const calls = mockApi(routes({ ...sale, permissions: {} }));
    renderScreen(frame);
    expect(await screen.findByText('403')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Inbox' })).toBeNull();
    expect(calls.filter((call) => call.path.startsWith('/conversations'))).toHaveLength(0);
  });

  it('prefixes only outbound previews while preserving the preview text node', async () => {
    mockApi(
      routes(owner, {
        items: [
          conv(uid(60), 'Chị Hà', {
            lastMessageDirection: 'outbound',
            lastMessagePreview: 'Dạ em chào chị',
          }),
          conv(uid(61), 'Chị Lan', { lastMessagePreview: 'Chào em' }),
          conv(uid(62), 'Chị Mai', { lastMessageDirection: 'outbound', lastMessagePreview: null }),
        ],
      }),
    );
    renderScreen(frame);
    const rows = within(await list());
    const outbound = rowLink(rows.getByText('Chị Hà'));
    expect(within(outbound).getByText('Bạn:')).toBeTruthy();
    expect(within(outbound).getByText('Dạ em chào chị')).toBeTruthy();
    const inbound = rowLink(rows.getByText('Chị Lan'));
    expect(within(inbound).getByText('Chào em')).toBeTruthy();
    expect(within(inbound).queryByText('Bạn:')).toBeNull();
    const noPreview = rowLink(rows.getByText('Chị Mai'));
    expect(within(noPreview).getByText('—')).toBeTruthy();
    expect(within(noPreview).queryByText('Bạn:')).toBeNull();
  });

  it('keeps avatars decorative and masked phone names out of initials', async () => {
    mockApi(routes(owner, { items: [conv(uid(60), '0912 xxx 678', { unreadCount: 2 })] }));
    renderScreen(frame);
    const link = rowLink(within(await list()).getByText('0912 xxx 678'));
    const images = within(link).queryAllByRole('img');
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute('aria-label')).toBe('2 tin chưa đọc');
    expect(within(link).queryByText('X6')).toBeNull();
    expect(link.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(link.querySelector('a')).toBeNull();
  });

  it('shows four text badges without status glyphs and highlights only the active row', async () => {
    nav.params = { id: uid(60) };
    const statuses = ['new', 'open', 'waiting', 'done'] as const;
    mockApi(
      routes(owner, {
        items: statuses.map((status, index) => conv(uid(60 + index), `Khách ${index}`, { status })),
      }),
    );
    renderScreen(frame);
    const element = await list();
    ['Mới', 'Đang xử lý', 'Chờ khách', 'Xong'].forEach((label, index) => {
      const link = rowLink(within(element).getByText(`Khách ${index}`));
      expect(within(link).getAllByText(label)).toHaveLength(1);
      expect(link.className.split(' ').includes('bg-brand-soft')).toBe(index === 0);
      expect(link.getAttribute('aria-current')).toBe(index === 0 ? 'page' : null);
    });
    expect(element.textContent).not.toMatch(/[○●◐✓]/);
  });

  it.each([
    ['', 'Chưa có hội thoại nào. Tin khách nhắn vào Zalo của cơ sở sẽ hiện ở đây.'],
    ['tab=unassigned', 'Không có khách nào đang chờ phân công.'],
  ])('keeps the empty description for %s', async (search, description) => {
    nav.search = search;
    mockApi(routes(owner, { items: [] }));
    renderScreen(frame);
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Một khoảng lặng nhỏ' }),
    ).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    if (search) expect(screen.getByRole('tab', { name: 'Chưa gán' })).toBeTruthy();
  });

  it('welcomes without a fabricated conversation count', () => {
    const { container } = renderScreen(<InboxWelcome />);
    expect(
      screen.getByRole('heading', { level: 2, name: 'Mỗi lời hỏi thăm đều có ý nghĩa.' }),
    ).toBeTruthy();
    expect(screen.getByText('Chọn một hội thoại để bắt đầu chăm sóc khách hàng.')).toBeTruthy();
    expect(container.textContent).not.toMatch(/\d/);
  });

  it('reserves enough height for three readable lines and padding', () => {
    expect(CONVERSATION_ROW_HEIGHT).toBeGreaterThanOrEqual(88);
  });
});
