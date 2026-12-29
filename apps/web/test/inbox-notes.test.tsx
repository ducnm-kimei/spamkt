// @vitest-environment jsdom
// S3-17e; US-INB-11; brainstorm §3.5; invariants 2 and 7: internal notes in the conversation thread.
// The API is a scripted fetch; the hub is a manual emitter. Display only: the API scopes and
// checks every read and delete again.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { MouseEvent, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import userEvent from '@testing-library/user-event';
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
const at = (minute: number, second = 0) =>
  new Date(Date.UTC(2026, 10, 2, 2, minute, second)).toISOString();
const detail = {
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: null,
  name: 'Chị Thu Hà',
  avatarName: 'Chị Thu Hà',
  status: 'open',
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
  customer: null,
};
const msg = (n: number) => ({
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
});
const NOTE = uid(80);
const noteOf = (over: Record<string, unknown> = {}) => ({
  id: NOTE,
  conversationId: ID,
  createdAt: at(5, 30),
  author: { id: uid(4), name: 'Quản Lý' },
  body: 'Khách dị ứng phấn',
  deleted: false,
  canDelete: false,
  mentions: [],
  ...over,
});

function open(
  options: {
    messages?: unknown[];
    notes?: unknown[];
    notesResponse?: () => Response;
    del?: () => Response | undefined;
  } = {},
) {
  const calls = mockApi((c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return json(detail);
    if (c.path === `/conversations/${ID}/messages`)
      return json({ items: options.messages ?? [msg(6), msg(5)], nextCursor: null });
    if (c.path === `/conversations/${ID}/notes` && c.method === 'GET')
      return options.notesResponse?.() ?? json({ items: options.notes ?? [], nextCursor: null });
    if (c.path === `/conversations/${ID}/notes/${NOTE}` && c.method === 'DELETE')
      return options.del?.();
    if (c.path === `/conversations/${ID}/read`)
      return json({ conversationId: ID, lastReadAt: at(50), unreadCount: 0 });
    if (c.path === '/channel-accounts/status')
      return json({ items: [], nextCursor: null, asOf: at(59) });
    return undefined;
  });
  renderScreen(<ConversationView id={ID} />);
  return calls;
}
const logOf = async () => within(await screen.findByRole('log', { name: 'Tin nhắn' }));

describe('Internal notes in the thread', () => {
  it('shows a note between two messages by time, with the internal footer', async () => {
    open({ notes: [noteOf()] });
    const log = await logOf();
    const body = await log.findByText('Khách dị ứng phấn');
    const rows = [...document.querySelectorAll('[data-index]')].map((row) => row.textContent ?? '');
    const at5 = rows.findIndex((t) => t.includes('Tin 5'));
    const atNote = rows.findIndex((t) => t.includes('Khách dị ứng phấn'));
    const at6 = rows.findIndex((t) => t.includes('Tin 6'));
    expect(at5).toBeGreaterThanOrEqual(0);
    expect(atNote).toBeGreaterThan(at5);
    expect(at6).toBeGreaterThan(atNote);
    const footer = body.closest('div')?.textContent ?? '';
    expect(footer).toContain('Quản Lý');
    expect(footer).toContain('Ghi chú nội bộ · khách không thấy');
    expect(document.getElementById(`note-${NOTE}`)).toBeTruthy();
  });

  it('shows a deleted note as "Ghi chú đã xóa" without its body or a button', async () => {
    open({ notes: [noteOf({ deleted: true, body: null, canDelete: true })] });
    const log = await logOf();
    expect(await log.findByText('Ghi chú đã xóa')).toBeTruthy();
    expect(log.queryByText('Khách dị ứng phấn')).toBeNull();
    expect(log.queryByRole('button', { name: 'Xóa' })).toBeNull();
  });

  it('shows the body as plain text, never as HTML', async () => {
    open({ notes: [noteOf({ body: 'Gọi <b>x</b> nhé' })] });
    const log = await logOf();
    expect(await log.findByText('Gọi <b>x</b> nhé')).toBeTruthy();
    expect(document.querySelector('[data-index] b')).toBeNull();
  });

  it('sets the mentioned names bold', async () => {
    open({
      notes: [
        noteOf({
          body: 'Nhờ @An Nhi xem giúp',
          mentions: [{ userId: uid(7), name: 'An Nhi' }],
        }),
      ],
    });
    await logOf();
    const bold = await screen.findByText('@An Nhi');
    expect(bold.tagName).toBe('STRONG');
  });

  it('has no delete button without canDelete', async () => {
    open({ notes: [noteOf({ canDelete: false })] });
    const log = await logOf();
    await log.findByText('Khách dị ứng phấn');
    expect(log.queryByRole('button', { name: 'Xóa' })).toBeNull();
  });

  it('deletes after the confirmation and then shows the deleted note', async () => {
    const calls = open({ notes: [noteOf({ canDelete: true })], del: () => undefined });
    const log = await logOf();
    await userEvent.click(await log.findByRole('button', { name: 'Xóa' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Xóa ghi chú này?')).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(dialog.getByRole('button', { name: 'Xóa' }));
    await waitFor(() =>
      expect(
        calls.filter(
          (c) => c.method === 'DELETE' && c.path === `/conversations/${ID}/notes/${NOTE}`,
        ),
      ).toHaveLength(1),
    );
    expect(await log.findByText('Ghi chú đã xóa')).toBeTruthy();
    expect(log.queryByText('Khách dị ứng phấn')).toBeNull();
  });

  it('says the window passed on 409 NOTE_DELETE_EXPIRED and reads the notes again', async () => {
    const calls = open({
      notes: [noteOf({ canDelete: true })],
      del: () => problem(409, 'NOTE_DELETE_EXPIRED'),
    });
    const log = await logOf();
    await userEvent.click(await log.findByRole('button', { name: 'Xóa' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xóa' }),
    );
    expect(await screen.findByText('Đã quá 15 phút, không xóa được ghi chú.')).toBeTruthy();
    const reads = () =>
      calls.filter((c) => c.method === 'GET' && c.path === `/conversations/${ID}/notes`);
    await waitFor(() => expect(reads().length).toBeGreaterThan(1));
  });

  it('says it could not delete on another failure', async () => {
    open({ notes: [noteOf({ canDelete: true })], del: () => problem(500, 'INTERNAL_ERROR') });
    const log = await logOf();
    await userEvent.click(await log.findByRole('button', { name: 'Xóa' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xóa' }),
    );
    expect(await screen.findByText('Không xóa được ghi chú.')).toBeTruthy();
  });

  it('keeps the messages when the notes cannot be read, with a retry', async () => {
    open({ notesResponse: () => json({}, 500) });
    const log = await logOf();
    expect(await log.findByText('Tin 5')).toBeTruthy();
    expect(await screen.findByText('Không tải được ghi chú.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });

  it('does not keep re-reading older notes after that read failed', async () => {
    let olderReads = 0;
    const calls = mockApi((c: Call) => {
      if (c.path === '/me') return json(me);
      if (c.path === `/conversations/${ID}`) return json(detail);
      if (c.path === `/conversations/${ID}/messages`)
        return json({ items: [msg(6), msg(5)], nextCursor: null });
      if (c.path === `/conversations/${ID}/notes` && c.method === 'GET') {
        if (!c.search.includes('cursor=')) return json({ items: [noteOf()], nextCursor: 'older' });
        olderReads += 1;
        return json({}, 500);
      }
      if (c.path === `/conversations/${ID}/read`)
        return json({ conversationId: ID, lastReadAt: at(50), unreadCount: 0 });
      if (c.path === '/channel-accounts/status')
        return json({ items: [], nextCursor: null, asOf: at(59) });
      return undefined;
    });
    renderScreen(<ConversationView id={ID} />);
    await (await logOf()).findByText('Khách dị ứng phấn');
    await waitFor(() => expect(olderReads).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(olderReads).toBeLessThanOrEqual(2);
    expect(calls).toBeTruthy();
  });

  it('scrolls to the note named by ?note= once the row exists', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => msg(30 - i));
    nav.search = `note=${NOTE}`;
    open({ messages, notes: [noteOf({ createdAt: at(10, 30) })] });
    const log = await screen.findByRole('log', { name: 'Tin nhắn' });
    // Rows: history, day, Tin 1..10, the note (index 12) ...; 40 px each, a 600 px view. At the
    // bottom the scroll would be 720; centred on the note it is about 200.
    await waitFor(() => expect(document.getElementById(`note-${NOTE}`)).toBeTruthy());
    await waitFor(() => {
      expect(log.scrollTop).toBeGreaterThan(0);
      expect(log.scrollTop).toBeLessThan(500);
    });
  });
});
