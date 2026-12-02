// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SYSTEM_ROLE_TEMPLATES, type SystemRoleKey } from '@spamkt/shared';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileNav, mobileNavItems } from '../components/app/mobile-nav';
import { MoreSheet } from '../components/app/more-sheet';
import type { Me } from '../lib/auth/use-me';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

let pathname = '/hop-chat';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('../lib/inventory/availability', () => ({
  useInventoryFeatures: () => new Set<string>(),
}));

const NONE = { all: false, branchIds: [], assigned: false, own: false };
const fromRole = (role: SystemRoleKey): Me['permissions'] =>
  Object.fromEntries(
    Object.entries(SYSTEM_ROLE_TEMPLATES[role].grants).map(([permission, scope]) => [
      permission,
      {
        all: scope === 'all',
        branchIds: scope === 'branch' ? ['branch-a'] : [],
        assigned: scope === 'assigned',
        own: scope === 'own',
      },
    ]),
  );
const makeMe = (permissions: Me['permissions']): Me => ({
  user: { id: 'user-a', fullName: 'Lan', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [],
  permissions,
});

// Same native-dialog stand-in as ui-dialog-toast.test.tsx; Escape itself is a browser action.
const openers = new WeakMap<HTMLDialogElement, HTMLElement>();
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    if (document.activeElement instanceof HTMLElement) openers.set(this, document.activeElement);
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
    openers.get(this)?.focus();
    this.dispatchEvent(new Event('close'));
  };
});
beforeEach(() => {
  pathname = '/hop-chat';
});
afterEach(cleanup);

function Harness({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <MobileNav me={me} open={open} onOpenChange={setOpen} />
      <MoreSheet
        me={me}
        branch={null}
        onChoose={() => {}}
        open={open}
        onOpenChange={setOpen}
        onLogout={onLogout}
      />
    </IntlProvider>
  );
}

describe('mobile navigation', () => {
  it.each([
    ['owner', fromRole('owner'), ['/hop-chat', '/khach-hang', '/lich-hen']],
    ['manager', fromRole('manager'), ['/hop-chat', '/khach-hang', '/lich-hen']],
    ['sale', fromRole('sale'), ['/hop-chat', '/khach-hang', '/lich-hen']],
    ['technician', fromRole('technician'), ['/hop-chat', '/khach-hang', '/lich-hen']],
    ['custom chat only', { 'chat.view': { ...NONE, assigned: true } }, ['/hop-chat']],
    ['custom customers only', { 'customer.view': { ...NONE, assigned: true } }, ['/khach-hang']],
    ['custom appointments only', { 'appointment.view': { ...NONE, own: true } }, ['/lich-hen']],
    ['no permissions', {}, []],
    ['empty scope', { 'chat.view': NONE }, []],
  ] as const)('shows only built quick routes for %s', (_, permissions, hrefs) => {
    const items = mobileNavItems(makeMe(permissions));
    expect(items.map((item) => item.href)).toEqual(hrefs);
    for (const { href } of items) {
      expect(href).not.toContain('san-pham');
      expect(
        existsSync(
          join(dirname(fileURLToPath(import.meta.url)), '../app/(main)/(app)', href, 'page.tsx'),
        ),
      ).toBe(true);
    }
  });

  it('marks Chat current for a conversation and always names the More button', () => {
    pathname = '/hop-chat/conversation-a';
    const first = render(<Harness me={makeMe(fromRole('sale'))} onLogout={vi.fn()} />);
    const nav = screen.getByRole('navigation', { name: 'Điều hướng nhanh' });
    expect(within(nav).getByRole('link', { name: 'Chat' }).getAttribute('aria-current')).toBe(
      'page',
    );
    const more = within(nav).getByRole('button', { name: 'Thêm' });
    expect(more.getAttribute('aria-haspopup')).toBe('dialog');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    first.unmount();
    render(<Harness me={makeMe({})} onLogout={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Thêm' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Chat' })).toBeNull();
  });

  it.each([
    [
      'owner',
      [
        'Tổng quan',
        'Hộp chat Zalo',
        'Khách hàng',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Nghỉ & đổi ca',
        'Campaign chăm sóc',
        'Báo cáo',
        'Nhân viên & quyền',
        'Nhật ký hoạt động',
        'Cài đặt',
      ],
    ],
    [
      'manager',
      [
        'Tổng quan',
        'Hộp chat Zalo',
        'Khách hàng',
        'Lịch hẹn',
        'Lịch của tôi',
        'Lịch làm việc',
        'Nghỉ & đổi ca',
        'Campaign chăm sóc',
        'Báo cáo',
        'Nhân viên & quyền',
        'Cài đặt',
      ],
    ],
  ] as const)('opens the ordered workspace for %s and logs out once', async (role, labels) => {
    const onLogout = vi.fn();
    render(<Harness me={makeMe(fromRole(role))} onLogout={onLogout} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm' }));
    const dialog = screen.getByRole('dialog', { name: 'Không gian làm việc' });
    expect(
      within(dialog)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual([...labels, 'Tài khoản của tôi']);
    expect(
      within(dialog).getByRole('link', { name: 'Tài khoản của tôi' }).getAttribute('href'),
    ).toBe('/tai-khoan');
    expect(screen.getByRole('button', { name: 'Thêm' }).getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đăng xuất' }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  // The quick bar follows workspace order and keeps the appointment entry permission-scoped.
  it('orders Chat, Khách, Lịch, Thêm and marks Khách current under /khach-hang', () => {
    pathname = '/khach-hang/customer-a';
    render(<Harness me={makeMe(fromRole('sale'))} onLogout={vi.fn()} />);
    const nav = screen.getByRole('navigation', { name: 'Điều hướng nhanh' });
    const entries = [...nav.querySelectorAll('a, button')];
    expect(entries.map((entry) => entry.textContent)).toEqual(['Chat', 'Khách', 'Lịch', 'Thêm']);
    expect(within(nav).getByRole('link', { name: 'Khách' }).getAttribute('href')).toBe(
      '/khach-hang',
    );
    expect(within(nav).getByRole('link', { name: 'Khách' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(within(nav).getByRole('link', { name: 'Chat' }).getAttribute('aria-current')).toBeNull();
  });

  it('closes on a link, a pathname change, and native Escape dismissal', async () => {
    const me = makeMe(fromRole('sale'));
    const onLogout = vi.fn();
    const view = render(<Harness me={me} onLogout={onLogout} />);
    const more = screen.getByRole('button', { name: 'Thêm' });
    await userEvent.click(more);
    // Current-route links must also dismiss the sheet without waiting for navigation.
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('link', { name: 'Hộp chat Zalo' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(more);
    pathname = '/tai-khoan';
    view.rerender(<Harness me={me} onLogout={onLogout} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(more);
    // jsdom does not implement the native Escape default action: emulate its close event.
    act(() => (screen.getByRole('dialog') as HTMLDialogElement).close());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(more);
  });
});
