// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ChangePasswordForm } from '../components/change-password-form';
import { PortalQueryProvider } from '../lib/portal/public';

const problem = (status: number, code: string) =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'E',
      status,
      code,
      instance: '/x',
      requestId: 't',
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );

interface Sent {
  url: string;
  body: Record<string, unknown>;
}
function stub(answer: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const text = await request.clone().text();
      sent.push({ url: request.url, body: text === '' ? {} : JSON.parse(text) });
      return answer();
    }),
  );
  return sent;
}
const OLD = 'Mat-khau-cu-123';
const NEW = 'Mat-khau-moi-456';
const onForgot = vi.fn();
const setup = () => {
  render(
    <PortalQueryProvider>
      <ChangePasswordForm onForgot={onForgot} />
    </PortalQueryProvider>,
  );
  return userEvent.setup();
};
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
async function fill(
  user: ReturnType<typeof userEvent.setup>,
  cur: string,
  next: string,
  conf: string,
) {
  if (cur) await user.type(field('Mật khẩu hiện tại'), cur);
  if (next) await user.type(field('Mật khẩu mới'), next);
  if (conf) await user.type(field('Nhập lại mật khẩu mới'), conf);
  await user.click(screen.getByRole('button', { name: 'Lưu mật khẩu' }));
}

afterEach(() => {
  cleanup();
  onForgot.mockReset();
  vi.unstubAllGlobals();
});

it('success: one POST with exactly the two fields, fields cleared, status shown', async () => {
  const sent = stub(() => new Response(null, { status: 204 }));
  const user = setup();
  await fill(user, OLD, NEW, NEW);
  expect(await screen.findByRole('status')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Đã đổi mật khẩu');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toContain('/portal/auth/change-password');
  expect(Object.keys(sent[0]!.body).sort()).toEqual(['currentPassword', 'newPassword']);
  expect(field('Mật khẩu hiện tại').value).toBe('');
  expect(field('Mật khẩu mới').value).toBe('');
  expect(field('Nhập lại mật khẩu mới').value).toBe('');
});

it('a double click sends one request', async () => {
  const sent = stub(
    () =>
      new Promise<Response>((resolve) =>
        setTimeout(() => resolve(new Response(null, { status: 204 })), 30),
      ),
  );
  const user = setup();
  await user.type(field('Mật khẩu hiện tại'), OLD);
  await user.type(field('Mật khẩu mới'), NEW);
  await user.type(field('Nhập lại mật khẩu mới'), NEW);
  const button = screen.getByRole('button', { name: 'Lưu mật khẩu' });
  await user.dblClick(button);
  await screen.findByRole('status');
  expect(sent).toHaveLength(1);
});

it.each([
  ['mismatch', OLD, NEW, NEW + 'x', 'Mật khẩu nhập lại chưa khớp.'],
  ['weak', OLD, 'abc', 'abc', 'Mật khẩu mới chưa đạt yêu cầu.'],
  ['empty current', '', NEW, NEW, 'Mật khẩu hiện tại chưa đúng.'],
])('%s: shows the message and sends nothing', async (_n, cur, next, conf, message) => {
  const sent = stub(() => new Response(null, { status: 204 }));
  const user = setup();
  await fill(user, cur, next, conf);
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(sent).toHaveLength(0);
});

it('wrong current password clears only the current field', async () => {
  stub(() => problem(400, 'PORTAL_CURRENT_PASSWORD_INVALID'));
  const user = setup();
  await fill(user, OLD, NEW, NEW);
  expect((await screen.findByRole('alert')).textContent).toBe('Mật khẩu hiện tại chưa đúng.');
  expect(field('Mật khẩu hiện tại').value).toBe('');
  expect(field('Mật khẩu mới').value).toBe(NEW);
  expect(field('Nhập lại mật khẩu mới').value).toBe(NEW);
});

it('server BAD_REQUEST shows the password policy message', async () => {
  stub(() => problem(400, 'BAD_REQUEST'));
  const user = setup();
  await fill(user, OLD, NEW, NEW);
  expect((await screen.findByRole('alert')).textContent).toBe('Mật khẩu mới chưa đạt yêu cầu.');
});

it.each([
  [429, 'RATE_LIMITED', 'Bạn thử quá nhiều lần.'],
  [503, 'BUSY', 'Hệ thống đang bận'],
])('status %s shows its message', async (status, code, text) => {
  stub(() => problem(status, code));
  const user = setup();
  await fill(user, OLD, NEW, NEW);
  expect((await screen.findByRole('alert')).textContent).toContain(text);
});

it('401 does not crash', async () => {
  const sent = stub(() => problem(401, 'PORTAL_SESSION_INVALID'));
  const user = setup();
  await fill(user, OLD, NEW, NEW);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(screen.getByRole('button', { name: 'Lưu mật khẩu' })).toBeTruthy();
});

it('uses password inputs with the right autocomplete and never prints the password', async () => {
  stub(() => new Response(null, { status: 204 }));
  const user = setup();
  expect(field('Mật khẩu hiện tại').type).toBe('password');
  expect(field('Mật khẩu hiện tại').autocomplete).toBe('current-password');
  expect(field('Mật khẩu mới').autocomplete).toBe('new-password');
  expect(field('Nhập lại mật khẩu mới').autocomplete).toBe('new-password');
  await user.type(field('Mật khẩu hiện tại'), OLD);
  expect(document.body.textContent).not.toContain(OLD);
});

it('forgot calls onForgot', async () => {
  const user = setup();
  await user.click(screen.getByRole('button', { name: 'Quên mật khẩu hiện tại?' }));
  expect(onForgot).toHaveBeenCalledTimes(1);
});
