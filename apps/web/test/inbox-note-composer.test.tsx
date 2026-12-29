// @vitest-environment jsdom
// S3-17f; US-INB-11, US-INB-12; brainstorm §3.6; invariants 2, 6, 7: the "Nội bộ" composer. A note is
// saved only through POST /conversations/{id}/notes, never through the message send route; the @
// suggestions come only from GET /conversations/{id}/mentionable. The API is a scripted fetch.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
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
const me = {
  user: { id: uid(1), fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: { 'chat.view': ALL, 'chat.send': ALL },
};
const ID = uid(60);
const HUONG = { userId: uid(81), name: 'Hương' };
const HUNG = { userId: uid(82), name: 'Hưng' };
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
const savedNote = (c: Call) => ({
  id: uid(90),
  conversationId: ID,
  createdAt: '2026-11-02T02:50:00.000Z',
  author: { id: uid(1), name: 'Lan' },
  body: c.body.body,
  deleted: false,
  canDelete: true,
  mentions: [],
});

interface Options {
  canSend?: boolean;
  mentionable?: (c: Call) => Response;
  createNote?: (c: Call) => Response;
}
function routes(options: Options = {}) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return json(detailOf(options.canSend ?? true));
    if (c.path === `/conversations/${ID}/messages` && c.method === 'POST')
      return json(
        {
          id: uid(45),
          conversationId: ID,
          direction: 'out',
          sendStatus: 'queued',
          text: c.body.text,
          externalMessageId: c.body.externalMessageId,
          attachments: [],
          sentAt: '2026-11-12T03:00:00.000Z',
        },
        202,
      );
    if (c.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/notes` && c.method === 'POST')
      return options.createNote?.(c) ?? json(savedNote(c), 201);
    if (c.path === `/conversations/${ID}/notes`) return json({ items: [], nextCursor: null });
    if (c.path === `/conversations/${ID}/mentionable`)
      return options.mentionable?.(c) ?? json({ items: [HUNG, HUONG] });
    if (c.path === `/conversations/${ID}/read` && c.method === 'POST')
      return json({ conversationId: ID, lastReadAt: '2026-11-02T02:50:00.000Z', unreadCount: 0 });
    return undefined;
  };
}
const noteSaves = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${ID}/notes`);
const messageSends = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === `/conversations/${ID}/messages`);
const suggestions = (calls: Call[]) =>
  calls.filter((c) => c.path === `/conversations/${ID}/mentionable`);
const field = async () => (await screen.findByLabelText('Nhập tin nhắn')) as HTMLTextAreaElement;
const noteMode = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Nội bộ' }));
  return field();
};

describe('Composer: "Nội bộ" mode', () => {
  it('has no "Nội bộ" button when the viewer cannot send (read only)', async () => {
    mockApi(routes({ canSend: false }));
    renderScreen(<ConversationView id={ID} />);
    expect(await screen.findByText('Bạn chỉ có quyền xem hội thoại này')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Nội bộ' })).toBeNull();
  });

  it('switches to the note look; each mode keeps its own draft', async () => {
    mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    expect(screen.getByRole('button', { name: 'Trả lời' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await userEvent.type(box, 'Nháp trả lời');
    await userEvent.click(screen.getByRole('button', { name: 'Nội bộ' }));
    expect(box.getAttribute('placeholder')).toBe('Ghi chú nội bộ, khách hàng không thấy…');
    expect(screen.getByRole('button', { name: 'Nội bộ' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: 'Lưu ghi chú' })).toBeTruthy();
    expect(box.value).toBe('');
    await userEvent.type(box, 'Nháp ghi chú');
    await userEvent.click(screen.getByRole('button', { name: 'Trả lời' }));
    expect(screen.getByRole('button', { name: 'Gửi' })).toBeTruthy();
    expect(box.value).toBe('Nháp trả lời');
    await userEvent.click(screen.getByRole('button', { name: 'Nội bộ' }));
    expect(box.value).toBe('Nháp ghi chú');
  });

  it('never sends a note to the customer: note text, then Trả lời, then Enter', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Khách khó tính, đừng nói');
    await userEvent.click(screen.getByRole('button', { name: 'Trả lời' }));
    expect(box.value).toBe('');
    await userEvent.type(box, '{Enter}');
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(messageSends(calls)).toHaveLength(0);
    expect(noteSaves(calls)).toHaveLength(0);
  });

  it('clears the save error (and "Thử lại") on a mode change or an edit', async () => {
    mockApi(routes({ createNote: () => problem(500, 'INTERNAL') }));
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Một{Enter}');
    expect(await screen.findByText('Chưa lưu được ghi chú.')).toBeTruthy();
    await userEvent.type(box, ' hai');
    expect(screen.queryByText('Chưa lưu được ghi chú.')).toBeNull();
    await userEvent.type(box, '{Enter}');
    expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Trả lời' }));
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('Enter saves exactly one note through POST /notes and never through /messages', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Khách muốn đổi giờ{Enter}');
    await waitFor(() => expect(noteSaves(calls)).toHaveLength(1));
    expect(noteSaves(calls)[0]?.body).toEqual({ body: 'Khách muốn đổi giờ', mentionUserIds: [] });
    await waitFor(() => expect(box.value).toBe(''));
    expect(messageSends(calls)).toHaveLength(0);
  });

  it('suggests colleagues after "@Hư" (debounced), ↓ + Enter picks, and the id is sent', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, '@Hư');
    await waitFor(() => expect(suggestions(calls).at(-1)?.search).toBe('?q=H%C6%B0'));
    expect(suggestions(calls).every((c) => c.search === '?q=H%C6%B0')).toBe(true);
    const list = await screen.findByRole('listbox');
    expect(box.getAttribute('role')).toBe('combobox');
    expect(box.getAttribute('aria-expanded')).toBe('true');
    expect(box.getAttribute('aria-controls')).toBe(list.id);
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Hưng', 'Hương']);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{ArrowDown}');
    expect(box.getAttribute('aria-activedescendant')).toBe(options[1]?.id);
    await userEvent.keyboard('{Enter}');
    expect(box.value).toBe('@Hương ');
    expect(noteSaves(calls)).toHaveLength(0);
    await userEvent.type(box, 'xem giúp{Enter}');
    await waitFor(() => expect(noteSaves(calls)).toHaveLength(1));
    expect(noteSaves(calls)[0]?.body).toEqual({
      body: '@Hương xem giúp',
      mentionUserIds: [HUONG.userId],
    });
    expect(messageSends(calls)).toHaveLength(0);
  });

  it('drops the id when "@Hương" is deleted before saving', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, '@Hư');
    await screen.findAllByRole('option');
    await userEvent.keyboard('{ArrowDown}{Tab}');
    expect(box.value).toBe('@Hương ');
    await userEvent.clear(box);
    await userEvent.type(box, 'Ghi chú thường{Enter}');
    await waitFor(() => expect(noteSaves(calls)).toHaveLength(1));
    expect(noteSaves(calls)[0]?.body).toEqual({ body: 'Ghi chú thường', mentionUserIds: [] });
  });

  it('says so when nobody can be mentioned', async () => {
    mockApi(routes({ mentionable: () => json({ items: [] }) }));
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, '@Hư');
    expect(
      await screen.findByText('Không có đồng nghiệp nào khác xem được hội thoại này.'),
    ).toBeTruthy();
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('says so when the suggestions cannot be loaded', async () => {
    mockApi(routes({ mentionable: () => problem(500, 'INTERNAL') }));
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, '@Hư');
    expect(await screen.findByText('Không tải được gợi ý.')).toBeTruthy();
  });

  it('Esc closes the suggestions and keeps the text', async () => {
    mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Nhờ @Hư');
    await screen.findAllByRole('option');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box.value).toBe('Nhờ @Hư');
  });

  it('keeps the text and shows an alert on 422 MENTION_NOT_ALLOWED', async () => {
    const calls = mockApi(routes({ createNote: () => problem(422, 'MENTION_NOT_ALLOWED') }));
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Xin chào{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Có người được nhắc không xem được hội thoại này');
    expect(box.value).toBe('Xin chào');
    expect(noteSaves(calls)).toHaveLength(1);
  });

  it('keeps the text on another error and "Thử lại" sends the same body again', async () => {
    let fail = true;
    const calls = mockApi(
      routes({ createNote: (c) => (fail ? problem(500, 'INTERNAL') : json(savedNote(c), 201)) }),
    );
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Gọi lại chị Hà{Enter}');
    expect(await screen.findByText('Chưa lưu được ghi chú.')).toBeTruthy();
    expect(box.value).toBe('Gọi lại chị Hà');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(noteSaves(calls)).toHaveLength(2));
    expect(noteSaves(calls)[1]?.body).toEqual(noteSaves(calls)[0]?.body);
    await waitFor(() => expect(box.value).toBe(''));
    expect(screen.queryByText('Chưa lưu được ghi chú.')).toBeNull();
    expect(messageSends(calls)).toHaveLength(0);
  });

  it('does not save on Enter while an IME composes', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await noteMode();
    await userEvent.type(box, 'Da');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(noteSaves(calls)).toHaveLength(0);
    expect(box.value).toBe('Da');
  });

  it('reply mode still sends through POST /messages and never saves a note', async () => {
    const calls = mockApi(routes());
    renderScreen(<ConversationView id={ID} />);
    const box = await field();
    await userEvent.type(box, 'Dạ còn 15h ạ{Enter}');
    await waitFor(() => expect(messageSends(calls)).toHaveLength(1));
    expect(messageSends(calls)[0]?.body.text).toBe('Dạ còn 15h ạ');
    expect(noteSaves(calls)).toHaveLength(0);
    expect(suggestions(calls)).toHaveLength(0);
  });
});
