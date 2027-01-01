// @vitest-environment jsdom
// S2-17d: the composer, the optimistic send, [Gửi lại] and "Xong" (US-INB-06, -08; brainstorm D9,
// D11). The API is a scripted fetch; every send goes through POST /conversations/{id}/messages or
// /messages/{id}/retry only. jsdom lays nothing out: the stubs below give the virtual list a size.
import { File as NodeFile } from 'node:buffer';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import { createApiClient } from '../lib/api/client';
import { refreshNewestMessages } from '../lib/inbox/queries';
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

// A tall scroll box: every message row renders. Same stubs as inbox-conversation.test.tsx.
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
const keys = { next: 50 };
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
  // The idempotency keys, in order: uid(50), uid(51), …
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () => uid(keys.next++) as ReturnType<Crypto['randomUUID']>,
  );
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
  keys.next = 50;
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

const listRow = {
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
};
const detailOf = (over: Record<string, unknown> = {}) => ({
  ...listRow,
  statusAt: at(30),
  canSend: true,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: {
    id: uid(70),
    displayName: 'Thu Hà',
    optedOut: false,
    phone: '09xx xxx 123',
  },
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
    externalMessageId: uid(n + 20),
    sentBy: { id: uid(1), name: 'Lan' },
    ...over,
  });
/** API order: newest first. */
const pageOf = (items: unknown[]) => ({ items: [...items].reverse(), nextCursor: null });
/** The server's copy of a POSTed message: same key, same text. */
const accepted = (c: Call, over: Record<string, unknown> = {}) =>
  json(
    staff(45, {
      sendStatus: 'queued',
      text: c.body.text,
      externalMessageId: c.body.externalMessageId,
      ...over,
    }),
    202,
  );

function routes(
  options: {
    detail?: () => Response;
    messages?: () => Response;
    send?: (c: Call) => Response | Promise<Response>;
    image?: (c: Call) => Response | Promise<Response>;
    retry?: (c: Call) => Response | Promise<Response>;
  } = {},
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return options.detail?.() ?? json(detailOf());
    if (c.path === `/conversations/${ID}/messages` && c.method === 'POST')
      return options.send?.(c) ?? accepted(c);
    if (c.path === `/conversations/${ID}/images` && c.method === 'POST')
      return options.image?.(c) ?? acceptedImage(c);
    if (c.path === `/conversations/${ID}/messages`)
      return options.messages?.() ?? json(pageOf([msg(1)]));
    if (/^\/messages\/[^/]+\/retry$/.test(c.path) && c.method === 'POST')
      return options.retry?.(c) ?? problem(409, 'MESSAGE_NOT_RETRYABLE');
    // S3-17e: no internal notes in this fixture.
    if (c.path === `/conversations/${ID}/notes`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/done` && c.method === 'POST')
      return json({ id: ID, status: 'done', statusAt: at(59) });
    if (c.path === `/conversations/${ID}/read` && c.method === 'POST')
      return json({ conversationId: ID, lastReadAt: at(50), unreadCount: 0 });
    return undefined;
  };
}
const imageAttachment = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  kind: 'photo',
  status: 'stored',
  mimeType: 'image/png',
  sizeBytes: 8,
  width: 1,
  height: 1,
  fileName: null,
  url: `https://media.spa.localhost/tenants/t/a${n}.png?sig=1`,
  thumbnailUrl: null,
  errorCode: null,
  ...over,
});
/** The server's copy of a POSTed image: same client key, a stored photo attachment. */
const acceptedImage = (c: Call, over: Record<string, unknown> = {}) =>
  json(
    staff(45, {
      contentKind: 'photo',
      text: null,
      sendStatus: 'queued',
      externalMessageId: c.headers['x-client-message-id'] ?? uid(50),
      attachments: [imageAttachment(90)],
      ...over,
    }),
    202,
  );
const sends = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${ID}/messages`);
const imageSends = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${ID}/images`);
const retries = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/retry'));
const pageReads = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/conversations/${ID}/messages`);
const field = async () =>
  (await screen.findByRole('textbox', { name: 'Nhập tin nhắn' })) as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: 'Gửi' }) as HTMLButtonElement;
const messageLog = async () => within(await screen.findByRole('log', { name: 'Tin nhắn' }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const deferred = () => {
  let release: (r: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { promise, release: (r: Response) => release(r) };
};

describe('Composer: optimistic send', () => {
  it('sends once on Enter, shows the message at once and keeps one bubble after the 202', async () => {
    const pending = deferred();
    const calls = mockApi(routes({ send: () => pending.promise }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Dạ còn 15h ạ{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body).toEqual({ externalMessageId: uid(50), text: 'Dạ còn 15h ạ' });

    const log = await messageLog();
    const bubble = (await log.findByText('Dạ còn 15h ạ')).closest('[data-slot="message"]');
    expect(within(bubble as HTMLElement).getByText('Đang gửi')).toBeTruthy();
    expect(within(bubble as HTMLElement).getByText('Lan')).toBeTruthy();
    // The box is empty once the bubble shows: the bubble holds the text from here on.
    expect(box.value).toBe('');

    await act(async () => {
      pending.release(
        json(
          staff(45, { sendStatus: 'sent', text: 'Dạ còn 15h ạ', externalMessageId: uid(50) }),
          202,
        ),
      );
    });
    await waitFor(() => expect(box.value).toBe(''));
    expect(await log.findByText('Đã gửi')).toBeTruthy();
    expect(log.getAllByText('Dạ còn 15h ạ')).toHaveLength(1);
    expect(log.queryByText('Đang gửi')).toBeNull();
    expect(sends(calls)).toHaveLength(1);
  });

  it('sends one message for two fast clicks and two Enters', async () => {
    const pending = deferred();
    const calls = mockApi(routes({ send: () => pending.promise }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Chào chị');
    fireEvent.click(sendButton());
    fireEvent.click(sendButton());
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    await settle();
    expect(sends(calls)).toHaveLength(1);
    expect(sendButton().disabled).toBe(true);
    const log = await messageLog();
    expect(log.getAllByText('Chào chị')).toHaveLength(1);
  });

  it('ignores Enter while an IME composes; Shift+Enter is a new line; blank text cannot be sent', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    expect(sendButton().disabled).toBe(true);
    expect(box.getAttribute('placeholder')).toBe(
      'Nhập tin nhắn… (Enter gửi, Shift+Enter xuống dòng)',
    );

    await userEvent.type(box, 'Da');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    // Safari reports an IME's Enter as keyCode 229 without isComposing.
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    await userEvent.type(box, '{Shift>}{Enter}{/Shift}b');
    expect(box.value).toBe('Da\nb');
    await settle();
    expect(sends(calls)).toHaveLength(0);

    fireEvent.change(box, { target: { value: '  \n ' } });
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(box, { key: 'Enter' });
    await settle();
    expect(sends(calls)).toHaveLength(0);
  });

  it('counts code points: 4001 with an emoji is refused, exactly 4000 is sent', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    fireEvent.change(box, { target: { value: 'a'.repeat(3500) } });
    expect(screen.queryByText(/\/4\.000/)).toBeNull();

    fireEvent.change(box, { target: { value: 'a'.repeat(4000) + '😀' } });
    const counter = screen.getByText(/4\.001\/4\.000/);
    expect(counter.closest('[role="status"]')).toBeTruthy();
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(box, { key: 'Enter' });
    await settle();
    expect(sends(calls)).toHaveLength(0);

    // 3999 letters and one emoji: 4000 code points (4001 UTF-16 units).
    const exact = 'a'.repeat(3999) + '😀';
    fireEvent.change(box, { target: { value: exact } });
    expect(screen.getByText(/4\.000\/4\.000/)).toBeTruthy();
    expect(sendButton().disabled).toBe(false);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body.text).toBe(exact);
  });
});

describe('Composer: errors and [Gửi lại]', () => {
  it('a network failure shows "Lỗi"; [Gửi lại] posts again with the same key', async () => {
    let fail = true;
    const calls = mockApi(
      routes({
        send: (c) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : accepted(c)),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Em gửi chị bảng giá{Enter}');
    const log = await messageLog();
    const bubble = (await log.findByText('Em gửi chị bảng giá')).closest('[data-slot="message"]');
    expect(await within(bubble as HTMLElement).findByText('Lỗi')).toBeTruthy();
    // The text lives in the bubble; its [Gửi lại] is the only way to retry it.
    expect(box.value).toBe('');

    fail = false;
    await userEvent.click(within(bubble as HTMLElement).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(2));
    expect(sends(calls)[1]?.body).toEqual({
      externalMessageId: uid(50),
      text: 'Em gửi chị bảng giá',
    });
    expect(await log.findByText('Đang gửi')).toBeTruthy();
    expect(log.queryByText('Lỗi')).toBeNull();
    expect(log.getAllByText('Em gửi chị bảng giá')).toHaveLength(1);
    expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
  });

  it('after a network failure a new text gets a new key and [Gửi lại] keeps the first one', async () => {
    let failNext = true;
    const calls = mockApi(
      routes({
        send: (c) => {
          if (!failNext) return accepted(c);
          failNext = false;
          return Promise.reject(new TypeError('Failed to fetch'));
        },
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Tin thứ nhất{Enter}');
    const log = await messageLog();
    const first = (await log.findByText('Tin thứ nhất')).closest('[data-slot="message"]');
    expect(await within(first as HTMLElement).findByText('Lỗi')).toBeTruthy();
    expect(box.value).toBe('');

    await userEvent.type(box, 'Tin thứ hai{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(2));
    await userEvent.click(within(first as HTMLElement).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(3));
    expect(sends(calls).map((c) => c.body)).toEqual([
      { externalMessageId: uid(50), text: 'Tin thứ nhất' },
      { externalMessageId: uid(51), text: 'Tin thứ hai' },
      { externalMessageId: uid(50), text: 'Tin thứ nhất' },
    ]);
    await waitFor(() => expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull());
    expect(log.getAllByText('Tin thứ nhất')).toHaveLength(1);
  });

  it('a failed send survives a refetch that lacks it, and gives way to its server copy', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let serverCopy = false;
    mockApi(
      routes({
        send: () => Promise.reject(new TypeError('Failed to fetch')),
        messages: () =>
          json(
            pageOf(
              serverCopy
                ? [msg(1), staff(45, { text: 'Tin chưa tới', externalMessageId: uid(50) })]
                : [msg(1)],
            ),
          ),
      }),
    );
    renderScreen(<ConversationView id={ID} />, client);
    await userEvent.type(await field(), 'Tin chưa tới{Enter}');
    const log = await messageLog();
    expect(await log.findByText('Lỗi')).toBeTruthy();

    await act(() => client.invalidateQueries({ queryKey: ['inbox', 'messages', ID] }));
    await act(() => refreshNewestMessages(client, createApiClient(), ID));
    expect(log.getByText('Tin chưa tới')).toBeTruthy();
    expect(log.getByText('Lỗi')).toBeTruthy();
    expect(log.getByRole('button', { name: 'Gửi lại' })).toBeTruthy();

    // The server took it after all: one bubble, the server's state, nothing to retry.
    serverCopy = true;
    await act(() => client.invalidateQueries({ queryKey: ['inbox', 'messages', ID] }));
    await waitFor(() => expect(log.getByText('Đã gửi')).toBeTruthy());
    expect(log.getAllByText('Tin chưa tới')).toHaveLength(1);
    expect(log.queryByText('Lỗi')).toBeNull();
    expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
  });

  it('a 403 or 404 from the send reloads the conversation detail', async () => {
    const calls = mockApi(routes({ send: () => problem(404, 'NOT_FOUND') }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const detailReads = () => calls.filter((c) => c.path === `/conversations/${ID}`).length;
    const before = detailReads();
    await userEvent.type(box, 'Tin ngoài phạm vi{Enter}');
    await waitFor(() => expect(detailReads()).toBe(before + 1));
    const log = await messageLog();
    expect(await log.findByText('Không gửi được tin này.')).toBeTruthy();
    expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
  });

  it('a key reused or a 400 is a final local error, without [Gửi lại]', async () => {
    const calls = mockApi(routes({ send: () => problem(409, 'IDEMPOTENCY_KEY_REUSED') }));
    renderScreen(<ConversationView id={ID} />);
    await userEvent.type(await field(), 'Tin trùng khóa{Enter}');
    const log = await messageLog();
    const bubble = (await log.findByText('Tin trùng khóa')).closest('[data-slot="message"]');
    expect(await within(bubble as HTMLElement).findByText('Lỗi')).toBeTruthy();
    expect(within(bubble as HTMLElement).getByText('Không gửi được tin này.')).toBeTruthy();
    expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
    expect(sends(calls)).toHaveLength(1);
  });

  it('retries a failed server message with a retryable error, and offers nothing for a blocked one', async () => {
    const calls = mockApi(
      routes({
        messages: () =>
          json(
            pageOf([
              msg(1),
              staff(2, { sendStatus: 'failed', sendError: 'temporary', text: 'Tin lỗi tạm' }),
              staff(3, { sendStatus: 'failed', sendError: 'blocked', text: 'Tin bị chặn' }),
            ]),
          ),
        retry: () => json(staff(2, { sendStatus: 'queued', text: 'Tin lỗi tạm' }), 202),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = await messageLog();
    await log.findByText('Tin lỗi tạm');
    const buttons = log.getAllByRole('button', { name: 'Gửi lại' });
    expect(buttons).toHaveLength(1);
    const button = buttons[0] as HTMLElement;
    const bubble = button.closest('[data-slot="message"]') as HTMLElement;
    expect(within(bubble).getByText('Tin lỗi tạm')).toBeTruthy();
    expect(log.getByText('Khách đã chặn hoặc không nhận tin từ Zalo này.')).toBeTruthy();

    await userEvent.click(button);
    await waitFor(() => expect(retries(calls)).toHaveLength(1));
    expect(retries(calls)[0]?.path).toBe(`/messages/${uid(2)}/retry`);
    await waitFor(() => expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull());
    expect(log.getByText('Đang gửi')).toBeTruthy();
    expect(sends(calls)).toHaveLength(0);
  });

  it('reloads the newest page when the API says the message is no longer retryable', async () => {
    const calls = mockApi(
      routes({
        messages: () =>
          json(pageOf([staff(2, { sendStatus: 'failed', sendError: 'rate_limited' })])),
        retry: () => problem(409, 'MESSAGE_NOT_RETRYABLE'),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = await messageLog();
    await userEvent.click(await log.findByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(retries(calls)).toHaveLength(1));
    await waitFor(() => expect(pageReads(calls)).toHaveLength(2));
    expect(new URLSearchParams(pageReads(calls)[1]?.search).has('cursor')).toBe(false);
  });

  it('"unknown": [Gửi lại] asks first; confirming sends a new message with a new key', async () => {
    const calls = mockApi(
      routes({
        messages: () =>
          json(
            pageOf([
              msg(1),
              staff(2, { sendStatus: 'unknown', text: 'Tin chưa rõ', externalMessageId: uid(22) }),
            ]),
          ),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const log = await messageLog();
    await userEvent.click(await log.findByRole('button', { name: 'Gửi lại' }));
    let dialog = await screen.findByRole('dialog', { name: 'Gửi lại tin này?' });
    expect(
      within(dialog).getByText('Tin có thể đã tới khách. Gửi lại sẽ tạo tin mới.'),
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await settle();
    expect(sends(calls)).toHaveLength(0);
    expect(retries(calls)).toHaveLength(0);

    await userEvent.click(log.getByRole('button', { name: 'Gửi lại' }));
    dialog = await screen.findByRole('dialog', { name: 'Gửi lại tin này?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gửi tin mới' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    const body = sends(calls)[0]?.body;
    expect(body?.externalMessageId).toBe(uid(50));
    expect(body?.externalMessageId).not.toBe(uid(22));
    expect(body?.text).toBe('Tin chưa rõ');
    expect(retries(calls)).toHaveLength(0);
  });
});

describe('Composer: image sending', () => {
  const NativeRequest = Request;
  const NativeURL = URL;
  let previews = 0;
  const createObjectURL = vi.fn(() => `blob:image-preview-${++previews}`);
  const revokeObjectURL = vi.fn();
  beforeEach(() => {
    previews = 0;
    vi.stubGlobal('File', NodeFile);
    vi.stubGlobal(
      'Request',
      class extends NativeRequest {
        constructor(input: RequestInfo | URL, init?: RequestInit) {
          super(
            typeof input === 'string' ? new NativeURL(input, window.location.origin) : input,
            init,
          );
        }
      },
    );
    vi.stubGlobal(
      'URL',
      class extends NativeURL {
        static override createObjectURL = createObjectURL;
        static override revokeObjectURL = revokeObjectURL;
      },
    );
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
  });
  const png = () =>
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], 'anh.png', {
      type: 'image/png',
    });
  const picker = () => {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    return input;
  };

  it('sends one image as raw bytes with the client key, previews it, and replaces it with the server copy', async () => {
    const pending = deferred();
    const calls = mockApi(routes({ image: () => pending.promise }));
    renderScreen(<ConversationView id={ID} />);
    await field();
    const file = png();
    fireEvent.change(picker(), { target: { files: [file] } });
    expect(screen.getByAltText('Ảnh sẽ gửi')).toBeTruthy();
    expect(screen.getByText('anh.png')).toBeTruthy();
    fireEvent.click(sendButton());
    await waitFor(() => expect(imageSends(calls)).toHaveLength(1));
    const call = imageSends(calls)[0]!;
    expect(call.headers['x-client-message-id']).toBe(uid(50));
    expect(call.headers['content-type']).toBe('image/png');
    expect(call.bytes).toEqual(new Uint8Array(await file.arrayBuffer()));
    expect(sends(calls)).toHaveLength(0);
    const log = await messageLog();
    const bubble = (await log.findByAltText('Ảnh khách gửi')).closest(
      '[data-slot="message"]',
    ) as HTMLElement;
    expect(within(bubble).getByText('Đang gửi')).toBeTruthy();

    await act(async () => {
      pending.release(acceptedImage(call, { sendStatus: 'sent' }));
    });
    await waitFor(() => expect(log.queryByText('Đang gửi')).toBeNull());
    expect(log.getByText('Đã gửi')).toBeTruthy();
    expect(log.getAllByAltText('Ảnh khách gửi')).toHaveLength(1);
    expect(screen.queryByText('anh.png')).toBeNull();
    expect(imageSends(calls)).toHaveLength(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image-preview-2');
  });

  it('sends the image first, then the typed text as a second message', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    fireEvent.change(picker(), { target: { files: [png()] } });
    await userEvent.type(box, 'Kèm chú thích{Enter}');
    await waitFor(() => expect(imageSends(calls)).toHaveLength(1));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    const posts = calls.filter(
      (c) =>
        c.method === 'POST' &&
        (c.path === `/conversations/${ID}/images` || c.path === `/conversations/${ID}/messages`),
    );
    expect(posts.map((c) => c.path)).toEqual([
      `/conversations/${ID}/images`,
      `/conversations/${ID}/messages`,
    ]);
    expect(imageSends(calls)[0]?.headers['x-client-message-id']).toBe(uid(50));
    expect(sends(calls)[0]?.body).toEqual({ externalMessageId: uid(51), text: 'Kèm chú thích' });
  });

  it('refuses an unsupported image locally and allows removing a picked image', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    await field();
    fireEvent.change(picker(), {
      target: { files: [new File(['x'], 'logo.svg', { type: 'image/svg+xml' })] },
    });
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('Chỉ gửi được ảnh JPG, PNG, GIF hoặc WebP.'),
    );
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(picker(), { target: { files: [png()] } });
    await screen.findByAltText('Ảnh sẽ gửi');
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ ảnh' }));
    expect(screen.queryByAltText('Ảnh sẽ gửi')).toBeNull();
    expect(sendButton().disabled).toBe(true);
    expect(imageSends(calls)).toHaveLength(0);
  });

  it('still sends typed text after refusing an invalid image', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    fireEvent.change(picker(), {
      target: { files: [new File(['x'], 'logo.svg', { type: 'image/svg+xml' })] },
    });
    await screen.findByRole('alert');
    await userEvent.type(box, 'Chỉ gửi chữ{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body).toEqual({
      externalMessageId: uid(50),
      text: 'Chỉ gửi chữ',
    });
    expect(imageSends(calls)).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a network failure keeps the image and [Gửi lại] posts the same key and file', async () => {
    let fail = true;
    const calls = mockApi(
      routes({
        image: (c) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : acceptedImage(c)),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    await field();
    const file = png();
    fireEvent.change(picker(), { target: { files: [file] } });
    fireEvent.click(sendButton());
    const log = await messageLog();
    const bubble = (await log.findByAltText('Ảnh khách gửi')).closest(
      '[data-slot="message"]',
    ) as HTMLElement;
    expect(await within(bubble).findByText('Lỗi')).toBeTruthy();
    fail = false;
    await userEvent.click(within(bubble).getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(imageSends(calls)).toHaveLength(2));
    expect(imageSends(calls)[1]?.headers['x-client-message-id']).toBe(uid(50));
    expect(imageSends(calls)[1]?.bytes).toEqual(imageSends(calls)[0]?.bytes);
    await waitFor(() => expect(log.queryByText('Lỗi')).toBeNull());
    expect(log.getAllByAltText('Ảnh khách gửi')).toHaveLength(1);
  });
});

describe('Composer: who may send', () => {
  it('a 409 CHANNEL_ACCOUNT_REMOVED locks the composer and drops the temporary message', async () => {
    const calls = mockApi(routes({ send: () => problem(409, 'CHANNEL_ACCOUNT_REMOVED') }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Tin sau khi gỡ{Enter}');
    expect(await screen.findByText('Zalo của cơ sở đã gỡ, không gửi được')).toBeTruthy();
    expect(box.disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    const log = await messageLog();
    await waitFor(() => expect(log.queryByText('Tin sau khi gỡ')).toBeNull());
    expect(sends(calls)).toHaveLength(1);
  });

  it('a removed account in the detail locks the composer from the start, without [Gửi lại]', async () => {
    const calls = mockApi(
      routes({
        detail: () =>
          json(
            detailOf({
              channelAccount: {
                id: uid(40),
                displayName: 'Hoa Mai Q1',
                removed: true,
                needsReconnect: false,
              },
            }),
          ),
        messages: () =>
          json(
            pageOf([
              msg(1),
              staff(2, { sendStatus: 'failed', sendError: 'temporary', text: 'Tin lỗi tạm' }),
            ]),
          ),
      }),
    );
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const log = await messageLog();
    await log.findByText('Tin lỗi tạm');
    expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
    // "Xong" does not send anything: it stays.
    expect(screen.getByRole('button', { name: 'Xong' })).toBeTruthy();
    expect(box.disabled).toBe(true);
    expect(screen.getByText('Zalo của cơ sở đã gỡ, không gửi được')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'Thử gửi' } });
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.submit(box.closest('form') as HTMLFormElement);
    await settle();
    expect(sends(calls)).toHaveLength(0);
  });

  it('canSend false: no composer, no "Xong", no [Gửi lại]; the queue sentence from the queue tab', async () => {
    const failed = () =>
      json(
        pageOf([
          msg(1),
          staff(2, { sendStatus: 'failed', sendError: 'temporary', text: 'Tin lỗi tạm' }),
          staff(3, { sendStatus: 'unknown', text: 'Tin chưa rõ' }),
        ]),
      );
    mockApi(routes({ detail: () => json(detailOf({ canSend: false })), messages: failed }));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Bạn chỉ có quyền xem hội thoại này')).toBeTruthy();
    const log = await messageLog();
    await log.findByText('Tin lỗi tạm');
    expect(document.querySelector('textarea')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xong' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gửi lại' })).toBeNull();
    expect(screen.queryByText(/Khách đang chờ phân công/)).toBeNull();
    cleanup();

    nav.search = 'tab=unassigned';
    mockApi(routes({ detail: () => json(detailOf({ canSend: false })), messages: failed }));
    renderScreen(<ConversationView id={ID} />);
    expect(
      await screen.findByText('Khách đang chờ phân công. Quản lý cơ sở sẽ phân công khách này.'),
    ).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('Conversation: "Xong"', () => {
  it('marks the conversation done and patches the header and the list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />, client);
    await field();
    // Seeded after signing in (which clears the cache): the list row the result patches.
    await act(() => {
      client.setQueryData(['inbox', 'list', { tab: 'all' }], {
        pages: [{ items: [listRow], nextCursor: null }],
        pageParams: [undefined],
      });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Xong' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === `/conversations/${ID}/done`)).toHaveLength(1),
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xong' })).toBeNull());
    expect(document.querySelector('header')?.textContent).toContain('✓ Xong');
    const list = client.getQueryData<{ pages: { items: { status: string }[] }[] }>([
      'inbox',
      'list',
      { tab: 'all' },
    ]);
    expect(list?.pages[0]?.items[0]?.status).toBe('done');
  });

  it('shows no "Xong" button for a conversation already done', async () => {
    mockApi(routes({ detail: () => json(detailOf({ status: 'done' })) }));
    renderScreen(<ConversationView id={ID} />);
    await field();
    expect(screen.queryByRole('button', { name: 'Xong' })).toBeNull();
    expect(document.querySelector('header')?.textContent).toContain('✓ Xong');
  });
});

/** What a console call would print of one argument: its string form and its JSON. */
const printed = (value: unknown) => {
  let asJson: string;
  try {
    asJson = JSON.stringify(value) ?? '';
  } catch {
    asJson = '';
  }
  return `${String(value)} ${asJson}`;
};

describe('Composer: the text stays out of the console', () => {
  it('never hands the typed text to console.*', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name),
    );
    try {
      const secret = 'Bí mật 0912 345 678';
      let fail = true;
      mockApi(
        routes({
          send: (c) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : accepted(c)),
        }),
      );
      renderScreen(<ConversationView id={ID} />);
      await userEvent.type(await field(), `${secret}{Enter}`);
      const log = await messageLog();
      fail = false;
      await userEvent.click(await log.findByRole('button', { name: 'Gửi lại' }));
      await waitFor(() => expect(log.queryByRole('button', { name: 'Gửi lại' })).toBeNull());
      for (const spy of spies) {
        for (const args of spy.mock.calls) {
          expect(args.map(printed).join(' ')).not.toContain(secret);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('Composer: the Zalo account needs a new QR scan', () => {
  const down = () =>
    json(
      detailOf({
        channelAccount: {
          id: uid(40),
          displayName: 'Hoa Mai Q1',
          removed: false,
          needsReconnect: true,
        },
      }),
    );

  it('says so, keeps the draft and posts nothing when "Gửi" or Enter is pressed', async () => {
    const calls = mockApi(routes({ detail: down, messages: () => json(pageOf([msg(1)])) }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const sentence = /Hoa Mai Q1 đang mất kết nối/;
    expect(screen.getByText(sentence)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await userEvent.type(box, 'Chào chị{Enter}');
    expect(screen.getAllByText(sentence).length).toBeGreaterThan(1);
    expect((box as HTMLTextAreaElement).value).toBe('Chào chị');
    expect(sends(calls)).toHaveLength(0);
  });
});

describe('Composer: the server refuses because the account dropped meanwhile', () => {
  const refused = () => problem(409, 'CHANNEL_ACCOUNT_DISCONNECTED');

  it('a new text leaves no failed bubble and goes back into the composer', async () => {
    mockApi(routes({ send: refused }));
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Chào chị{Enter}');
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe('Chào chị'));
    const log = await messageLog();
    expect(log.queryByText('Chào chị')).toBeNull();
  });

  it('keeps both the refused text and what was typed meanwhile', async () => {
    let release: (response: Response) => void = () => undefined;
    mockApi(routes({ send: () => new Promise<Response>((done) => (release = done)) }));
    renderScreen(<ConversationView id={ID} />);
    const box = (await field()) as HTMLTextAreaElement;
    await userEvent.type(box, 'Chào chị{Enter}');
    await waitFor(() => expect(box.value).toBe(''));
    await userEvent.type(box, 'Mai chị ghé nhé');
    release(refused());
    await waitFor(() => expect(box.value).toBe('Chào chị\nMai chị ghé nhé'));
  });

  it('[Gửi lại] after a network failure keeps the bubble, so nothing is lost', async () => {
    let posts = 0;
    mockApi(
      routes({ send: () => (++posts === 1 ? problem(503, 'SERVICE_UNAVAILABLE') : refused()) }),
    );
    renderScreen(<ConversationView id={ID} />);
    await userEvent.type(await field(), 'Chào chị{Enter}');
    const log = await messageLog();
    await userEvent.click(await log.findByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(posts).toBe(2));
    expect(log.getByText('Chào chị')).toBeTruthy();
    expect(log.getByRole('button', { name: 'Gửi lại' })).toBeTruthy();
  });
});
