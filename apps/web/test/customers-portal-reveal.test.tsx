// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { MaskedCode, PortalCodeReveal } from '../components/customers/portal-code-reveal';
import { json, mockApi, ownerMe, problem, renderScreen, uid } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const CID = uid(70);
const CODE_ID = uid(90);
const REVEAL = `/customers/${CID}/portal/code/${CODE_ID}/reveal`;
const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const CODE = '482913';

function setup({
  permissions = ['customer.portal_code_view'],
  reveal = () => json({ code: CODE, expiresAt: '2026-11-02T02:46:00.000Z' }),
  active = true,
}: {
  permissions?: string[];
  reveal?: () => Response | Promise<Response>;
  active?: boolean;
} = {}) {
  // gcTime: Infinity stops TanStack Query scheduling its GC timer on unmount, which would
  // otherwise pollute vi.getTimerCount() in the unmount test.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const calls = mockApi((call) => {
    if (call.path === '/me') {
      return json({
        ...ownerMe,
        permissions: Object.fromEntries(permissions.map((key) => [key, SCOPE])),
      });
    }
    if (call.path === REVEAL && call.method === 'POST') return reveal();
    return undefined;
  });
  const view = (on: boolean) => <PortalCodeReveal customerId={CID} codeId={CODE_ID} active={on} />;
  const rendered = renderScreen(view(active), client);
  return { calls, client, view, rendered };
}

it('MaskedCode hides the mask from assistive tech and says the code is hidden', () => {
  renderScreen(<MaskedCode masked="XXXXXX" />);
  expect(screen.getByText('XXXXXX').getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByText('Mã đã ẩn').className).toContain('sr-only');
});

it('renders nothing without customer.portal_code_view', async () => {
  const { calls } = setup({ permissions: ['chat.send'] });
  await waitFor(() => expect(calls.some((c) => c.path === '/me')).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('button', { name: 'Xem mã' })).toBeNull();
});

it('shows no digits before the click, then the code, and keeps it out of cache and storage', async () => {
  const user = userEvent.setup();
  const { client } = setup();
  const open = await screen.findByRole('button', { name: 'Xem mã' });
  expect(document.body.innerHTML).not.toMatch(/\d{6}/);
  await user.click(open);
  expect(await screen.findByText(CODE)).toBeTruthy();
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain(CODE);
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(CODE);
  expect(window.location.href).not.toContain(CODE);
});

async function revealUnderFakeTimers() {
  const open = await screen.findByRole('button', { name: 'Xem mã' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    fireEvent.click(open);
  });
  return open;
}

it('hides the code after 30 s and leaves no timer behind', async () => {
  setup();
  await revealUnderFakeTimers();
  expect(screen.getByText(CODE)).toBeTruthy();
  act(() => void vi.advanceTimersByTime(29_999));
  expect(screen.getByText(CODE)).toBeTruthy();
  act(() => void vi.advanceTimersByTime(1));
  expect(screen.queryByText(CODE)).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('clears its timer on unmount', async () => {
  const { rendered } = setup();
  await revealUnderFakeTimers();
  expect(screen.getByText(CODE)).toBeTruthy();
  rendered.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores a response that arrives after active turned false', async () => {
  const user = userEvent.setup();
  let release: (r: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => (release = resolve));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockApi((call) => {
    if (call.path === '/me') {
      return json({ ...ownerMe, permissions: { 'customer.portal_code_view': SCOPE } });
    }
    if (call.path === REVEAL && call.method === 'POST') return pending;
    return undefined;
  });
  function ActiveHost() {
    const [on, setOn] = useState(true);
    return (
      <>
        <button onClick={() => setOn(false)}>off</button>
        <PortalCodeReveal customerId={CID} codeId={CODE_ID} active={on} />
      </>
    );
  }
  renderScreen(<ActiveHost />, client);
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  await user.click(screen.getByRole('button', { name: 'off' }));
  await act(async () => release(json({ code: CODE, expiresAt: '2026-11-02T02:46:00.000Z' })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText(CODE)).toBeNull();
});

it('409 CODE_UNAVAILABLE shows the message and never the code', async () => {
  const user = userEvent.setup();
  setup({ reveal: () => problem(409, 'PORTAL_CODE_UNAVAILABLE') });
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  expect(await screen.findByText('Mã đã hết hạn hoặc đã được thay.')).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(CODE);
});

it('copies the code to the clipboard and the inline status does not contain it', async () => {
  const user = userEvent.setup();
  setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  await user.click(await screen.findByRole('button', { name: 'Sao chép mã' }));
  expect(writeText).toHaveBeenCalledWith(CODE);
  const status = await screen.findByText('Đã chép mã');
  expect(status.getAttribute('role')).toBe('status');
  expect(status.textContent).not.toContain(CODE);
});

it('reports a clipboard failure', async () => {
  const user = userEvent.setup();
  setup();
  const writeText = vi.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  await user.click(await screen.findByRole('button', { name: 'Sao chép mã' }));
  const status = await screen.findByText('Không chép được mã');
  expect(status.getAttribute('role')).toBe('status');
});

it('"Ẩn mã" hides the code', async () => {
  const user = userEvent.setup();
  setup();
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  await screen.findByText(CODE);
  await user.click(screen.getByRole('button', { name: 'Ẩn mã' }));
  expect(screen.queryByText(CODE)).toBeNull();
});

it('moves focus to "Ẩn mã" after reveal and back to "Xem mã" after hiding; status never holds the code', async () => {
  const user = userEvent.setup();
  setup();
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  const hide = await screen.findByRole('button', { name: 'Ẩn mã' });
  await waitFor(() => expect(document.activeElement).toBe(hide));
  const status = screen.getByText('Đã hiện mã, tự ẩn sau 30 giây.');
  expect(status.getAttribute('role')).toBe('status');
  expect(status.textContent).not.toContain(CODE);
  await user.click(hide);
  const open = await screen.findByRole('button', { name: 'Xem mã' });
  await waitFor(() => expect(document.activeElement).toBe(open));
});

it('returns focus to "Xem mã" after the 30 s auto-hide', async () => {
  setup();
  await revealUnderFakeTimers();
  expect(screen.getByText(CODE)).toBeTruthy();
  act(() => void vi.advanceTimersByTime(30_000));
  expect(screen.queryByText(CODE)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Xem mã' }));
});

it.each([
  [403, 'AUTH_FORBIDDEN', {}, 'Bạn không có quyền xem mã hoặc mã không còn tồn tại.'],
  [404, 'NOT_FOUND', {}, 'Bạn không có quyền xem mã hoặc mã không còn tồn tại.'],
  [429, 'RATE_LIMITED', { 'Retry-After': '20' }, 'Gửi mã quá nhiều lần. Thử lại sau 20 giây.'],
  [429, 'RATE_LIMITED', {}, 'Cấp mã quá nhiều lần. Thử lại sau.'],
])('reveal %s %s shows its own message and no code', async (status, code, headers, text) => {
  const user = userEvent.setup();
  setup({ reveal: () => problem(status, code, headers) });
  await user.click(await screen.findByRole('button', { name: 'Xem mã' }));
  expect(await screen.findByText(text)).toBeTruthy();
  expect(document.body.innerHTML).not.toContain(CODE);
});
