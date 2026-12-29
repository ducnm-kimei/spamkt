// @vitest-environment jsdom
// S2-17e: the inbox's realtime (US-INB-07, US-CH-07; brainstorm D12, D13, D14). The realtime hub is
// replaced by a manual emitter (no socket), the API is a scripted fetch, the router is in memory.
// The first test is the component-level stand-in for the e2e moved to S2-19 (D13).
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useParams } from 'next/navigation';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import InboxLayout from '../app/(main)/(app)/hop-chat/layout';
import { ConversationView } from '../components/inbox/conversation-view';
import { InboxAlerts } from '../components/inbox/inbox-alerts';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

// ---- the realtime hub: a manual emitter ----
const rt = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const state = {
    handlers: new Map<string, Set<Handler>>(),
    syncs: new Set<{ events: string[]; fire: () => void }>(),
    watchers: new Set<() => void>(),
    connected: true,
    emit(event: string, payload: unknown) {
      for (const handler of [...(state.handlers.get(event) ?? [])]) handler(payload);
      for (const sync of [...state.syncs]) if (sync.events.includes(event)) sync.fire();
    },
    /** A connect or `realtime.resync`. */
    sync() {
      for (const sync of [...state.syncs]) sync.fire();
    },
    setConnected(value: boolean) {
      state.connected = value;
      for (const watcher of [...state.watchers]) watcher();
    },
  };
  return state;
});
vi.mock('@/lib/realtime/realtime-provider', async () => {
  const { useEffect, useRef, useSyncExternalStore } = await import('react');
  const watch = (watcher: () => void) => {
    rt.watchers.add(watcher);
    return () => void rt.watchers.delete(watcher);
  };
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
    useRealtimeSync: (events: readonly string[], onSync: () => void) => {
      const latest = useRef(onSync);
      useEffect(() => {
        latest.current = onSync;
      });
      const key = events.join(' ');
      useEffect(() => {
        const entry = { events: key.split(' ').filter(Boolean), fire: () => latest.current() };
        rt.syncs.add(entry);
        return () => void rt.syncs.delete(entry);
      }, [key]);
    },
    useRealtimePresence: () => undefined,
    useRealtimeConnected: () =>
      useSyncExternalStore(
        watch,
        () => rt.connected,
        () => true,
      ),
  };
});

// ---- the router: an in-memory path and query string ----
const nav = vi.hoisted(() => {
  const state = {
    search: '',
    params: {} as Record<string, string>,
    listeners: new Set<() => void>(),
    go(href: string) {
      const url = new URL(href, 'http://spa.localhost');
      state.search = url.search.slice(1);
      const id = /^\/hop-chat\/([^/]+)$/.exec(url.pathname)?.[1];
      state.params = id ? { id } : {};
      for (const listener of [...state.listeners]) listener();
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
    useParams: () => useSyncExternalStore(subscribe, () => nav.params),
    useRouter: () => ({ replace: nav.go, push: nav.go }),
  };
});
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

// ---- layout stubs for the two virtual lists (same as inbox-composer.test.tsx) ----
const VIEWPORT = 5000;
const ROW = 40;
const heightOf = (el: Element) => (el.hasAttribute('data-index') ? ROW : VIEWPORT);
const saved = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
  scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
  scrollTo: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo'),
};
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return heightOf(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 320,
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get: () => VIEWPORT,
  });
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      const inner = this.firstElementChild;
      return inner instanceof HTMLElement ? Number.parseFloat(inner.style.height) || 0 : 0;
    },
  });
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value(this: Element, options?: ScrollToOptions) {
      const top = typeof options === 'object' ? (options.top ?? 0) : 0;
      Object.defineProperty(this, 'scrollTop', { configurable: true, writable: true, value: top });
      setTimeout(() => this.dispatchEvent(new Event('scroll')), 0);
    },
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const height = heightOf(this);
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: height,
      right: 320,
      width: 320,
      height,
      toJSON: () => ({}),
    };
  });
});
afterAll(() => {
  for (const [key, descriptor] of Object.entries(saved)) {
    const target = key.startsWith('offset') ? HTMLElement.prototype : Element.prototype;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as unknown as Record<string, unknown>)[key];
  }
  vi.restoreAllMocks();
});

// ---- fixtures ----
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: {
    ...ownerMe.permissions,
    'chat.view': ALL,
    'chat.queue': ALL,
    'chat.send': ALL,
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
const A = uid(60);
const B = uid(61);
const ACCOUNT = uid(40);
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 2, minute)).toISOString();
/** Ids beyond uid()'s two digits, for the 1.000-row cache. */
const bigId = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const conv = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: ACCOUNT,
  threadType: 'user',
  customerId: null,
  name,
  avatarName: name,
  status: 'open',
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: at(41),
  lastMessagePreview: 'Chị ơi',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
  ...over,
});
const detailOf = (id: string) => ({
  ...conv(id, 'Chị Thu Hà'),
  statusAt: at(30),
  canSend: true,
  channelAccount: { id: ACCOUNT, displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: null,
});
const msg = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  sentAt: at(n),
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
  text: `Tin ${n}`,
  recalled: false,
  sendStatus: null,
  sendError: null,
  externalMessageId: null,
  sentBy: null,
  senderName: null,
  attachments: [],
  ...over,
});
const staff = (n: number, over: Record<string, unknown> = {}) =>
  msg(n, {
    direction: 'outbound',
    origin: 'staff',
    sendStatus: 'sent',
    externalMessageId: uid(n + 20),
    sentBy: { id: uid(1), name: 'Chủ Spa' },
    ...over,
  });
const statusRow = (n: number, branchName: string, status: 'ok' | 'degraded') => ({
  channelAccountId: uid(40 + n),
  branchId: uid(2 + n),
  branchName,
  status,
});
const received = (conversationId: string, over: Record<string, unknown> = {}) => ({
  conversationId,
  messageId: uid(80),
  sentAt: at(50),
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
  ...over,
});

/** What the scripted API answers; tests change it between steps. */
const server = {
  me: owner as unknown,
  /** API order: newest first. */
  list: [] as unknown[],
  /** Oldest first, as on screen. */
  messages: [] as unknown[],
  notes: [] as unknown[],
  status: [] as unknown[],
  send: undefined as undefined | ((c: Call) => Response | Promise<Response>),
};
function routes(c: Call): Response | Promise<Response> | undefined {
  if (c.path === '/me') return json(server.me);
  if (c.path === '/conversations') return json({ items: server.list, nextCursor: null });
  if (c.path === '/conversations/counts') return json({ unassigned: 0 });
  if (c.path === '/channel-accounts/status')
    return json({ items: server.status, nextCursor: null, asOf: at(59) });
  const match = /^\/conversations\/([^/]+)(\/[a-z]+)?$/.exec(c.path);
  if (!match) return undefined;
  const [, id = '', tail] = match;
  if (tail === undefined) return json(detailOf(id));
  if (tail === '/messages' && c.method === 'POST') {
    return (
      server.send?.(c) ??
      json(
        staff(51, {
          sendStatus: 'queued',
          text: c.body.text,
          externalMessageId: c.body.externalMessageId,
        }),
        202,
      )
    );
  }
  if (tail === '/messages')
    return json({ items: [...server.messages].reverse(), nextCursor: null });
  // S3-17e: no internal notes unless a test says so.
  if (tail === '/notes') return json({ items: server.notes, nextCursor: null });
  if (tail === '/read' && c.method === 'POST')
    return json({ conversationId: id, lastReadAt: at(59), unreadCount: 0 });
  return undefined;
}

const listCalls = (calls: Call[]) => calls.filter((c) => c.path === '/conversations');
const countCalls = (calls: Call[]) => calls.filter((c) => c.path === '/conversations/counts');
const statusCalls = (calls: Call[]) => calls.filter((c) => c.path === '/channel-accounts/status');
const pageReads = (calls: Call[], id: string) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/conversations/${id}/messages`);
const detailReads = (calls: Call[], id: string) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/conversations/${id}`);
const readCalls = (calls: Call[], id: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${id}/read`);
const cursorOf = (c: Call | undefined) => new URLSearchParams(c?.search).get('cursor');

const LIST_KEY = ['inbox', 'list', { tab: 'all' }];
interface Cached {
  pages: { items: { id: string }[]; nextCursor: string | null }[];
  pageParams: unknown[];
}
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settle = (ms = 400) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const rowLinks = () => [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/hop-chat/"]')];
const rowIds = () =>
  rowLinks().map((a) => (a.getAttribute('href') ?? '').split('?')[0]?.slice('/hop-chat/'.length));
const rowOf = (id: string) => {
  const row = rowLinks().find((a) => a.getAttribute('href')?.startsWith(`/hop-chat/${id}?`));
  if (!row) throw new Error(`no row ${id}`);
  return row;
};
const messageLog = async () => within(await screen.findByRole('log', { name: 'Tin nhắn' }));

/** The /hop-chat/[id] page as Next would render it inside the layout (useParams: the mock). */
function Pane() {
  const { id } = useParams();
  return typeof id === 'string' ? <ConversationView id={id} /> : <p>Chọn ở đây</p>;
}
const renderInbox = (client = newClient()) => {
  renderScreen(
    <InboxLayout>
      <Pane />
    </InboxLayout>,
    client,
  );
  return { client };
};

beforeEach(() => {
  nav.search = '';
  nav.params = {};
  rt.connected = true;
  server.me = owner;
  server.list = [];
  server.messages = [];
  server.notes = [];
  server.status = [];
  server.send = undefined;
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Inbox realtime: a message in, a reply out (stand-in for the S2-19 e2e, D13)', () => {
  it('moves the row up on message.received, then shows "Đã gửi" from the status event alone', async () => {
    server.list = [
      conv(B, 'Anh Minh', { lastMessageAt: at(42), lastMessagePreview: 'Cảm ơn em' }),
      conv(A, 'Chị Thu Hà'),
    ];
    const calls = mockApi(routes);
    const { client } = renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    expect(rowIds()).toEqual([B, A]);

    server.list = [
      conv(A, 'Chị Thu Hà', {
        lastMessageAt: at(50),
        lastMessagePreview: 'Còn lịch 15h không em?',
        unreadCount: 1,
      }),
      conv(B, 'Anh Minh', { lastMessageAt: at(42), lastMessagePreview: 'Cảm ơn em' }),
    ];
    server.messages = [msg(41, { text: 'Chị ơi' }), msg(50, { text: 'Còn lịch 15h không em?' })];
    act(() => rt.emit('message.received', received(A)));
    expect(await within(rowOf(A)).findByText('Còn lịch 15h không em?')).toBeTruthy();
    expect(rowIds()).toEqual([A, B]);
    expect(within(rowOf(A)).getByLabelText('1 tin chưa đọc').textContent).toBe('1');

    // Open A and reply; the POST is held so the temporary bubble shows first.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.send = async (c) => {
      await gate;
      return json(
        staff(51, {
          sendStatus: 'queued',
          text: c.body.text,
          externalMessageId: c.body.externalMessageId,
        }),
        202,
      );
    };
    await userEvent.click(rowOf(A));
    const box = await screen.findByRole('textbox', { name: 'Nhập tin nhắn' });
    const log = await messageLog();
    expect(await log.findByText('Còn lịch 15h không em?')).toBeTruthy();
    await userEvent.type(box, 'Dạ còn ạ{Enter}');
    expect(await log.findByText('Dạ còn ạ')).toBeTruthy();
    expect(log.getByText('Đang gửi')).toBeTruthy();

    await act(async () => release());
    await waitFor(() => {
      const cached = client.getQueryData<Cached>(['inbox', 'messages', A]);
      expect(cached?.pages.some((p) => p.items.some((m) => m.id === uid(51)))).toBe(true);
    });
    const readsBefore = pageReads(calls, A).length;
    act(() =>
      rt.emit('message.status_changed', {
        conversationId: A,
        messageId: uid(51),
        sentAt: at(51),
        status: 'sent',
        error: null,
      }),
    );
    expect(await log.findByText('Đã gửi')).toBeTruthy();
    expect(log.queryByText('Đang gửi')).toBeNull();
    expect(log.getAllByText('Dạ còn ạ')).toHaveLength(1);
    await settle();
    expect(pageReads(calls, A)).toHaveLength(readsBefore);
  });
});

describe('Inbox realtime: reloads without refetching whole lists', () => {
  it('coalesces three message.received into one first-page read, even with 1.000 rows loaded', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) =>
      conv(bigId(i + 1), `Khách ${i + 1}`, {
        lastMessageAt: new Date(Date.UTC(2026, 10, 2, 2, 0) - i * 60_000).toISOString(),
      }),
    );
    const pages = Array.from({ length: 34 }, (_, p) => ({
      items: rows.slice(p * 30, (p + 1) * 30),
      nextCursor: p === 33 ? null : `cursor-${p + 1}`,
    }));
    server.list = [];
    const calls = mockApi(routes);
    const { client } = renderInbox();
    await screen.findByText(/Chưa có hội thoại nào/);
    // Seeded after signing in (which clears the cache).
    act(() => {
      client.setQueryData(LIST_KEY, {
        pages,
        pageParams: [undefined, ...pages.slice(0, -1).map((p) => p.nextCursor)],
      });
    });
    expect(await screen.findByText('Khách 1')).toBeTruthy();
    server.list = pages[0]?.items ?? [];
    const before = listCalls(calls).length;

    act(() => {
      rt.emit('message.received', received(bigId(1)));
      rt.emit('message.received', received(bigId(2), { messageId: uid(81) }));
      rt.emit('message.received', received(bigId(3), { messageId: uid(82) }));
    });
    await waitFor(() => expect(listCalls(calls)).toHaveLength(before + 1));
    await settle();
    expect(listCalls(calls)).toHaveLength(before + 1);
    expect(cursorOf(listCalls(calls).at(-1))).toBeNull();
    // Still every loaded page, no row lost.
    const cached = client.getQueryData<Cached>(LIST_KEY);
    expect(cached?.pages).toHaveLength(34);
    expect(cached?.pages.flatMap((p) => p.items)).toHaveLength(1000);
  });

  it('reads the open conversation’s newest page and marks it read; another conversation neither', async () => {
    server.list = [conv(A, 'Chị Thu Hà'), conv(B, 'Anh Minh', { lastMessageAt: at(40) })];
    server.messages = [staff(40)];
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    renderInbox();
    const log = await messageLog();
    expect(await log.findByText('Tin 40')).toBeTruthy();
    await settle(100);
    const reads = pageReads(calls, A).length;
    expect(readCalls(calls, A)).toHaveLength(0);

    server.messages = [staff(40), msg(50, { text: 'Chị tới sớm 10 phút nhé' })];
    act(() => rt.emit('message.received', received(A)));
    expect(await log.findByText('Chị tới sớm 10 phút nhé')).toBeTruthy();
    await waitFor(() => expect(readCalls(calls, A)).toHaveLength(1));
    expect(pageReads(calls, A)).toHaveLength(reads + 1);
    expect(cursorOf(pageReads(calls, A).at(-1))).toBeNull();

    const listBefore = listCalls(calls).length;
    act(() => rt.emit('message.received', received(B, { messageId: uid(83) })));
    await waitFor(() => expect(listCalls(calls).length).toBeGreaterThan(listBefore));
    await settle();
    expect(pageReads(calls, A)).toHaveLength(reads + 1);
    expect(pageReads(calls, B)).toHaveLength(0);
    expect(readCalls(calls, A)).toHaveLength(1);
    expect(readCalls(calls, B)).toHaveLength(0);
  });

  // S3-17e; US-INB-11: a note event reads the open thread's newest note page (coalesced), only there.
  it('reads the open conversation’s newest note page on note.created and note.deleted', async () => {
    server.list = [conv(A, 'Chị Thu Hà'), conv(B, 'Anh Minh', { lastMessageAt: at(40) })];
    server.messages = [staff(40)];
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    renderInbox();
    const log = await messageLog();
    expect(await log.findByText('Tin 40')).toBeTruthy();
    await settle(100);
    const noteReads = (id: string) =>
      calls.filter((c) => c.method === 'GET' && c.path === `/conversations/${id}/notes`);
    const reads = noteReads(A).length;
    expect(reads).toBeGreaterThan(0);

    server.notes = [
      {
        id: uid(90),
        conversationId: A,
        createdAt: at(45),
        author: { id: uid(1), name: 'Chủ Spa' },
        body: 'Khách dị ứng phấn',
        deleted: false,
        canDelete: false,
        mentions: [],
      },
    ];
    act(() => {
      rt.emit('note.created', { conversationId: A, noteId: uid(90) });
      rt.emit('note.created', { conversationId: A, noteId: uid(90) });
    });
    expect(await log.findByText('Khách dị ứng phấn')).toBeTruthy();
    expect(noteReads(A)).toHaveLength(reads + 1);
    expect(cursorOf(noteReads(A).at(-1))).toBeNull();

    server.notes = [{ ...(server.notes[0] as object), deleted: true, body: null }];
    act(() => rt.emit('note.deleted', { conversationId: A, noteId: uid(90) }));
    expect(await log.findByText('Ghi chú đã xóa')).toBeTruthy();

    const before = noteReads(A).length;
    act(() => rt.emit('note.created', { conversationId: B, noteId: uid(91) }));
    await settle();
    expect(noteReads(A)).toHaveLength(before);
    expect(noteReads(B)).toHaveLength(0);
  });

  it('patches conversation.updated into the cached row without any API call', async () => {
    server.list = [conv(A, 'Chị Thu Hà')];
    const calls = mockApi(routes);
    renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    expect(rowOf(A).textContent).toContain('Đang xử lý');
    await settle(100);
    const before = calls.length;

    act(() =>
      rt.emit('conversation.updated', { conversationId: A, status: 'done', lastMessageAt: at(41) }),
    );
    await waitFor(() => expect(rowOf(A).textContent).toContain('Xong'));
    await settle();
    expect(calls).toHaveLength(before);
  });
});

// S3-17c; US-INB-14/15; brainstorm §3.7; invariant 2: `conversation.sla_overdue` is a hint to the
// people who see the thread; the end of an overdue wait only arrives as `conversation.updated`.
describe('Inbox realtime: SLA overdue (S3-17c)', () => {
  const OVERDUE = /Quá hạn trả lời · \d+ ph/;

  it('conversation.sla_overdue turns the cached row overdue without reading the list again', async () => {
    server.list = [conv(A, 'Chị Thu Hà')];
    const calls = mockApi(routes);
    renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    expect(rowOf(A).textContent).not.toMatch(OVERDUE);
    await settle(100);
    const before = listCalls(calls).length;

    act(() =>
      rt.emit('conversation.sla_overdue', { conversationId: A, awaitingReplySince: at(30) }),
    );
    await waitFor(() => expect(rowOf(A).textContent).toMatch(OVERDUE));
    await settle();
    expect(listCalls(calls)).toHaveLength(before);
  });

  it('reads the first page again of a list filtered by overdue', async () => {
    nav.search = 'tab=all&sla=overdue';
    server.list = [conv(A, 'Chị Thu Hà')];
    const calls = mockApi(routes);
    renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    await settle(100);
    const before = listCalls(calls).length;

    act(() =>
      rt.emit('conversation.sla_overdue', { conversationId: B, awaitingReplySince: at(30) }),
    );
    await waitFor(() => expect(listCalls(calls)).toHaveLength(before + 1));
    expect(cursorOf(listCalls(calls).at(-1))).toBeNull();
    expect(new URLSearchParams(listCalls(calls).at(-1)?.search).get('sla')).toBe('overdue');
  });

  it('conversation.updated of an overdue row reads the first page again', async () => {
    server.list = [conv(A, 'Chị Thu Hà', { slaOverdue: true, awaitingReplySince: at(30) })];
    const calls = mockApi(routes);
    renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    expect(rowOf(A).textContent).toMatch(OVERDUE);
    await settle(100);
    const before = listCalls(calls).length;

    server.list = [conv(A, 'Chị Thu Hà', { status: 'waiting' })];
    act(() =>
      rt.emit('conversation.updated', {
        conversationId: A,
        status: 'waiting',
        lastMessageAt: at(45),
      }),
    );
    await waitFor(() => expect(listCalls(calls)).toHaveLength(before + 1));
    await waitFor(() => expect(rowOf(A).textContent).not.toMatch(OVERDUE));
  });
});

describe('Inbox realtime: assignee changes (S3-06c)', () => {
  it('conversation.assignees_changed reloads the lists, the counts and the open detail', async () => {
    server.list = [conv(A, 'Chị Thu Hà'), conv(B, 'Anh Minh', { lastMessageAt: at(40) })];
    server.messages = [msg(41)];
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    renderInbox();
    await messageLog();
    await settle(100);
    const before = {
      list: listCalls(calls).length,
      counts: countCalls(calls).length,
      detail: detailReads(calls, A).length,
    };

    act(() => rt.emit('conversation.assignees_changed', { conversationId: A }));
    await waitFor(() =>
      expect({
        list: listCalls(calls).length,
        counts: countCalls(calls).length,
        detail: detailReads(calls, A).length,
      }).toEqual({ list: before.list + 1, counts: before.counts + 1, detail: before.detail + 1 }),
    );
    expect(cursorOf(listCalls(calls).at(-1))).toBeNull();
    // Another conversation's change reloads the lists, never the open one's detail.
    act(() => rt.emit('conversation.assignees_changed', { conversationId: B }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(before.list + 2));
    await settle();
    expect(detailReads(calls, A)).toHaveLength(before.detail + 1);
    expect(detailReads(calls, B)).toHaveLength(0);
  });

  it('conversation.access_revoked drops the row, the detail and the messages from the cache', async () => {
    server.list = [conv(A, 'Chị Thu Hà'), conv(B, 'Anh Minh', { lastMessageAt: at(40) })];
    server.messages = [msg(41)];
    nav.go(`/hop-chat/${B}?tab=all`);
    const calls = mockApi(routes);
    const { client } = renderInbox();
    await messageLog();
    expect(rowIds()).toEqual([A, B]);
    act(() => {
      client.setQueryData(['inbox', 'conversation', A], detailOf(A));
      client.setQueryData(['inbox', 'messages', A], {
        pages: [{ items: [msg(41)], nextCursor: null }],
        pageParams: [undefined],
      });
    });
    await settle(100);
    const before = { list: listCalls(calls).length, counts: countCalls(calls).length };

    server.list = [conv(B, 'Anh Minh', { lastMessageAt: at(40) })];
    act(() => rt.emit('conversation.access_revoked', { conversationId: A }));
    await waitFor(() => expect(rowIds()).toEqual([B]));
    expect(client.getQueryData(['inbox', 'conversation', A])).toBeUndefined();
    expect(client.getQueryData(['inbox', 'messages', A])).toBeUndefined();
    await waitFor(() =>
      expect({ list: listCalls(calls).length, counts: countCalls(calls).length }).toEqual({
        list: before.list + 1,
        counts: before.counts + 1,
      }),
    );
    await settle();
    const cached = client.getQueryData<Cached>(LIST_KEY);
    expect(cached?.pages.flatMap((p) => p.items).map((r) => r.id)).toEqual([B]);
    expect(detailReads(calls, A)).toHaveLength(0);
    expect(pageReads(calls, A)).toHaveLength(0);
  });
});

describe('Inbox realtime: catch-up after a reconnect', () => {
  it('skips the first connect, then resets lists to one page and replaces a non-overlapping head', async () => {
    rt.connected = false; // mounted before the socket's first connect
    server.list = [conv(A, 'Chị Thu Hà')];
    server.messages = [staff(40)];
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    const { client } = renderInbox();
    const log = await messageLog();
    expect(await log.findByText('Tin 40')).toBeTruthy();
    // A second loaded page, as after scrolling down.
    act(() => {
      client.setQueryData(LIST_KEY, {
        pages: [
          { items: [conv(A, 'Chị Thu Hà')], nextCursor: 'cursor-1' },
          { items: [conv(B, 'Anh Minh', { lastMessageAt: at(10) })], nextCursor: null },
        ],
        pageParams: [undefined, 'cursor-1'],
      });
    });
    await settle(100);
    const snapshot = () => ({
      list: listCalls(calls).length,
      counts: countCalls(calls).length,
      detail: detailReads(calls, A).length,
      messages: pageReads(calls, A).length,
    });
    const before = snapshot();

    // The first connect: the screen has just loaded through the API.
    act(() => {
      rt.setConnected(true);
      rt.sync();
    });
    await settle();
    expect(snapshot()).toEqual(before);

    // A reconnect after more than a page of missed messages: the new head shares nothing.
    server.messages = [msg(70, { text: 'Tin lỡ 70' }), msg(71, { text: 'Tin lỡ 71' })];
    act(() => rt.sync());
    await waitFor(() =>
      expect(snapshot()).toEqual({
        list: before.list + 1,
        counts: before.counts + 1,
        detail: before.detail + 1,
        messages: before.messages + 1,
      }),
    );
    expect(cursorOf(listCalls(calls).at(-1))).toBeNull();
    expect(cursorOf(pageReads(calls, A).at(-1))).toBeNull();
    await waitFor(() => {
      const list = client.getQueryData<Cached>(LIST_KEY);
      expect(list?.pages).toHaveLength(1);
      expect(list?.pageParams).toEqual([undefined]);
    });
    const cached = client.getQueryData<Cached>(['inbox', 'messages', A]);
    expect(cached?.pages).toHaveLength(1);
    expect(cached?.pages[0]?.items.map((m) => m.id)).toEqual([uid(71), uid(70)]);
    expect(await log.findByText('Tin lỡ 71')).toBeTruthy();
    expect(log.queryByText('Tin 40')).toBeNull();
  });

  it('counts the first sync when mounted while already connected (no first connect to skip)', async () => {
    server.list = [conv(A, 'Chị Thu Hà')];
    const calls = mockApi(routes);
    renderInbox();
    expect(await screen.findByText('Chị Thu Hà')).toBeTruthy();
    await settle(100);
    const before = listCalls(calls).length;
    act(() => rt.sync());
    await waitFor(() => expect(listCalls(calls)).toHaveLength(before + 1));
  });
});

describe('Inbox alerts: reconnect strip', () => {
  it('shows "Đang kết nối lại…" after 2 s without the socket, and hides it once connected', async () => {
    mockApi(routes);
    renderScreen(<InboxAlerts me={owner} />);
    await settle(50);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    act(() => rt.setConnected(false));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByText('Đang kết nối lại…')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    const strip = screen.getByText('Đang kết nối lại…');
    expect(strip.closest('[role="status"]')).toBeTruthy();

    act(() => rt.setConnected(true));
    expect(screen.queryByText('Đang kết nối lại…')).toBeNull();

    // A blip of 1 s never shows it, and the next outage waits its own 2 s again.
    act(() => rt.setConnected(false));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    act(() => rt.setConnected(true));
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.queryByText('Đang kết nối lại…')).toBeNull();
    act(() => rt.setConnected(false));
    act(() => {
      vi.advanceTimersByTime(1_999);
    });
    expect(screen.queryByText('Đang kết nối lại…')).toBeNull();
  });
});

describe('Inbox alerts: channel banner', () => {
  const DOWN = /Zalo cơ sở Quận 3 đang mất kết nối\. Tin mới của cơ sở này sẽ về khi kết nối lại\./;

  it('names the degraded branch, with the Kênh Zalo link for the owner only', async () => {
    server.status = [statusRow(1, 'Quận 1', 'ok'), statusRow(2, 'Quận 3', 'degraded')];
    mockApi(routes);
    renderScreen(<InboxAlerts me={owner} />);
    const banner = await screen.findByText(DOWN);
    expect(banner.textContent).toContain('⚠');
    const link = screen.getByRole('link', { name: 'Mở Kênh Zalo' });
    expect(link.getAttribute('href')).toBe('/cai-dat/kenh-zalo');
    // No account id and no technical reason in the DOM.
    expect(document.body.innerHTML).not.toContain(uid(42));
    expect(document.body.innerHTML).not.toContain('degraded');
  });

  it('shows no link to a sale, and "và n cơ sở khác" when more are down', async () => {
    server.me = sale;
    server.status = [
      statusRow(2, 'Quận 3', 'degraded'),
      statusRow(3, 'Quận 7', 'degraded'),
      statusRow(4, 'Thủ Đức', 'degraded'),
    ];
    mockApi(routes);
    renderScreen(<InboxAlerts me={sale} />);
    const banner = await screen.findByText(DOWN);
    expect(banner.textContent).toContain('và 2 cơ sở khác');
    expect(screen.queryByRole('link', { name: 'Mở Kênh Zalo' })).toBeNull();
  });

  it('reloads the status on channel.status_changed; nothing when every account is ok', async () => {
    server.status = [statusRow(2, 'Quận 3', 'ok')];
    const calls = mockApi(routes);
    renderScreen(<InboxAlerts me={owner} />);
    await waitFor(() => expect(statusCalls(calls).length).toBeGreaterThan(0));
    await settle(100);
    expect(screen.queryByText(/đang mất kết nối/)).toBeNull();
    const before = statusCalls(calls).length;

    server.status = [statusRow(2, 'Quận 3', 'degraded')];
    act(() => rt.emit('channel.status_changed', { channelAccountId: uid(42), status: 'degraded' }));
    await waitFor(() => expect(statusCalls(calls)).toHaveLength(before + 1));
    expect(await screen.findByText(DOWN)).toBeTruthy();
  });

  it('renders nothing when the status cannot be loaded', async () => {
    const calls = mockApi((c) =>
      c.path === '/channel-accounts/status' ? json({ message: 'x' }, 500) : routes(c),
    );
    renderScreen(<InboxAlerts me={owner} />);
    await waitFor(() => expect(statusCalls(calls).length).toBeGreaterThan(0));
    await settle(100);
    expect(screen.queryByText(/đang mất kết nối/)).toBeNull();
  });

  it('hints under the composer when the open conversation’s account is degraded; sending stays on', async () => {
    server.list = [conv(A, 'Chị Thu Hà')];
    server.messages = [msg(41)];
    server.status = [{ ...statusRow(0, 'Quận 1', 'degraded'), channelAccountId: ACCOUNT }];
    nav.go(`/hop-chat/${A}?tab=all`);
    mockApi(routes);
    renderInbox();
    expect(
      await screen.findByText(/Zalo cơ sở đang mất kết nối, tin sẽ gửi khi kết nối lại\./),
    ).toBeTruthy();
    const box = await screen.findByRole('textbox', { name: 'Nhập tin nhắn' });
    await userEvent.type(box, 'Dạ');
    expect((screen.getByRole('button', { name: 'Gửi' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows no composer hint when the account is ok', async () => {
    server.list = [conv(A, 'Chị Thu Hà')];
    server.messages = [msg(41)];
    server.status = [{ ...statusRow(0, 'Quận 1', 'ok'), channelAccountId: ACCOUNT }];
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    renderInbox();
    await screen.findByRole('textbox', { name: 'Nhập tin nhắn' });
    await waitFor(() => expect(statusCalls(calls).length).toBeGreaterThan(0));
    await settle(100);
    expect(screen.queryByText(/Zalo cơ sở đang mất kết nối/)).toBeNull();
  });
});

describe('Inbox realtime: a Zalo account changes state', () => {
  it('reads the open conversation again, so the composer can say it needs a reconnect', async () => {
    nav.go(`/hop-chat/${A}?tab=all`);
    const calls = mockApi(routes);
    renderInbox();
    await messageLog();
    await settle(100);
    const before = detailReads(calls, A).length;
    act(() =>
      rt.emit('channel.status_changed', {
        channelAccountId: ACCOUNT,
        status: 'degraded',
      }),
    );
    await waitFor(() => expect(detailReads(calls, A).length).toBeGreaterThan(before));
  });
});
