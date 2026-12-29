// @vitest-environment jsdom
// S3-00c2: presentation contracts; reuse the conversation test sizing and API fixtures.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import { json, mockApi, polyfillDialog, renderScreen, uid, type Call } from './helpers/api-harness';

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
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: CUSTOMER,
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

const HINT = 'Tin nhắn được gửi qua hàng đợi có giới hạn tốc độ.';
function openThread(
  options: {
    detail?: Record<string, unknown>;
    status?: 'ok' | 'degraded' | 'empty' | 'error';
  } = {},
) {
  const calls = mockApi((c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return json(detailOf(options.detail));
    if (c.path === `/conversations/${ID}/messages`)
      return json({
        items: [
          staff(3, { text: 'Tin lỗi tạm', sendStatus: 'failed', sendError: 'temporary' }),
          staff(2, { text: 'Tin spa' }),
          msg(1, { text: 'Tin khách' }),
        ],
        nextCursor: null,
      });
    // S3-17e: no internal notes in this fixture.
    if (c.path === `/conversations/${ID}/notes`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/read`)
      return json({ conversationId: ID, lastReadAt: at(50), unreadCount: 0 });
    if (c.path === '/channel-accounts/status') {
      if (options.status === 'error') return json({}, 500);
      return json({
        items:
          options.status === 'empty'
            ? []
            : [
                {
                  channelAccountId: uid(40),
                  branchId: uid(2),
                  branchName: 'Cơ sở Q1',
                  status: options.status ?? 'ok',
                },
              ],
        nextCursor: null,
        asOf: at(59),
      });
    }
    return undefined;
  });
  renderScreen(<ConversationView id={ID} />);
  return calls;
}
const headerOf = async () => {
  const heading = await screen.findByRole('heading', { level: 2, name: 'Chị Thu Hà' });
  const header = heading.closest('header');
  if (!header) throw new Error('Conversation heading has no header');
  return header;
};

describe('Conversation presentation', () => {
  it.each(['ok', 'degraded'] as const)(
    'shows a decorative avatar and %s channel dot',
    async (status) => {
      openThread({ status });
      const header = await headerOf();
      expect(within(header).queryByRole('img')).toBeNull();
      expect(header.querySelector('[aria-hidden="true"][class*="size-[42px]"]')).toBeTruthy();
      expect(within(header).getByText('Cơ sở Q1 · Zalo Hoa Mai Q1')).toBeTruthy();
      await waitFor(() =>
        expect(
          header.querySelector(
            `[aria-hidden="true"].${status === 'ok' ? 'bg-success' : 'bg-warning'}`,
          ),
        ).toBeTruthy(),
      );
    },
  );

  it.each(['empty', 'error'] as const)(
    'omits the channel dot for %s status data',
    async (status) => {
      const calls = openThread({ status });
      const header = await headerOf();
      await waitFor(() =>
        expect(calls.some((c) => c.path === '/channel-accounts/status')).toBe(true),
      );
      expect(header.querySelector('.bg-success, .bg-warning')).toBeNull();
    },
  );

  it('keeps the done action named and adds a decorative icon', async () => {
    openThread();
    const header = await headerOf();
    expect(
      within(header).getByRole('button', { name: 'Xong' }).querySelector('svg[aria-hidden="true"]'),
    ).toBeTruthy();
  });

  it('keeps the done badge text without a done action', async () => {
    openThread({ detail: { status: 'done' } });
    const header = await headerOf();
    expect(header.textContent).toContain('✓ Xong');
    expect(within(header).queryByRole('button', { name: 'Xong' })).toBeNull();
  });

  it('places send status and retry outside the bubble but inside each message block', async () => {
    openThread();
    const log = await screen.findByRole('log', { name: 'Tin nhắn' });
    await within(log).findByText('Tin spa');
    expect(log.querySelectorAll('[data-slot="message"]')).toHaveLength(3);
    for (const [text, label] of [
      ['Tin spa', 'Đã gửi'],
      ['Tin lỗi tạm', 'Gửi lại'],
    ] as const) {
      const content = within(log).getByText(text);
      const block = content.closest('[data-slot="message"]');
      if (!(block instanceof HTMLElement)) throw new Error('Missing message block');
      const footer =
        label === 'Gửi lại'
          ? within(block).getByRole('button', { name: label })
          : within(block).getByText(label);
      const bubble = content.parentElement;
      expect(bubble).not.toBe(block);
      expect(bubble?.contains(footer)).toBe(false);
      expect(block.contains(footer)).toBe(true);
    }
    expect(
      within(log).getByRole('button', { name: 'Gửi lại' }).classList.contains('min-h-11'),
    ).toBe(true);
    expect(log.textContent).not.toMatch(/[⏳✓⚠?]/);
    expect(within(log).queryByText('Đã xem')).toBeNull();
  });

  it('uses an icon-only named send button and explains the queue', async () => {
    openThread();
    await headerOf();
    const send = screen.getByRole('button', { name: 'Gửi' });
    expect(send.textContent).toBe('');
    expect(send.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('omits the queue hint when the Zalo account was removed', async () => {
    openThread({
      detail: {
        channelAccount: {
          id: uid(40),
          displayName: 'Hoa Mai Q1',
          removed: true,
          needsReconnect: false,
        },
      },
    });
    await headerOf();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('omits the queue hint and textarea in read-only mode', async () => {
    openThread({ detail: { canSend: false } });
    await headerOf();
    expect(screen.queryByText(HINT)).toBeNull();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('shows the customer heading and the API phone exactly once without a label', async () => {
    openThread();
    const panel = within(
      await screen.findByRole('complementary', { name: 'Thông tin khách hàng' }),
    );
    expect(panel.getByRole('heading', { level: 3, name: 'Thu Hà' })).toBeTruthy();
    expect(panel.getAllByText('09xx xxx 123')).toHaveLength(1);
    expect(panel.getByText('09xx xxx 123').tagName).toBe('P');
    expect(panel.queryByText('SĐT')).toBeNull();
    expect(panel.queryByText('Cơ sở chính')).toBeNull();
    expect(panel.getByText('Zalo nhận')).toBeTruthy();
  });

  it('omits the phone paragraph when the API phone is null', async () => {
    openThread({ detail: { customer: { ...CUSTOMER, phone: null } } });
    const panel = await screen.findByRole('complementary', { name: 'Thông tin khách hàng' });
    // S3-17h: selector only — the new assignee section legitimately holds paragraphs.
    expect(panel.querySelector('p:not(section p)')).toBeNull();
  });

  it('omits the customer panel and info button for a group', async () => {
    openThread({ detail: { threadType: 'group', customer: null } });
    await screen.findByRole('heading', { level: 2, name: /Chị Thu Hà/ });
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thông tin khách hàng' })).toBeNull();
  });

  it('adds no controls for features outside this phase', async () => {
    openThread();
    await headerOf();
    // 'Nội bộ' is the composer mode switch added by S3-17f and 'Tin mẫu' is the quick-reply button added by S3-17g, so neither is "outside this phase" any more.
    for (const name of ['Xem hồ sơ', 'Người phụ trách', 'Tạo lịch hẹn']) {
      expect(screen.queryByRole('button', { name: new RegExp(name) })).toBeNull();
      expect(screen.queryByRole('link', { name: new RegExp(name) })).toBeNull();
    }
  });
});
