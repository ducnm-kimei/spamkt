// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, expect, it, vi } from 'vitest';
import { DashboardPage } from '../components/dashboard/dashboard-page';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import type { Me } from '../lib/auth/use-me';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { json, mockApi, problem } from './helpers/api-harness';

const NONE = { all: false, branchIds: [], assigned: false, own: false };
const ALL = { ...NONE, all: true };
const me = (permissions: Record<string, typeof ALL>) => ({ permissions }) as unknown as Me;

function SignedIn({ children }: { children: React.ReactNode }) {
  useAuthSession().establish('T');
  return children;
}
function renderPage(user: Me) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <SignedIn>
            <DashboardPage me={user} />
          </SignedIn>
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  return { ...view, client };
}
const dash = (cards: Record<string, unknown>) => json({ date: '2026-11-23', cards });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows only the cards the server sent', async () => {
  mockApi(() => dash({ appointmentsToday: 3 }));
  renderPage(me({ 'appointment.view': ALL }));
  await screen.findByText('Lịch hôm nay');
  expect(screen.queryByText('Tin cần trả lời')).toBeNull();
  expect(screen.queryByText('Chờ duyệt')).toBeNull();
});

it('shows the empty state for no cards, with no zero', async () => {
  mockApi(() => dash({}));
  renderPage(me({}));
  await screen.findByText(messages.dashboard.emptyScope);
  expect(screen.queryByText('0')).toBeNull();
});

it('makes one request to /api/dashboard only', async () => {
  const calls = mockApi(() => dash({ appointmentsToday: 1 }));
  renderPage(me({ 'appointment.view': ALL }));
  await screen.findByText('Lịch hôm nay');
  expect(calls.map((call) => call.path)).toEqual(['/dashboard']);
});

it('shows campaign bookings and completions with no extra request', async () => {
  const calls = mockApi(({ path }) =>
    path === '/dashboard'
      ? dash({ campaignBookings: { bookings: 3, completed: 2 } })
      : problem(404, 'NOT_FOUND'),
  );
  renderPage(me({ 'campaign.approve': ALL }));
  const link = await screen.findByRole('link', { name: /Lịch từ campaign/ });
  expect(link.getAttribute('href')).toBe('/campaign');
  expect(within(link).getByText('3')).toBeTruthy();
  expect(within(link).getByText('2 đã hoàn thành')).toBeTruthy();
  expect(calls.map((call) => call.path)).toEqual(['/dashboard']);
});

it('omits campaign bookings when the server omitted the key', async () => {
  const calls = mockApi(({ path }) =>
    path === '/dashboard' ? dash({ appointmentsToday: 1 }) : problem(404, 'NOT_FOUND'),
  );
  renderPage(me({ 'appointment.view': ALL, 'campaign.create': ALL }));
  await screen.findByText('Lịch hôm nay');
  expect(screen.queryByText('Lịch từ campaign')).toBeNull();
  expect(calls.map((call) => call.path)).toEqual(['/dashboard']);
});

it('links cards that have a target and leaves the others plain', async () => {
  mockApi(() => dash({ appointmentsPending: 2, timeOffPending: 1 }));
  renderPage(me({ 'appointment.approve': ALL, 'shift.manage': ALL }));
  const pending = (await screen.findByText('Chờ duyệt')).closest('a');
  expect(pending?.getAttribute('href')).toBe('/lich-hen?tab=cho-duyet');
  expect(screen.getByText('Nghỉ chờ duyệt').closest('a')).toBeNull();
});

it.each([
  [30, true],
  [null, false],
])('overdue link with slaMinutes %s: %s', async (slaMinutes, shown) => {
  mockApi(() => dash({ unansweredChats: { awaiting: 3, overdueSla: 2, slaMinutes } }));
  renderPage(me({ 'chat.view': ALL }));
  await screen.findByText('Tin cần trả lời');
  const link = screen.queryByText('2 quá hạn')?.closest('a');
  expect(link?.getAttribute('href') ?? null).toBe(shown ? '/hop-chat?sla=overdue' : null);
});

it('says the day is done when every count is 0', async () => {
  mockApi(() => dash({ appointmentsToday: 0, zaloAlerts: 0 }));
  renderPage(me({ 'appointment.view': ALL, 'channel.view': ALL }));
  await screen.findByText(messages.dashboard.allDone);
});

it('shows the error with a retry that asks again', async () => {
  let fail = true;
  const calls = mockApi(() => (fail ? problem(500, 'internal') : dash({ appointmentsToday: 1 })));
  renderPage(me({ 'appointment.view': ALL }));
  await screen.findByText(messages.dashboard.loadError);
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: messages.dashboard.retry }));
  await screen.findByText('Lịch hôm nay');
  expect(calls.length).toBe(2);
});

it('sizes the loading skeleton by the permissions in me', async () => {
  mockApi(() => new Promise<Response>(() => undefined));
  const { container } = renderPage(me({ 'chat.view': ALL }));
  const status = await screen.findByRole('status');
  expect(status.querySelectorAll('[aria-hidden="true"] > *').length).toBe(1);
  expect(container.textContent).toContain(messages.shell.loading);
});

it('drops a card whose permission was revoked after a refetch', async () => {
  let call = 0;
  mockApi(() =>
    dash(call++ === 0 ? { appointmentsToday: 1, zaloAlerts: 2 } : { appointmentsToday: 1 }),
  );
  const { client } = renderPage(me({ 'appointment.view': ALL, 'channel.view': ALL }));
  await screen.findByText('Zalo cần xem');
  await client.invalidateQueries({ queryKey: ['dashboard'] });
  await waitFor(() => expect(screen.queryByText('Zalo cần xem')).toBeNull());
  expect(screen.getByText('Lịch hôm nay')).toBeTruthy();
});
