// @vitest-environment jsdom
import {
  CUSTOMER_APP_TERMS,
  CUSTOMER_APP_TERMS_CURRENT_VERSION,
  type CustomerAppTermsEntry,
} from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { brandColors } from '../lib/generated/brand-colors';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  isOwner: true,
  permissions: { 'portal.settings': ALL, 'channel.view': ALL, 'tenant.settings': ALL },
};
const settings = {
  version: 3,
  enabled: true,
  displayName: 'Spa Hoa Mai',
  intro: null,
  primaryColor: brandColors.light.brand,
  showPrices: false,
  visitReminderText: null,
  senderChannelAccountId: uid(40),
  consentTextVersion: null,
  termsVersion: null as string | null,
  clinicalDefaultPhotosVisible: true,
  clinicalDefaultNotesVisible: false,
  logoUrl: null,
  coverUrl: null,
};
const view = { settings, branches: [], services: [], packages: [], products: [], warnings: [] };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(options: { termsVersion?: string | null; isOwner?: boolean } = {}) {
  polyfillDialog();
  let current = structuredClone({
    ...view,
    settings: { ...settings, termsVersion: options.termsVersion ?? null },
  });
  const me = { ...owner, isOwner: options.isOwner ?? true };
  const calls = mockApi((c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
    if (c.path === '/portal-settings') {
      if (c.method === 'PUT') {
        current = {
          ...current,
          settings: { ...current.settings, ...c.body, version: current.settings.version + 1 },
        } as typeof current;
        return json(current);
      }
      return json(current);
    }
    return undefined;
  });
  renderScreen(<PortalSettingsPage />);
  return { calls, current };
}

const termsList = () => screen.getByRole('list', { name: 'Nội dung điều khoản dành cho khách' });

const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
const CLAUSE_COUNT = CUSTOMER_APP_TERMS[CUSTOMER_APP_TERMS_CURRENT_VERSION]?.clauses.length ?? 0;

describe('portal terms panel', () => {
  it('previews the bundled customer terms and publishes them through the settings body', async () => {
    const { calls } = setup();
    expect(await screen.findByRole('heading', { name: 'Điều khoản app khách' })).toBeTruthy();
    expect(
      screen.getByText('Chưa công bố. Khách chưa thể đăng ký tài khoản app khách.'),
    ).toBeTruthy();
    expect(screen.queryByText('Bản nháp, chưa được duyệt pháp lý.')).toBeNull();
    expect(screen.getByText(`Phiên bản ${CUSTOMER_APP_TERMS_CURRENT_VERSION}`)).toBeTruthy();
    const clauses = within(termsList()).getAllByRole('listitem');
    expect(clauses).toHaveLength(CLAUSE_COUNT);
    expect(clauses[0]?.textContent).toContain('Spa Hoa Mai');

    fireEvent.click(screen.getByRole('button', { name: 'Công bố điều khoản' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toMatchObject({
      version: 3,
      displayName: 'Spa Hoa Mai',
      termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION,
    });
    expect(puts(calls)[0]?.body).toHaveProperty('consentTextVersion', null);
    expect(
      await screen.findByText(
        `Đang công bố phiên bản ${CUSTOMER_APP_TERMS_CURRENT_VERSION}. Khách có thể đăng ký tài khoản app khách.`,
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ngừng công bố' })).toBeTruthy();
  });

  it('warns when the currently published version is still a draft', async () => {
    const { calls } = setup({ termsVersion: 'draft-1' });
    expect(
      await screen.findByText(
        'Đang công bố phiên bản draft-1. Khách có thể đăng ký tài khoản app khách.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Bản đang công bố là bản nháp, chưa được duyệt pháp lý.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Công bố bản hiện tại' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toMatchObject({
      termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION,
    });
  });

  it('asks for confirmation before stopping publication and sends null', async () => {
    const { calls } = setup({ termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION });
    await screen.findByText(
      `Đang công bố phiên bản ${CUSTOMER_APP_TERMS_CURRENT_VERSION}. Khách có thể đăng ký tài khoản app khách.`,
    );
    expect(
      screen.queryByText('Chưa công bố. Khách chưa thể đăng ký tài khoản app khách.'),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ngừng công bố' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Ngừng công bố điều khoản?')).toBeTruthy();
    expect(puts(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ngừng công bố' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toMatchObject({ version: 3, termsVersion: null });
    expect(await screen.findByText('Đã ngừng công bố điều khoản app khách')).toBeTruthy();
    expect(
      await screen.findByText('Chưa công bố. Khách chưa thể đăng ký tài khoản app khách.'),
    ).toBeTruthy();
  });

  it('treats any bundled version as published, not only the current one', async () => {
    const terms = CUSTOMER_APP_TERMS as Record<string, CustomerAppTermsEntry>;
    terms['draft-0'] = { draft: true, clauses: [{ title: 'Bản cũ', body: 'Nội dung cũ' }] };
    try {
      setup({ termsVersion: 'draft-0' });
      expect(
        await screen.findByText(
          'Đang công bố phiên bản draft-0. Khách có thể đăng ký tài khoản app khách.',
        ),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Công bố bản hiện tại' })).toBeTruthy();
    } finally {
      delete terms['draft-0'];
    }
  });

  it('keeps the stop confirmation open and shows the error when saving fails', async () => {
    polyfillDialog();
    mockApi((c: Call) => {
      if (c.path === '/me') return json(owner);
      if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
      if (c.path !== '/portal-settings') return undefined;
      if (c.method === 'PUT') return problem(409, 'VERSION_CONFLICT');
      return json({
        ...view,
        settings: { ...settings, termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION },
      });
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ngừng công bố' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ngừng công bố' }));
    expect(
      await within(dialog).findByText('Cài đặt vừa được người khác đổi, tải lại'),
    ).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('Đã ngừng công bố điều khoản app khách')).toBeNull();
  });

  it('warns about an unknown published version and lets the owner replace it', async () => {
    const { calls } = setup({ termsVersion: 'terms-v1' });
    expect(
      await screen.findByText(
        'Đang công bố phiên bản terms-v1 nhưng app khách hiện tại không có điều khoản này. Khách sẽ thấy điều khoản chưa sẵn sàng.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Công bố bản hiện tại' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toMatchObject({
      termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION,
    });
  });

  it('keeps the preview visible but hides publish controls from non-owners', async () => {
    const { calls } = setup({ isOwner: false });
    expect(
      await screen.findByText('Chỉ Chủ sở hữu công bố hoặc ngừng công bố điều khoản app khách.'),
    ).toBeTruthy();
    expect(within(termsList()).getAllByRole('listitem')).toHaveLength(CLAUSE_COUNT);
    expect(screen.queryByRole('button', { name: 'Công bố điều khoản' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ngừng công bố' })).toBeNull();
    expect(puts(calls)).toHaveLength(0);
  });

  it('reports a failed publish through the page error notice', async () => {
    polyfillDialog();
    let put = false;
    mockApi((c: Call) => {
      if (c.path === '/me') return json(owner);
      if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
      if (c.path !== '/portal-settings') return undefined;
      if (c.method === 'PUT') {
        put = true;
        return problem(409, 'VERSION_CONFLICT');
      }
      return json(view);
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Công bố điều khoản' }));
    expect(await screen.findByText('Cài đặt vừa được người khác đổi, tải lại')).toBeTruthy();
    expect(put).toBe(true);
  });
});
