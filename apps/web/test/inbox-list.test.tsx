// @vitest-environment jsdom
// S2-17b: the inbox route and its list column (tabs by permission, filters, unread, the virtual
// list). The API is a scripted fetch; the router is an in-memory query string, so a tab click
// re-renders the list with the new `?tab=` as Next would.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import InboxLayout from '../app/(main)/(app)/hop-chat/layout';
import { CONVERSATION_ROW_HEIGHT } from '../components/inbox/conversation-list';
import {
  json,
  managerMe,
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
const ROW = CONVERSATION_ROW_HEIGHT;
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

const listCalls = (calls: Call[]) => calls.filter((c) => c.path === '/conversations');
const queryOf = (c: Call | undefined) => new URLSearchParams(c?.search ?? '');
const conversationList = () => screen.findByRole('list', { name: 'Danh sách hội thoại' });
const page = <p>Chọn ở đây</p>;

describe('Hộp chat list', () => {
  it('shows a sale "Của tôi" and "Chưa gán (3)" and asks for queue=exclude', async () => {
    const calls = mockApi(routes(sale, { unassigned: 3 }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const mine = await screen.findByRole('tab', { name: 'Của tôi' });
    expect(mine.getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('tab', { name: 'Chưa gán (3)' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Tất cả' })).toBeNull();
    await conversationList();
    const first = queryOf(listCalls(calls)[0]);
    expect(first.get('queue')).toBe('exclude');
    expect(first.get('limit')).toBe('30');
  });

  it('asks for queue=unassigned after a click on the second tab', async () => {
    const calls = mockApi(routes(sale, { unassigned: 3 }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    await conversationList();
    await userEvent.click(await screen.findByRole('tab', { name: 'Chưa gán (3)' }));
    await waitFor(() =>
      expect(listCalls(calls).some((c) => queryOf(c).get('queue') === 'unassigned')).toBe(true),
    );
    expect(screen.getByRole('tab', { name: 'Chưa gán (3)' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('shows the owner "Tất cả" and asks without queue', async () => {
    const calls = mockApi(routes(owner));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(await screen.findByRole('tab', { name: 'Tất cả' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Chưa gán' })).toBeTruthy();
    await conversationList();
    expect(queryOf(listCalls(calls)[0]).has('queue')).toBe(false);
    expect(screen.getByText('Chọn ở đây')).toBeTruthy();
  });

  it('draws a row: names as returned, the group mark, the cap, the status as text', async () => {
    mockApi(
      routes(owner, {
        items: [
          conv(uid(60), '0912 xxx 678', { unreadCount: 100, status: 'waiting' }),
          conv(uid(61), 'Khách VIP', { threadType: 'group', lastMessagePreview: null }),
          conv(uid(62), null, { unreadCount: 2 }),
        ],
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = within(await conversationList());
    expect(list.getByText('0912 xxx 678')).toBeTruthy();
    expect(list.getByRole('img', { name: '99+ tin chưa đọc' }).textContent).toBe('99+');
    expect(list.getByRole('img', { name: '2 tin chưa đọc' })).toBeTruthy();
    expect(list.getByText('Chờ khách')).toBeTruthy();
    expect(list.getByText('(Nhóm)')).toBeTruthy();
    expect(list.getByText('Khách VIP')).toBeTruthy();
    expect(list.getByText('Khách Zalo')).toBeTruthy();
    const links = list.getAllByRole('link');
    expect(links[0]?.getAttribute('href')).toBe(`/hop-chat/${uid(60)}?tab=all`);
  });

  it('labels unnamed groups neutrally and keeps named groups and 1-1 fallbacks', async () => {
    mockApi(
      routes(owner, {
        items: [
          conv(uid(61), null, { threadType: 'group' }),
          conv(uid(62), 'Nhóm Spa', { threadType: 'group' }),
          conv(uid(63), null),
        ],
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = within(await conversationList());
    expect(list.getByText('Nhóm chat')).toBeTruthy();
    expect(list.getByText('Nhóm Spa')).toBeTruthy();
    expect(list.getAllByText('Khách Zalo')).toHaveLength(1);
  });

  it('marks the open conversation as current', async () => {
    nav.params = { id: uid(61) };
    mockApi(routes(owner, { items: [conv(uid(60), 'A'), conv(uid(61), 'B')] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = within(await conversationList());
    const [a, b] = list.getAllByRole('link');
    expect(a?.getAttribute('aria-current')).toBeNull();
    expect(b?.getAttribute('aria-current')).toBe('page');
  });

  it('passes the status and account filters from the query string', async () => {
    nav.search = `status=waiting&account=${uid(41)}`;
    const calls = mockApi(routes(owner, { status: [statusItem(1), statusItem(2)] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    await conversationList();
    const first = queryOf(listCalls(calls)[0]);
    expect(first.get('status')).toBe('waiting');
    expect(first.get('channelAccountId')).toBe(uid(41));
    const account = await screen.findByRole('combobox', { name: 'Tài khoản Zalo' });
    expect((account as HTMLSelectElement).value).toBe(uid(41));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'done');
    await waitFor(() => expect(nav.search).toBe(`tab=all&status=done&account=${uid(41)}`));
  });

  it('shows no account filter with a single Zalo account', async () => {
    mockApi(routes(owner));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    await conversationList();
    expect(screen.getByRole('combobox', { name: 'Trạng thái' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Tài khoản Zalo' })).toBeNull();
  });

  it('says the list is empty, with "Kết nối Zalo" for an owner without an account', async () => {
    mockApi(routes(owner, { items: [], status: [] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(
      await screen.findByText(
        'Chưa có hội thoại nào. Tin khách nhắn vào Zalo của cơ sở sẽ hiện ở đây.',
      ),
    ).toBeTruthy();
    const link = await screen.findByRole('link', { name: 'Kết nối Zalo' });
    expect(link.getAttribute('href')).toBe('/cai-dat/kenh-zalo');
  });

  it('has its own sentence for an empty "Chưa gán" tab', async () => {
    nav.search = 'tab=unassigned';
    mockApi(routes(sale, { items: [] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(await screen.findByText('Không có khách nào đang chờ phân công.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Kết nối Zalo' })).toBeNull();
  });

  it('shows skeleton rows while loading', async () => {
    mockApi(routes(owner, { list: () => new Promise<Response>(() => undefined) }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const loading = await screen.findByRole('list', { name: 'Đang tải danh sách hội thoại' });
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(within(loading).getAllByRole('listitem')).toHaveLength(6);
  });

  it('offers a retry when the list fails, and the retry asks again', async () => {
    let fail = true;
    const calls = mockApi(
      routes(owner, {
        list: () =>
          fail
            ? problem(500, 'INTERNAL')
            : json({ items: [conv(uid(60), 'Chị Thu Hà')], nextCursor: null }),
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    expect(listCalls(calls)).toHaveLength(2);
  });

  // S3-17c; US-INB-14/15; brainstorm §3.7; invariant 7: the overdue badge, minutes from the server's
  // `awaitingReplySince`; no text of any message is involved.
  it('marks an overdue row "Quá hạn trả lời · 22 ph"; done rows and groups get no badge', async () => {
    const since = new Date(Date.now() - 22 * 60_000 - 5_000).toISOString();
    const overdue = { slaOverdue: true, awaitingReplySince: since };
    mockApi(
      routes(owner, {
        items: [
          conv(uid(60), 'Quá hạn', overdue),
          conv(uid(61), 'Đã xong', { ...overdue, status: 'done' }),
          conv(uid(62), 'Nhóm', { ...overdue, threadType: 'group' }),
          conv(uid(63), 'Bình thường'),
        ],
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = within(await conversationList());
    expect(list.getAllByText('Quá hạn trả lời · 22 ph')).toHaveLength(1);
    const row = (name: string) => list.getByText(name).closest('a') as HTMLElement;
    expect(within(row('Quá hạn')).getByText('Quá hạn trả lời · 22 ph')).toBeTruthy();
    for (const name of ['Đã xong', 'Nhóm', 'Bình thường']) {
      expect(within(row(name)).queryByText(/Quá hạn trả lời/)).toBeNull();
    }
  });

  it('shows the 403 page when the API refuses the list', async () => {
    mockApi(routes(owner, { list: () => problem(403, 'PERMISSION_DENIED') }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
  });

  it('shows the 403 page without chat.view and asks nothing about conversations', async () => {
    const calls = mockApi(routes(managerMe));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
    expect(calls.some((c) => c.path.startsWith('/conversations'))).toBe(false);
    expect(calls.some((c) => c.path.startsWith('/channel-accounts'))).toBe(false);
    expect(screen.queryByText('Chọn ở đây')).toBeNull();
  });
});

describe('Hộp chat list avatars', () => {
  const URL1 = 'https://files.example/u1.jpg?sig=1';
  const imgsOf = async () => Array.from((await conversationList()).querySelectorAll('img'));

  it('shows the signed image for a 1-1 row and a group row', async () => {
    mockApi(
      routes(owner, {
        items: [
          conv(uid(60), 'Chị Thu Hà', { avatarUrl: URL1 }),
          conv(uid(61), 'Nhóm VIP', { threadType: 'group', avatarUrl: URL1 }),
        ],
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const imgs = await imgsOf();
    expect(imgs).toHaveLength(2);
    expect(imgs.every((i) => i.getAttribute('src') === URL1)).toBe(true);
  });

  it('keeps the fallback without an image when avatarUrl is null (no digit initials)', async () => {
    mockApi(
      routes(owner, {
        items: [conv(uid(60), '090 *** 123'), conv(uid(61), 'Nhóm VIP', { threadType: 'group' })],
      }),
    );
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = await conversationList();
    expect(await imgsOf()).toHaveLength(0);
    expect(list.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
  });

  // S35-01c: the label carries the customer code (a digit); initials come from avatarName.
  it('keeps the name initials on a row labelled with the customer code', async () => {
    mockApi(routes(owner, { items: [conv(uid(60), 'KH1 - Lan Anh', { avatarName: 'Lan Anh' })] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const list = within(await conversationList());
    expect(list.getByText('KH1 - Lan Anh')).toBeTruthy();
    expect(list.getByText('LA')).toBeTruthy();
  });

  it('falls back to the icon when the image fails to load', async () => {
    mockApi(routes(owner, { items: [conv(uid(60), 'Chị Thu Hà', { avatarUrl: URL1 })] }));
    renderScreen(<InboxLayout>{page}</InboxLayout>);
    const [img] = await imgsOf();
    expect(img).toBeTruthy();
    fireEvent.error(img as HTMLImageElement);
    await waitFor(() => expect(document.querySelector('img')).toBeNull());
  });
});

describe('Hộp chat virtual list', () => {
  const TOTAL = 1000;
  const PAGE = 30;
  const LAST_CURSOR = 'cursor-after-1000';
  const seeded = () => {
    const rows = Array.from({ length: TOTAL }, (_, i) =>
      conv(uid(1000 + i), `Khách ${i + 1}`, {
        lastMessageAt: new Date(Date.UTC(2026, 10, 6, 2, 0, 0) - i * 60_000).toISOString(),
      }),
    );
    const pages = Array.from({ length: Math.ceil(TOTAL / PAGE) }, (_, p) => ({
      items: rows.slice(p * PAGE, (p + 1) * PAGE),
      nextCursor: (p + 1) * PAGE >= TOTAL ? LAST_CURSOR : `cursor-${p + 1}`,
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Seed after the first (empty) load: signing in clears the cache, so an earlier seed is wiped.
    const seed = () =>
      act(() => {
        client.setQueryData(['inbox', 'list', { tab: 'all' }], {
          pages,
          pageParams: [undefined, ...pages.slice(0, -1).map((p) => p.nextCursor)],
        });
      });
    return { client, seed, pages: pages.length };
  };
  const rowLinks = () => document.querySelectorAll('a[href^="/hop-chat/"]').length;
  const scrollTo = async (top: number) => {
    const scroller = (await conversationList()).parentElement as HTMLElement;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      writable: true,
      value: top,
    });
    fireEvent.scroll(scroller);
  };

  it('keeps only a window of the 1.000 loaded conversations in the DOM', async () => {
    const { client, seed, pages } = seeded();
    expect(pages).toBe(34);
    mockApi(routes(owner, { list: () => json({ items: [], nextCursor: null }) }));
    renderScreen(<InboxLayout>{page}</InboxLayout>, client);
    await screen.findByText(/Chưa có hội thoại nào/);
    await seed();
    expect(await screen.findByText('Khách 1')).toBeTruthy();
    expect(rowLinks()).toBeGreaterThanOrEqual(1);
    expect(rowLinks()).toBeLessThanOrEqual(60);

    await scrollTo(499 * ROW);
    expect(await screen.findByText('Khách 500')).toBeTruthy();
    expect(screen.queryByText('Khách 1')).toBeNull();
    expect(rowLinks()).toBeGreaterThanOrEqual(1);
    expect(rowLinks()).toBeLessThanOrEqual(60);
  });

  it('reads the next page when scrolled near the end', async () => {
    const { client, seed } = seeded();
    const calls = mockApi(routes(owner, { list: () => json({ items: [], nextCursor: null }) }));
    renderScreen(<InboxLayout>{page}</InboxLayout>, client);
    await screen.findByText(/Chưa có hội thoại nào/);
    await seed();
    expect(await screen.findByText('Khách 1')).toBeTruthy();
    expect(listCalls(calls)).toHaveLength(1); // only the first (empty) load, nothing else before the scroll

    await scrollTo(TOTAL * ROW - VIEWPORT);
    expect(await screen.findByText(`Khách ${TOTAL}`)).toBeTruthy();
    await waitFor(() =>
      expect(listCalls(calls).some((c) => queryOf(c).get('cursor') === LAST_CURSOR)).toBe(true),
    );
  });

  it('stops after a failed next page and offers one retry at the end of the list', async () => {
    const BROKEN = 'cursor-broken';
    const rows = Array.from({ length: 60 }, (_, i) => conv(uid(1000 + i), `Khách ${i + 1}`));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = mockApi(
      routes(owner, {
        list: (c) =>
          queryOf(c).has('cursor')
            ? problem(500, 'INTERNAL')
            : json({ items: [], nextCursor: null }),
      }),
    );
    const cursorCalls = () => listCalls(calls).filter((c) => queryOf(c).get('cursor') === BROKEN);
    renderScreen(<InboxLayout>{page}</InboxLayout>, client);
    await screen.findByText(/Chưa có hội thoại nào/);
    await act(() => {
      client.setQueryData(['inbox', 'list', { tab: 'all' }], {
        pages: [
          { items: rows.slice(0, 30), nextCursor: 'cursor-1' },
          { items: rows.slice(30), nextCursor: BROKEN },
        ],
        pageParams: [undefined, 'cursor-1'],
      });
    });
    expect(await screen.findByText('Khách 1')).toBeTruthy();

    await scrollTo(60 * ROW - VIEWPORT);
    expect(await screen.findByText('Không tải thêm được.')).toBeTruthy();
    // Give a loop time to show itself: still the one call.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cursorCalls()).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(cursorCalls()).toHaveLength(2));
    expect(await screen.findByText('Không tải thêm được.')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cursorCalls()).toHaveLength(2);
  });
});
