// @vitest-environment jsdom
// S2-17c: the open conversation (header, customer panel, every message kind and state, media,
// mark as read, older pages, 404/403, the virtual window). The API is a scripted fetch; jsdom lays
// nothing out, so the scroll box and every measured row get a size from `layout` below.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
  usePathname: () => '/hop-chat',
  useParams: () => ({}),
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
}));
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
      <a href={href} {...rest} onClick={(event: MouseEvent) => event.preventDefault()}>
        {children}
      </a>
    );
  },
}));

// The scroll box is `layout.viewport` tall; every measured row (data-index) is `layout.row` tall.
const layout = { viewport: 600, row: 40 };
const heightOf = (el: Element) => (el.hasAttribute('data-index') ? layout.row : layout.viewport);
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
const setScrollTop = (el: Element, top: number) => {
  Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: top });
  fireEvent.scroll(el);
};
beforeAll(() => {
  polyfillDialog();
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
    get: () => layout.viewport,
  });
  // The scroll box holds one sized child: the virtual list (its style height is the total size).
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
    // As in a browser: the position changes at once, the scroll event comes a moment later.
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
beforeEach(() => {
  nav.search = '';
  layout.viewport = 600;
  layout.row = 40;
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  user: { id: uid(1), fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: { 'chat.view': ALL, 'chat.send': ALL },
};
const ID = uid(60);
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 2, minute)).toISOString();

const CUSTOMER = {
  id: uid(70),
  displayName: 'Thu Hà',
  optedOut: false,
  phone: '09xx xxx 123',
};
const detailOf = (over: Record<string, unknown> = {}) => ({
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: uid(70),
  name: 'Chị Thu Hà',
  avatarName: 'Chị Thu Hà',
  status: 'open',
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariant 7: neutral SLA fixture.
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: at(41),
  lastMessagePreview: 'Chị ơi',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
  statusAt: at(30),
  canSend: true,
  canViewRecalled: false,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: CUSTOMER,
  ...over,
});
const attachment = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  kind: 'photo',
  status: 'stored',
  mimeType: 'image/jpeg',
  sizeBytes: 120_000,
  width: 800,
  height: 600,
  fileName: null,
  url: `https://media.spa.localhost/tenants/t/a${n}.jpg?sig=1`,
  thumbnailUrl: `https://media.spa.localhost/tenants/t/a${n}-thumb.jpg?sig=1`,
  errorCode: null,
  ...over,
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
    externalMessageId: uid(n + 100),
    sentBy: { id: uid(1), name: 'Lan' },
    ...over,
  });
/** API order: newest first. */
const pageOf = (items: unknown[], nextCursor: string | null = null) => ({
  items: [...items].reverse(),
  nextCursor,
});

function routes(options: {
  detail?: () => Response;
  messages?: (c: Call) => Response | Promise<Response>;
  unreadAfter?: number;
}) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return options.detail?.() ?? json(detailOf());
    if (c.path === `/conversations/${ID}/messages`)
      return options.messages?.(c) ?? json(pageOf([msg(1)]));
    // S3-17h: the assignee list (the panel section and the header chips read it).
    if (c.path === `/conversations/${ID}/assignees`)
      return json({
        items: [
          { userId: uid(11), name: 'Lan', kind: 'sale', mode: 'manual', assignedAt: at(1) },
          { userId: uid(12), name: 'Hoa', kind: 'technician', mode: 'manual', assignedAt: at(1) },
        ],
        canAssign: false,
      });
    // S3-17e: no internal notes in this fixture.
    if (c.path === `/conversations/${ID}/notes`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/read` && c.method === 'POST')
      return json({
        conversationId: ID,
        lastReadAt: at(50),
        unreadCount: options.unreadAfter ?? 0,
      });
    return undefined;
  };
}
const messageCalls = (calls: Call[]) =>
  calls.filter((c) => c.path === `/conversations/${ID}/messages`);
const readCalls = (calls: Call[]) => calls.filter((c) => c.path === `/conversations/${ID}/read`);
const messageLog = () => screen.findByRole('log', { name: 'Tin nhắn' });
const bubbles = () => document.querySelectorAll('[data-slot="message"]').length;

describe('Conversation: every message kind and state', () => {
  it('labels automatic outbound messages without a sender name', async () => {
    mockApi(
      routes({
        messages: () =>
          json(
            pageOf([
              staff(1, {
                origin: 'system',
                text: 'Lịch đã xác nhận',
                sentBy: { id: uid(90), name: 'Hidden system sender' },
              }),
            ]),
          ),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = within(await messageLog());
    expect(await log.findByText('Tin tự động')).toBeTruthy();
    expect(log.queryByText('Hidden system sender')).toBeNull();
    expect(log.getByText('Lịch đã xác nhận')).toBeTruthy();
  });

  const everyKind = [
    msg(1, { text: 'Chị ơi còn lịch chiều nay không ạ?' }),
    staff(2, { sendStatus: 'queued', text: 'Tin đang chờ' }),
    staff(3, { text: 'Dạ còn 15h và 16h30 ạ' }),
    staff(4, { sendStatus: 'failed', sendError: 'temporary', text: 'Tin lỗi tạm' }),
    staff(5, { sendStatus: 'failed', sendError: 'blocked', text: 'Tin bị chặn' }),
    staff(6, { sendStatus: 'unknown', text: 'Tin chưa rõ' }),
    msg(7, {
      direction: 'outbound',
      origin: 'other_device',
      text: 'Chị cho em xin tên nhé',
    }),
    msg(8, { recalled: true, text: 'Nội dung gốc' }),
    msg(9, { contentKind: 'unsupported', text: null }),
    msg(10, { contentKind: 'photo', text: null, attachments: [attachment(80)] }),
    msg(11, {
      contentKind: 'photo',
      text: null,
      attachments: [attachment(81, { status: 'pending', url: null, thumbnailUrl: null })],
    }),
    msg(12, {
      contentKind: 'photo',
      text: null,
      attachments: [
        attachment(82, { status: 'failed', url: null, thumbnailUrl: null, errorCode: 'too_big' }),
      ],
    }),
    msg(13, {
      contentKind: 'file',
      text: null,
      attachments: [
        attachment(83, {
          kind: 'file',
          mimeType: 'application/pdf',
          fileName: 'bang-gia.pdf',
          sizeBytes: 2_621_440,
          width: null,
          height: null,
          thumbnailUrl: null,
          url: 'https://media.spa.localhost/tenants/t/bang-gia.pdf?sig=1',
        }),
      ],
    }),
    msg(14, { text: '<b>x</b>' }),
    // S2-21c: a link preview (title + address), one without a title, an unsafe address and a
    // sticker whose legacy failed row is not drawn.
    msg(15, {
      contentKind: 'link',
      text: 'Bảng giá spa',
      linkUrl: 'https://spa.example.vn/gia?x=1',
    }),
    msg(16, { contentKind: 'link', text: null, linkUrl: 'https://spa.example.vn/khuyen-mai' }),
    msg(17, { contentKind: 'link', text: 'Lừa đảo', linkUrl: 'javascript:alert(1)' }),
    msg(18, {
      contentKind: 'sticker',
      text: null,
      attachments: [
        attachment(84, { kind: 'sticker', status: 'failed', url: null, thumbnailUrl: null }),
      ],
    }),
    msg(19, {
      contentKind: 'sticker',
      text: null,
      attachments: [
        attachment(85, {
          kind: 'sticker',
          mimeType: 'image/webp',
          width: 130,
          height: 130,
          url: 'https://media.spa.localhost/tenants/t/sticker.webp?sig=1',
          thumbnailUrl: 'https://media.spa.localhost/tenants/t/sticker-thumb.webp?sig=1',
        }),
      ],
    }),
  ];

  it('draws text, send states, labels and media as display only', async () => {
    layout.viewport = 5000;
    const calls = mockApi(routes({ messages: () => json(pageOf(everyKind)) }));
    const { container } = renderScreen(<ConversationView id={ID} />);
    const log = within(await messageLog());
    expect(await log.findByText('Chị ơi còn lịch chiều nay không ạ?')).toBeTruthy();
    expect(log.getByText('Thứ Hai 02/11')).toBeTruthy();

    expect(log.getByText('Đang gửi')).toBeTruthy();
    expect(log.getByText('Đã gửi')).toBeTruthy();
    expect(log.getAllByText('Lỗi')).toHaveLength(2);
    expect(log.getByText('Khách đã chặn hoặc không nhận tin từ Zalo này.')).toBeTruthy();
    expect(log.getByText('Không rõ kết quả')).toBeTruthy();
    expect(log.getAllByText('Lan').length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).not.toMatch(/blocked|temporary|too_big/);

    expect(log.getByText('Gửi từ thiết bị khác')).toBeTruthy();
    expect(log.getByText('Tin nhắn đã bị thu hồi')).toBeTruthy();
    expect(log.queryByText('Nội dung gốc')).toBeNull();
    expect(log.getByText('Tin nhắn loại chưa hỗ trợ, xem trên điện thoại')).toBeTruthy();

    const image = log.getByRole('img', { name: 'Ảnh khách gửi' });
    expect(image.getAttribute('src')).toBe(attachment(80).thumbnailUrl);
    expect(image.getAttribute('loading')).toBe('lazy');
    expect(log.getByText('đang tải…')).toBeTruthy();
    expect(log.getByText('Không tải được tệp')).toBeTruthy();

    const file = log.getByRole('link', { name: /bang-gia\.pdf/ });
    expect(file.getAttribute('href')).toBe(
      'https://media.spa.localhost/tenants/t/bang-gia.pdf?sig=1',
    );
    expect(file.hasAttribute('download')).toBe(true);
    expect(file.getAttribute('rel')).toBe('noopener noreferrer');
    expect(within(file).getByText('2,5 MB')).toBeTruthy();

    expect(log.getByText('<b>x</b>')).toBeTruthy();
    expect(container.querySelector('b')).toBeNull();

    expect(log.getByText('Bảng giá spa')).toBeTruthy();
    const link = log.getByRole('link', { name: 'https://spa.example.vn/gia?x=1' });
    expect(link.getAttribute('href')).toBe('https://spa.example.vn/gia?x=1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(log.getByRole('link', { name: 'https://spa.example.vn/khuyen-mai' })).toBeTruthy();
    expect(log.getByText('Lừa đảo')).toBeTruthy();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(log.queryByText(/javascript:/)).toBeNull();
    expect(log.getByText('Sticker')).toBeTruthy();
    const stickerImage = log.getByRole('img', { name: 'Sticker' });
    expect(stickerImage.getAttribute('src')).toBe(
      'https://media.spa.localhost/tenants/t/sticker-thumb.webp?sig=1',
    );
    // Only msg 12's failed photo offers a reload; the sticker's legacy failed row is not drawn.
    expect(log.getAllByText('Không tải được tệp')).toHaveLength(1);

    // S2-17d (canSend): [Gửi lại] only for the retryable failure and the unknown result, never
    // for the blocked one; the composer itself is tested in inbox-composer.test.tsx.
    expect(log.getAllByRole('button', { name: 'Gửi lại' })).toHaveLength(2);

    const before = messageCalls(calls).length;
    await userEvent.click(log.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(messageCalls(calls).length).toBe(before + 1));
    expect(new URLSearchParams(messageCalls(calls).at(-1)?.search).has('cursor')).toBe(false);
  });

  it('draws links without URL.parse (Safari 16.4 to 17 has none)', async () => {
    layout.viewport = 5000;
    const original = Object.getOwnPropertyDescriptor(URL, 'parse');
    delete (URL as { parse?: unknown }).parse;
    try {
      mockApi(
        routes({
          messages: () =>
            json(
              pageOf([
                msg(1, { contentKind: 'link', text: 'Giá', linkUrl: 'https://spa.example.vn/a' }),
                msg(2, { contentKind: 'link', text: 'Hỏng', linkUrl: 'not a url' }),
              ]),
            ),
        }),
      );
      renderScreen(<ConversationView id={ID} />);
      const log = within(await messageLog());
      const link = await log.findByRole('link', { name: 'https://spa.example.vn/a' });
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(log.getByText('Hỏng')).toBeTruthy();
      expect(log.getAllByRole('link')).toHaveLength(1);
    } finally {
      if (original) Object.defineProperty(URL, 'parse', original);
    }
  });

  it('prefixes group messages with the sender and shows no customer panel', async () => {
    layout.viewport = 5000;
    mockApi(
      routes({
        detail: () => json(detailOf({ threadType: 'group', name: 'Khách VIP', customer: null })),
        messages: () => json(pageOf([msg(1, { senderName: 'Hằng', text: 'Mai mở cửa không?' })])),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = within(await messageLog());
    expect(await log.findByText('Hằng')).toBeTruthy();
    expect(log.getByText('Mai mở cửa không?')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Khách VIP/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thông tin khách hàng' })).toBeNull();
    expect(screen.queryByText('Tên Zalo')).toBeNull();
  });

  it('names an unnamed group neutrally and keeps a named group and a nameless 1-1', async () => {
    layout.viewport = 5000;
    const open = async (over: Record<string, unknown>) => {
      mockApi(routes({ detail: () => json(detailOf({ customer: null, ...over })) }));
      return renderScreen(<ConversationView id={ID} />);
    };
    let view = await open({ threadType: 'group', name: null });
    expect(await screen.findByRole('heading', { name: /Nhóm chat/ })).toBeTruthy();
    view.unmount();
    view = await open({ threadType: 'group', name: 'Nhóm Spa' });
    expect(await screen.findByRole('heading', { name: /Nhóm Spa/ })).toBeTruthy();
    expect(screen.queryByText('Nhóm chat')).toBeNull();
    view.unmount();
    await open({ name: null });
    expect(await screen.findByRole('heading', { name: /Khách Zalo/ })).toBeTruthy();
  });
});

describe('Conversation: header and customer panel', () => {
  it('shows the header, a way back with the list filters and the panel with the phone as returned', async () => {
    nav.search = 'tab=all&status=open';
    mockApi(routes({}));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByRole('heading', { name: 'Chị Thu Hà' })).toBeTruthy();
    expect(screen.getByText('Cơ sở Q1 · Zalo Hoa Mai Q1')).toBeTruthy();
    const back = screen.getByRole('link', { name: 'Quay lại danh sách' });
    expect(back.getAttribute('href')).toBe('/hop-chat?tab=all&status=open');

    const panel = within(screen.getByRole('complementary', { name: 'Thông tin khách hàng' }));
    expect(panel.getByText('Thu Hà')).toBeTruthy();
    expect(panel.queryByText('Cơ sở chính')).toBeNull();
    expect(panel.getByText('Hoa Mai Q1')).toBeTruthy();
    expect(panel.getByText('09xx xxx 123')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Thông tin khách hàng' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thông tin khách hàng' });
    expect(within(dialog).getByText('09xx xxx 123')).toBeTruthy();
  });

  it('shows the signed avatar image in the header, and no image when it is null', async () => {
    const url = 'https://files.example/u1.jpg?sig=1';
    mockApi(routes({ detail: () => json(detailOf({ avatarUrl: url })) }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByRole('heading', { name: 'Chị Thu Hà' });
    const imgs = Array.from(document.querySelectorAll('img'));
    expect(imgs.length).toBeGreaterThanOrEqual(1);
    expect(imgs.every((i) => i.getAttribute('src') === url)).toBe(true);
    cleanup();
    mockApi(routes({}));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByRole('heading', { name: 'Chị Thu Hà' });
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows the assignees under the name in the header (S3-17h)', async () => {
    mockApi(routes({}));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Lan (Sale) · Hoa (KTV)')).toBeTruthy();
  });

  it('leaves out the phone when the API sends none', async () => {
    mockApi(routes({ detail: () => json(detailOf({ customer: { ...CUSTOMER, phone: null } })) }));
    renderScreen(<ConversationView id={ID} />);
    const panel = within(
      await screen.findByRole('complementary', { name: 'Thông tin khách hàng' }),
    );
    expect(panel.getByText('Thu Hà')).toBeTruthy();
    expect(panel.queryByText('SĐT')).toBeNull();
  });

  it('says only "Không tìm thấy hội thoại" for a 404', async () => {
    mockApi(routes({ detail: () => problem(404, 'NOT_FOUND') }));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Không tìm thấy hội thoại')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về hộp chat' }).getAttribute('href')).toBe(
      '/hop-chat',
    );
    expect(screen.queryByRole('log')).toBeNull();
  });

  it('shows the 403 page when the API refuses', async () => {
    mockApi(routes({ messages: () => problem(403, 'PERMISSION_DENIED') }));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
  });

  it('offers a retry for another failure', async () => {
    let fail = true;
    mockApi(
      routes({
        detail: () => (fail ? problem(500, 'INTERNAL') : json(detailOf())),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { name: 'Chị Thu Hà' })).toBeTruthy();
  });

  it('shows 6 skeleton rows while loading', async () => {
    mockApi(routes({ messages: () => new Promise<Response>(() => undefined) }));
    renderScreen(<ConversationView id={ID} />);
    const loading = await screen.findByRole('list', { name: 'Đang tải hội thoại' });
    expect(loading.getAttribute('aria-busy')).toBe('true');
    expect(within(loading).getAllByRole('listitem')).toHaveLength(6);
  });
});

describe('Conversation: mark as read', () => {
  it('marks once per newest inbound message and patches the list row', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const calls = mockApi(
      routes({
        detail: () => json(detailOf({ unreadCount: 2 })),
        messages: async () => {
          await gate;
          return json(pageOf([msg(1), msg(2), staff(3)]));
        },
      }),
    );
    renderScreen(<ConversationView id={ID} />, client);
    await screen.findByRole('list', { name: 'Đang tải hội thoại' });
    // Seeded after signing in (which clears the cache): the list row the result patches.
    await act(() => {
      client.setQueryData(['inbox', 'list', { tab: 'all' }], {
        pages: [{ items: [{ ...detailOf(), unreadCount: 2 }], nextCursor: null }],
        pageParams: [undefined],
      });
    });
    open();
    await messageLog();
    await waitFor(() => expect(readCalls(calls)).toHaveLength(1));
    expect(readCalls(calls)[0]?.body).toEqual({});

    // Only an outbound message arrives, and the tab is shown again: nothing more to mark.
    await act(() => {
      client.setQueryData(['inbox', 'messages', ID], {
        pages: [pageOf([msg(1), msg(2), staff(3), staff(4)])],
        pageParams: [undefined],
      });
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readCalls(calls)).toHaveLength(1);
    await waitFor(() => {
      const list = client.getQueryData<{ pages: { items: { unreadCount: number }[] }[] }>([
        'inbox',
        'list',
        { tab: 'all' },
      ]);
      expect(list?.pages[0]?.items[0]?.unreadCount).toBe(0);
    });

    // A new inbound message is marked too.
    await act(() => {
      client.setQueryData(['inbox', 'messages', ID], {
        pages: [pageOf([msg(1), msg(2), staff(3), staff(4), msg(5)])],
        pageParams: [undefined],
      });
    });
    await waitFor(() => expect(readCalls(calls)).toHaveLength(2));
  });
});

describe('Conversation: history and the virtual window', () => {
  const thirty = Array.from({ length: 30 }, (_, i) => msg(i + 1));

  it('reads older messages near the top, with a status row while they load', async () => {
    let release: (r: Response) => void = () => undefined;
    const calls = mockApi(
      routes({
        messages: (c) =>
          new URLSearchParams(c.search).has('cursor')
            ? new Promise<Response>((resolve) => {
                release = resolve;
              })
            : json(pageOf(thirty, 'c-older')),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = await messageLog();
    expect(await within(log).findByText('Tin 30')).toBeTruthy();
    expect(screen.queryByText('Lịch sử chỉ có từ lúc kết nối Zalo')).toBeNull();
    expect(messageCalls(calls)).toHaveLength(1);

    setScrollTop(log, 0);
    await waitFor(() =>
      expect(
        messageCalls(calls).some((c) => new URLSearchParams(c.search).get('cursor') === 'c-older'),
      ).toBe(true),
    );
    const spinner = await screen.findByText('Đang tải tin cũ…');
    expect(spinner.closest('[role="status"]')).toBeTruthy();
    expect(new URLSearchParams(messageCalls(calls).at(-1)?.search).get('limit')).toBe('30');

    // The older message is from the day before: a separator and a message land above the row the
    // reader had at the top, and the view moves down by them instead of jumping to the old ones.
    const dayBefore = new Date(Date.UTC(2026, 10, 1, 2, 0)).toISOString();
    await act(async () => {
      release(json(pageOf([msg(99, { sentAt: dayBefore, text: 'Tin hôm trước' })], null)));
    });
    await waitFor(() => expect(screen.queryByText('Đang tải tin cũ…')).toBeNull());
    await waitFor(() => expect(log.scrollTop).toBeGreaterThan(0));
    expect(messageCalls(calls)).toHaveLength(2);
  });

  it('says where the history starts once there is no older page', async () => {
    layout.viewport = 5000;
    const calls = mockApi(routes({ messages: () => json(pageOf(thirty.slice(0, 5), null)) }));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Lịch sử chỉ có từ lúc kết nối Zalo')).toBeTruthy();
    setScrollTop(await messageLog(), 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(messageCalls(calls)).toHaveLength(1);
  });

  it('keeps only a window of 1.000 cached messages in the DOM', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockApi(routes({ messages: () => json(pageOf([msg(1)])) }));
    renderScreen(<ConversationView id={ID} />, client);
    await within(await messageLog()).findByText('Tin 1');
    const all = Array.from({ length: 1000 }, (_, i) =>
      msg(1000 + i, {
        sentAt: new Date(Date.UTC(2026, 10, 2, 0, 0) + i * 60_000).toISOString(),
        text: `Tin số ${i + 1}`,
      }),
    ).reverse();
    const pages = Array.from({ length: 34 }, (_, p) => ({
      items: all.slice(p * 30, (p + 1) * 30),
      nextCursor: p === 33 ? null : `c-${p + 1}`,
    }));
    await act(() => {
      client.setQueryData(['inbox', 'messages', ID], {
        pages,
        pageParams: [undefined, ...pages.slice(0, -1).map((p) => p.nextCursor)],
      });
    });
    expect(await screen.findByText('Tin số 1000')).toBeTruthy();
    expect(bubbles()).toBeGreaterThanOrEqual(1);
    expect(bubbles()).toBeLessThanOrEqual(80);
    expect(screen.queryByText('Tin số 1')).toBeNull();
  });
});

/** A thread already in the cache. Seeded inside the tree: signing in drops the cache first. */
function renderCached(items: unknown[], cursor: string | null, updatedAt: number) {
  const client = new QueryClient();
  function Seeded() {
    useState(() =>
      client.setQueryData(
        ['inbox', 'messages', ID],
        { pages: [pageOf(items, cursor)], pageParams: [undefined] },
        { updatedAt },
      ),
    );
    return <ConversationView id={ID} />;
  }
  renderScreen(<Seeded />, client);
}

describe('Conversation: opened at one message (?tin=)', () => {
  const older = Array.from({ length: 30 }, (_, i) => msg(i + 1));
  const newer = Array.from({ length: 30 }, (_, i) => msg(i + 31));
  const paged = (c: Call) =>
    new URLSearchParams(c.search).has('cursor')
      ? json(pageOf(older))
      : json(pageOf(newer, 'c-older'));

  it('reads older pages until the message is there, then marks it', async () => {
    nav.search = `tin=${uid(5)}`;
    const calls = mockApi(routes({ messages: paged }));
    renderScreen(<ConversationView id={ID} />);
    const log = within(await messageLog());
    const text = await log.findByText('Tin 5');
    expect(text.closest('[aria-current="true"]')).toBeTruthy();
    expect(messageCalls(calls)).toHaveLength(3);
  });

  it('stops after the last page when the message is nowhere', async () => {
    nav.search = `tin=${uid(999)}`;
    const calls = mockApi(routes({ messages: paged }));
    renderScreen(<ConversationView id={ID} />);
    await messageLog();
    await screen.findByText(/Chưa tìm thấy tin được liên kết/);
    expect(messageCalls(calls)).toHaveLength(3);
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
  });

  it('reads the newest page first when the cached thread predates the message', async () => {
    nav.search = `tin=${uid(60)}`;
    const calls = mockApi(routes({ messages: () => json(pageOf(newer, 'c-older')) }));
    renderCached(older, 'c-older', 0);
    const log = within(await messageLog());
    const text = await log.findByText('Tin 60');
    expect(text.closest('[aria-current="true"]')).toBeTruthy();
    expect(messageCalls(calls).some((c) => c.search.includes('cursor'))).toBe(false);
  });

  it('gives up after a bounded number of older pages', async () => {
    nav.search = `tin=${uid(999)}`;
    let cursor = 0;
    const calls = mockApi(
      routes({
        messages: (c) =>
          json(
            pageOf(new URLSearchParams(c.search).has('cursor') ? [] : newer, `c-${(cursor += 1)}`),
          ),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText(/Chưa tìm thấy tin được liên kết/, {}, { timeout: 5000 });
    expect(messageCalls(calls).filter((c) => c.search.includes('cursor'))).toHaveLength(20);
  });

  it('does not report a message missing that the newest read of a fresh cache brings', async () => {
    nav.search = `tin=${uid(3)}`;
    mockApi(routes({ messages: () => json(pageOf([msg(1), msg(2), msg(3)])) }));
    renderCached([msg(1), msg(2)], null, Date.now());
    const log = within(await messageLog());
    expect((await log.findByText('Tin 3')).closest('[aria-current="true"]')).toBeTruthy();
    expect(screen.queryByText(/Chưa tìm thấy tin được liên kết/)).toBeNull();
  });

  // A browser sends `wheel` or `touchmove` before the `scroll` it causes.
  it.each(['scroll', 'wheel', 'touchMove'] as const)(
    'keeps the newest page when the reader moves (%s) while it is being read',
    async (gesture) => {
      nav.search = `tin=${uid(60)}`;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const calls = mockApi(
        routes({
          messages: async () => {
            await held;
            return json(pageOf(newer, 'c-older'));
          },
        }),
      );
      renderCached(older, 'c-older', 0);
      const element = await messageLog();
      await waitFor(() => expect(messageCalls(calls).length).toBeGreaterThan(0));
      act(() => {
        if (gesture !== 'scroll') fireEvent[gesture](element);
        setScrollTop(element, 60);
      });
      release();
      await waitFor(() => expect(screen.queryByRole('button', { name: /Tin mới/ })).toBeTruthy(), {
        timeout: 300,
      }).catch(() => undefined);
      act(() => setScrollTop(element, element.scrollHeight));
      expect(await within(element).findByText('Tin 60')).toBeTruthy();
      expect(messageCalls(calls).some((c) => c.search.includes('cursor'))).toBe(false);
    },
  );
});
