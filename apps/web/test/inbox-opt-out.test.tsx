// @vitest-environment jsdom
// S6-14a; invariant 6: the opt-out badge in the inbox panel and the note above the composer.
// The message list is a stub (the layout is covered by inbox-conversation.test.tsx).
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import { CustomerPanel } from '../components/inbox/customer-panel';
import { MessageBubble, SendViewContext } from '../components/inbox/message-bubble';
import { json, mockApi, polyfillDialog, renderScreen, uid } from './helpers/api-harness';

vi.mock('../components/inbox/message-list', () => ({ MessageList: () => <div /> }));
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
beforeAll(polyfillDialog);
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
const customerOf = (optedOut: boolean) => ({
  id: uid(70),
  displayName: 'Thu Hà',
  optedOut,
  phone: '09xx xxx 123',
});
const detailOf = (over: Record<string, unknown> = {}) =>
  ({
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
    canSend: true,
    canViewRecalled: false,
    channelAccount: {
      id: uid(40),
      displayName: 'Hoa Mai Q1',
      removed: false,
      needsReconnect: false,
    },
    customer: customerOf(false),
    ...over,
  }) as never;
const LINE = 'Khách đã yêu cầu dừng nhận tin campaign';

function api(detail: unknown) {
  mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/conversations/${ID}`) return json(detail);
    if (c.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    if (c.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    if (c.path.endsWith('/notes')) return json({ items: [], nextCursor: null });
    return undefined;
  });
}

describe('opt-out in the inbox', () => {
  it('panel: the badge shows without customer.view', async () => {
    api(detailOf());
    renderScreen(
      <CustomerPanel conversation={detailOf({ customer: customerOf(true) })} conversationId={ID} />,
    );
    expect(await screen.findByText('Không nhận campaign')).toBeTruthy();
  });

  it('panel: no badge when not opted out', async () => {
    api(detailOf());
    renderScreen(<CustomerPanel conversation={detailOf()} conversationId={ID} />);
    await screen.findByText('Thu Hà');
    expect(screen.queryByText('Không nhận campaign')).toBeNull();
  });

  it('thread: a 1-1 opted-out customer gets the note line', async () => {
    api(detailOf({ customer: customerOf(true) }));
    renderScreen(<ConversationView id={ID} />);
    expect((await screen.findByRole('note')).textContent).toBe(LINE);
  });

  it('thread: no line when not opted out', async () => {
    api(detailOf());
    renderScreen(<ConversationView id={ID} />);
    await screen.findByRole('textbox');
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('thread: a group (no customer) has no line', async () => {
    api(detailOf({ threadType: 'group', customerId: null, customer: null }));
    renderScreen(<ConversationView id={ID} />);
    await screen.findByRole('textbox');
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('locking test (passes today): a campaign message carries the "Campaign" label', () => {
    renderScreen(
      <SendViewContext.Provider
        value={{ local: new Map(), canViewRecalled: false, conversationId: ID }}
      >
        <MessageBubble
          message={{
            id: uid(1),
            sentAt: '2026-11-01T00:00:00.000Z',
            direction: 'outbound',
            origin: 'campaign',
            contentKind: 'text',
            text: 'Ưu đãi',
            recalled: false,
            sendStatus: 'sent',
            sendError: null,
            externalMessageId: uid(2),
            sentBy: null,
            senderName: null,
            attachments: [],
          }}
          group={false}
          onReload={() => undefined}
        />
      </SendViewContext.Provider>,
    );
    expect(screen.getByText('Campaign')).toBeTruthy();
  });
});
