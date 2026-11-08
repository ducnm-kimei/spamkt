// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileMenu, roleLabel } from '../components/app/profile-menu';
import type { Me } from '../lib/auth/use-me';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

let pathname = '/tai-khoan';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
afterEach(() => {
  cleanup();
  pathname = '/tai-khoan';
});
const membership = (name: string, branch: string | null): Me['memberships'][number] => ({
  branch: branch === null ? null : { id: branch, name: branch },
  role: { id: name, name, systemKey: null },
});
const me: Me = {
  user: {
    id: 'user',
    fullName: 'Nguyễn Thị Lan',
    email: 'private@example.test',
    phoneMasked: '09xx',
  },
  isOwner: false,
  memberships: [],
  branches: [],
  permissions: {},
};
function setup() {
  const onLogout = vi.fn();
  const view = () => (
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <ProfileMenu me={me} branchId={null} onLogout={onLogout} />
    </IntlProvider>
  );
  const result = render(view());
  return { onLogout, ...result, view };
}

describe('roleLabel', () => {
  it.each([
    [[membership('Chủ sở hữu', null)], 'A', 'Chủ sở hữu'],
    [[membership('Quản lý', 'A')], 'A', 'Quản lý'],
    [[membership('Sale', 'A'), membership('KTV', 'B')], null, 'Sale, KTV'],
    [[membership('Quản lý', 'A')], 'B', ''],
    [[membership('Sale', 'A'), membership('Sale', 'B')], null, 'Sale'],
    [[membership('Sale', 'A'), membership('Chủ sở hữu', null)], 'A', 'Chủ sở hữu, Sale'],
    [[], null, ''],
  ] as const)('formats memberships %j for %s', (memberships, branchId, expected) => {
    expect(roleLabel({ memberships: [...memberships] }, branchId)).toBe(expected);
  });
});

describe('ProfileMenu', () => {
  it('starts closed and opens account and logout actions as a disclosure', async () => {
    setup();
    const trigger = screen.getByRole('button', { name: 'Mở menu tài khoản' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.hasAttribute('aria-haspopup')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
    expect(screen.queryByText(me.user.email!)).toBeNull();
    expect(screen.queryByText(me.user.phoneMasked!)).toBeNull();
    await userEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tài khoản của tôi' }).getAttribute('href')).toBe(
      '/tai-khoan',
    );
    expect(screen.getByRole('button', { name: 'Đăng xuất' })).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    setup();
    const trigger = screen.getByRole('button', { name: 'Mở menu tài khoản' });
    await userEvent.click(trigger);
    screen.getByRole('link', { name: 'Tài khoản của tôi' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on an outside pointer press', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Mở menu tài khoản' }));
    await userEvent.pointer({ target: document.body, keys: '[MouseLeft]' });
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
  });

  it('closes when the pathname changes', async () => {
    const { rerender, view } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Mở menu tài khoản' }));
    pathname = '/hop-chat';
    rerender(view());
    expect(screen.queryByRole('button', { name: 'Đăng xuất' })).toBeNull();
  });

  it('calls the supplied logout once', async () => {
    const { onLogout } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Mở menu tài khoản' }));
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});
