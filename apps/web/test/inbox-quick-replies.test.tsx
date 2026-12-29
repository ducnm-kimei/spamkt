// @vitest-environment jsdom
// S3-17g; US-INB-13, US-INB-10; brainstorm §3.7; invariants 2, 6, 7: the "Tin mẫu" picker only
// inserts server-rendered text (a send stays POST /conversations/{id}/messages), the queue
// first-reply hint, and the notice after losing the race. The API is a scripted fetch.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/hop-chat',
  useParams: () => ({}),
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => polyfillDialog());
beforeEach(() => vi.stubGlobal('ResizeObserver', ResizeObserverStub));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const ME_ID = uid(1);
const me = {
  user: { id: ME_ID, fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: { 'chat.view': ALL, 'chat.send': ALL },
};
const ID = uid(60);
const detailOf = (canSend: boolean) => ({
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: uid(70),
  name: 'Chị Thu Hà',
  avatarName: 'Chị Thu Hà',
  status: 'open',
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-02T02:41:00.000Z',
  lastMessagePreview: 'Chị ơi',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
  statusAt: '2026-11-02T02:30:00.000Z',
  canSend,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: {
    id: uid(70),
    displayName: 'Thu Hà',
    optedOut: false,
    phone: '09xx xxx 123',
  },
});
const reply = (n: number, title: string, text: string, extra: Record<string, unknown> = {}) => ({
  id: uid(n),
  branchId: null,
  branchName: null,
  title,
  text,
  missing: [],
  tooLong: false,
  ...extra,
});
const GREET = reply(30, 'Chào khách mới', 'Dạ chào chị Thu Hà ạ.');
const REMIND = reply(31, 'Nhắc lịch hẹn', 'Lịch hẹn của chị là  .', { missing: ['gio_hen'] });
const LONG = reply(32, 'Bảng giá dài', '', { tooLong: true });
const sale = (userId: string) => ({
  userId,
  name: 'Ai đó',
  kind: 'sale',
  mode: 'auto',
  assignedAt: '2026-11-12T03:00:00.000Z',
});

interface Options {
  canSend?: boolean;
  quickReplies?: () => Response;
  /** The assignee lists returned by the 1st, 2nd, … GET (the last repeats). */
  assignees?: unknown[][];
}
function routes(options: Options = {}) {
  let reads = 0;
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return json(detailOf(options.canSend ?? true));
    if (c.path === `/conversations/${ID}/messages` && c.method === 'POST')
      return json(
        {
          id: uid(45),
          conversationId: ID,
          direction: 'outbound',
          sendStatus: 'queued',
          text: c.body.text,
          externalMessageId: c.body.externalMessageId,
          attachments: [],
          sentAt: '2026-11-12T03:00:00.000Z',
        },
        202,
      );
    if (c.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/notes`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/quick-replies`)
      return options.quickReplies?.() ?? json({ items: [GREET, REMIND, LONG] });
    if (c.path === `/conversations/${ID}/assignees`) {
      const lists = options.assignees ?? [[]];
      const items = lists[Math.min(reads, lists.length - 1)] ?? [];
      reads += 1;
      return json({ items, canAssign: false });
    }
    if (c.path === `/conversations/${ID}/read` && c.method === 'POST')
      return json({ conversationId: ID, lastReadAt: '2026-11-02T02:50:00.000Z', unreadCount: 0 });
    return undefined;
  };
}
const sends = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${ID}/messages`);
const listReads = (calls: Call[]) =>
  calls.filter((c) => c.path === `/conversations/${ID}/quick-replies`);
const field = async () => (await screen.findByLabelText('Nhập tin nhắn')) as HTMLTextAreaElement;
const openPicker = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Tin mẫu' }));
  return screen.findByRole('dialog', { name: 'Tin mẫu' });
};
const HINT = 'Bạn trả lời sẽ trở thành người phụ trách khách này.';

describe('Quick-reply picker', () => {
  it('has no "Tin mẫu" button when the viewer cannot send (read only)', async () => {
    mockApi(routes({ canSend: false }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText('Bạn chỉ có quyền xem hội thoại này');
    expect(screen.queryByRole('button', { name: 'Tin mẫu' })).toBeNull();
  });

  it('asks the API for the list once, only when opened', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    await field();
    expect(listReads(calls)).toHaveLength(0);
    const dialog = await openPicker();
    await within(dialog).findByText('Chào khách mới');
    expect(listReads(calls)).toHaveLength(1);
    expect(within(dialog).getByText('Toàn spa')).toBeTruthy();
  });

  it('inserts the text into the box and sends nothing', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const dialog = await openPicker();
    await userEvent.click(await within(dialog).findByRole('button', { name: /Chào khách mới/ }));
    await waitFor(() => expect(box.value).toBe('Dạ chào chị Thu Hà ạ.'));
    expect(sends(calls)).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it('then sends through POST …/messages like any message', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    await field();
    const dialog = await openPicker();
    await userEvent.click(await within(dialog).findByRole('button', { name: /Chào khách mới/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body.text).toBe('Dạ chào chị Thu Hà ạ.');
  });

  it('asks before inserting a text with {gio_hen} left empty: "Hủy" does not insert', async () => {
    mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const dialog = await openPicker();
    await userEvent.click(await within(dialog).findByRole('button', { name: /Nhắc lịch hẹn/ }));
    await screen.findByText('Chưa có lịch hẹn: {gio_hen} để trống.');
    await userEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(box.value).toBe('');
  });

  it('"Vẫn chèn" inserts the text with {gio_hen} left empty', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const dialog = await openPicker();
    await userEvent.click(await within(dialog).findByRole('button', { name: /Nhắc lịch hẹn/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Vẫn chèn' }));
    await waitFor(() => expect(box.value).toBe(REMIND.text));
    expect(sends(calls)).toHaveLength(0);
  });

  it('locks a text that is too long once filled', async () => {
    mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    const dialog = await openPicker();
    const row = await within(dialog).findByRole('button', { name: /Bảng giá dài/ });
    expect((row as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText('Tin mẫu quá dài sau khi điền biến')).toBeTruthy();
    await userEvent.click(row);
    expect(box.value).toBe('');
  });

  it('searches by title, without accents', async () => {
    mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const dialog = await openPicker();
    await within(dialog).findByText('Chào khách mới');
    await userEvent.type(
      within(dialog).getByRole('searchbox', { name: 'Tìm theo tiêu đề' }),
      'lich',
    );
    expect(within(dialog).queryByText('Chào khách mới')).toBeNull();
    expect(within(dialog).getByText('Nhắc lịch hẹn')).toBeTruthy();
  });

  it('says so when there is no quick reply', async () => {
    mockApi(routes({ quickReplies: () => json({ items: [] }) }));
    renderScreen(<ConversationView id={ID} />);
    const dialog = await openPicker();
    await within(dialog).findByText('Chưa có tin mẫu.');
  });

  it('offers a retry when the list cannot be read', async () => {
    mockApi(routes({ quickReplies: () => problem(500, 'INTERNAL') }));
    renderScreen(<ConversationView id={ID} />);
    const dialog = await openPicker();
    await within(dialog).findByRole('button', { name: 'Thử lại' });
  });
});

describe('Queue first-reply hint', () => {
  it('shows the hint when the customer has no sale', async () => {
    mockApi(routes({ assignees: [[]] }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText(HINT);
  });

  it('hides the hint in "Nội bộ" mode', async () => {
    mockApi(routes({ assignees: [[]] }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText(HINT);
    await userEvent.click(screen.getByRole('button', { name: 'Nội bộ' }));
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('has no hint when a sale is already assigned', async () => {
    const calls = mockApi(routes({ assignees: [[sale(uid(9))]] }));
    renderScreen(<ConversationView id={ID} />);
    await field();
    await waitFor(() =>
      expect(calls.some((c) => c.path === `/conversations/${ID}/assignees`)).toBe(true),
    );
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('has no hint when the viewer cannot send (read-only sentence stays)', async () => {
    mockApi(routes({ canSend: false, assignees: [[]] }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText('Bạn chỉ có quyền xem hội thoại này');
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('tells when another person became the sale after the send', async () => {
    mockApi(routes({ assignees: [[], [sale(uid(9))]] }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText(HINT);
    await userEvent.type(await field(), 'Dạ chào chị{Enter}');
    await screen.findByText('Khách đã có người phụ trách khác');
  });

  it('says nothing when I became the sale', async () => {
    const calls = mockApi(routes({ assignees: [[], [sale(ME_ID)]] }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByText(HINT);
    await userEvent.type(await field(), 'Dạ chào chị{Enter}');
    await waitFor(() =>
      expect(calls.filter((c) => c.path === `/conversations/${ID}/assignees`)).toHaveLength(2),
    );
    expect(screen.queryByText('Khách đã có người phụ trách khác')).toBeNull();
  });
});
