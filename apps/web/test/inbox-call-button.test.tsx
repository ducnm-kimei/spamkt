// @vitest-environment jsdom
// S36-03; invariant 2: the "Gọi khách" button of a 1-1 thread.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConversationView } from '../components/inbox/conversation-view';
import { PLACE_CALL_EVENT } from '../lib/calls/events';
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
const ID = uid(60);
const WITH_CALL = { 'chat.view': ALL, 'chat.send': ALL, 'call.answer': ALL };
const meOf = (permissions: Record<string, unknown>) => ({
  user: { id: uid(1), fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions,
});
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
  customer: { id: uid(70), displayName: 'Thu Hà', optedOut: false, phone: '09xx xxx 123' },
  ...over,
});

function open(detail: unknown, permissions: Record<string, unknown> = WITH_CALL) {
  const state = { permissions };
  mockApi((c) => {
    if (c.path === '/me') return json(meOf(state.permissions));
    if (c.path === `/conversations/${ID}`) return json(detail);
    if (c.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    if (c.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    if (c.path.endsWith('/notes')) return json({ items: [], nextCursor: null });
    return undefined;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderScreen(<ConversationView id={ID} />, client);
  return { state, client };
}
const callButton = () => screen.queryByRole('button', { name: 'Gọi khách' });

describe('inbox call button', () => {
  it('asks the dock to call this conversation', async () => {
    const heard = vi.fn();
    const listen = (event: Event) => heard((event as CustomEvent<string>).detail);
    window.addEventListener(PLACE_CALL_EVENT, listen);
    open(detailOf());
    fireEvent.click(await screen.findByRole('button', { name: 'Gọi khách' }));
    expect(heard.mock.calls).toEqual([[ID]]);
    window.removeEventListener(PLACE_CALL_EVENT, listen);
  });

  it.each([
    ['a group', detailOf({ threadType: 'group', customerId: null, customer: null }), WITH_CALL],
    ['canSend=false', detailOf({ canSend: false }), WITH_CALL],
    ['no call.answer', detailOf(), { 'chat.view': ALL, 'chat.send': ALL }],
  ])('is hidden for %s', async (_label, detail, permissions) => {
    const { client } = open(detail, permissions);
    await screen.findByRole('region', { name: 'Chị Thu Hà' });
    await waitFor(() => expect(client.getQueryData(['me'])).toBeTruthy());
    expect(callButton()).toBeNull();
  });

  it('goes away when the permission is withdrawn and /me is read again', async () => {
    const { state, client } = open(detailOf());
    await screen.findByRole('button', { name: 'Gọi khách' });
    state.permissions = { 'chat.view': ALL, 'chat.send': ALL };
    await act(() => client.invalidateQueries({ queryKey: ['me'] }));
    await waitFor(() => expect(callButton()).toBeNull());
  });
});
