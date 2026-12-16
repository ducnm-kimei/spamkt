// @vitest-environment jsdom
// S11-06c; invariants 7: the QR encodes only the public app link, never the one-time code.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalCard } from '../components/customers/portal-card';
import { PortalQr } from '../components/customers/portal-qr';
import { json, mockApi, ownerMe, polyfillDialog, renderScreen, uid } from './helpers/api-harness';

beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const LINK = 'https://spa.example/khach/';
const QR_LABEL = 'QR mở app khách hàng (không chứa mã xác minh)';
const SEGMENT = /M(\d+) (\d+)h1v1h-1z/g;

function pathOf(container: HTMLElement): string {
  return container.querySelector('svg[role="img"] path')?.getAttribute('d') ?? '';
}

function parseModules(d: string) {
  const cells = [...d.matchAll(SEGMENT)].map(
    (match) => [Number(match[1]), Number(match[2])] as const,
  );
  expect(cells.length).toBeGreaterThan(0);
  const xs = cells.map(([x]) => x);
  const ys = cells.map(([, y]) => y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    dark: new Set(cells.map(([x, y]) => `${x - minX},${y - minY}`)),
  };
}

describe('PortalQr', () => {
  it('draws a named single-path QR and is deterministic', () => {
    const first = render(<PortalQr value={LINK} label="x" />);
    const svg = screen.getByRole('img', { name: 'x' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(first.container.querySelectorAll('svg[role="img"]')).toHaveLength(1);
    const path = svg.querySelector('path');
    expect(path).not.toBeNull();
    const markup = svg.outerHTML;
    expect(markup.match(/h1v1h-1z/g)?.length ?? 0).toBeGreaterThan(200);
    first.unmount();

    const second = render(<PortalQr value={LINK} label="x" />);
    expect(second.container.querySelector('svg[role="img"]')?.outerHTML).toBe(markup);
  });

  it('draws different path data for different values', () => {
    const a = render(<PortalQr value={LINK} label="a" />);
    const firstPath = pathOf(a.container);
    a.unmount();
    const b = render(<PortalQr value="https://other.example/khach/" label="b" />);
    expect(pathOf(b.container)).not.toBe(firstPath);
  });

  it('draws a square module matrix with a top-left finder pattern', () => {
    const view = render(<PortalQr value={LINK} label="x" />);
    const { width, height, dark } = parseModules(pathOf(view.container));
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(21);
    for (let row = 0; row <= 6; row += 1) {
      for (let col = 0; col <= 6; col += 1) {
        if (row === 0 || row === 6 || col === 0 || col === 6) {
          expect(dark.has(`${col},${row}`), `module ${col},${row}`).toBe(true);
        }
      }
    }
  });

  it('renders nothing for a value that exceeds QR capacity', () => {
    const view = render(<PortalQr value={'a'.repeat(5000)} label="x" />);
    expect(view.container.querySelector('svg')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { 'customer.portal_invite': SCOPE, 'customer.view': SCOPE },
};
const ID = uid(70);
const PHONE = { identityId: uid(201), masked: '09xx xxx 123' };

function setup(code: string) {
  const status = {
    state: 'available',
    hasAccount: false,
    used: false,
    lastLoginAt: null,
    liveSessions: 0,
    phones: [PHONE],
  };
  return mockApi((c) => {
    if (c.path === '/me') return json(owner);
    if (c.method === 'GET' && c.path === `/customers/${ID}/portal`) return json(status);
    if (c.method === 'POST' && c.path === `/customers/${ID}/portal/code`) {
      return json(
        {
          code,
          purpose: 'register',
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          phoneMasked: PHONE.masked,
        },
        201,
      );
    }
    return undefined;
  });
}

const openCodeDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Cấp mã/QR' }));
  return screen.findByRole('dialog', { name: 'Mã xác minh tại quầy' });
};

describe('portal code dialog QR', () => {
  it('shows no QR before a code is created', async () => {
    setup('123456');
    renderScreen(<PortalCard customerId={ID} />);
    const dialog = await openCodeDialog();
    expect(within(dialog).queryByRole('img', { name: QR_LABEL })).toBeNull();
    expect(dialog.querySelector('svg[role="img"]')).toBeNull();
  });

  it('shows a QR of the public app link without the code and drops it on close', async () => {
    setup('123456');
    const preview = render(<PortalQr value={`${window.location.origin}/khach/`} label="x" />);
    const expectedPath = pathOf(preview.container);
    preview.unmount();

    renderScreen(<PortalCard customerId={ID} />);
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('123 456')).toBeTruthy();

    const qr = within(dialog).getByRole('img', { name: QR_LABEL });
    expect(qr.tagName.toLowerCase()).toBe('svg');
    expect(qr.querySelector('path')?.getAttribute('d')).toBe(expectedPath);
    expect(qr.outerHTML).not.toContain('123456');
    expect(qr.outerHTML).not.toContain('123 456');
    expect(qr.getAttribute('aria-label')).not.toContain('123456');
    expect(qr.getAttribute('aria-label')).not.toContain('123 456');

    // jsdom does not implement the native Escape default action: emulate its close event.
    act(() => (dialog as HTMLDialogElement).close());
    await waitFor(() => expect(screen.queryByRole('img', { name: QR_LABEL })).toBeNull());
    expect(within(dialog).queryByRole('img')).toBeNull();
  });
});
