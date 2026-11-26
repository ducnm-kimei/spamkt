// @vitest-environment jsdom
// S2-18d: Super Admin channel health pages (US-ADM-07). A scripted fetch plays the platform API;
// nothing leaves the process. Only ids, states, reasons, instants and counters are shown, and the
// pages have no action on an account.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelHealthOverview } from '../components/platform/channel-health-overview';
import { ChannelHealthTenant } from '../components/platform/channel-health-tenant';
import { json, mockApi, problem, renderScreen, uid, type Call } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// 09:42 in Asia/Ho_Chi_Minh.
const AS_OF = '2026-11-07T02:42:00.000Z';
const zero = {
  qr_required: 0,
  connecting: 0,
  connected: 0,
  disconnected: 0,
  taken_over: 0,
  blocked: 0,
};
const OVERVIEW = {
  total: 231,
  byState: {
    connected: 212,
    connecting: 3,
    qr_required: 9,
    disconnected: 4,
    taken_over: 2,
    blocked: 1,
  },
  drops24h: 37,
  unconfirmed: 5,
};
const tenant = (n: number, over: Record<string, unknown> = {}) => ({
  tenantId: uid(40 + n),
  name: `Spa ${n}`,
  slug: `spa${n}`,
  status: 'active',
  accounts: 3,
  byState: { ...zero, connected: 2, taken_over: 1 },
  unconfirmed: 0,
  drops24h: 4,
  lastEventNewest: '2026-11-07T02:41:00.000Z',
  lastEventOldest: '2026-11-07T01:55:00.000Z',
  ...over,
});
const list = (items: unknown[], nextCursor: string | null = null, overview = OVERVIEW) => ({
  asOf: AS_OF,
  overview,
  items,
  nextCursor,
});

describe('channel health overview', () => {
  it('counts an unconfirmed account once in a tenant row, not as connected too', async () => {
    mockApi(() =>
      json(
        list([
          tenant(1, {
            accounts: 1,
            byState: { ...zero, connected: 1 },
            unconfirmed: 1,
          }),
        ]),
      ),
    );
    renderScreen(<ChannelHealthOverview />);
    const row = (await screen.findByRole('link', { name: 'Spa 1' })).closest('tr');
    expect(row).toBeTruthy();
    expect(within(row as HTMLElement).queryByText(/Đã kết nối/)).toBeNull();
    expect(within(row as HTMLElement).getByText(/Chưa xác nhận/)).toBeTruthy();
  });

  it('shows the 8 platform numbers, the update time and one row per tenant', async () => {
    const calls = mockApi((c) =>
      c.path === '/platform/channel-health'
        ? json(list([tenant(1), tenant(2, { status: 'suspended', name: 'Bella Spa' })]))
        : undefined,
    );
    renderScreen(<ChannelHealthOverview />);
    const tiles = await screen.findByRole('list', { name: 'Tổng quan toàn nền tảng' });
    for (const n of ['212', '3', '9', '4', '2', '1', '37', '5'])
      expect(within(tiles).getByText(n)).toBeTruthy();
    expect(within(tiles).getAllByRole('listitem')).toHaveLength(8);
    expect(within(tiles).getByText('Rớt 24h')).toBeTruthy();
    expect(screen.getByText('Cập nhật lúc 09:42')).toBeTruthy();
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.path).toBe('/platform/channel-health');
    expect(calls[0]?.search).toContain('filter=unhealthy');
    expect(calls[0]?.search).not.toContain('q=');

    const table = screen.getByRole('table', { name: 'Sức khỏe phiên Zalo theo tenant' });
    expect(within(table).getByRole('link', { name: 'Spa 1' }).getAttribute('href')).toBe(
      `/quan-tri/kenh-zalo/${uid(41)}`,
    );
    expect(within(table).getByText('spa1')).toBeTruthy();
    // Suspended: glyph and text, never colour alone; only the suspended tenant.
    expect(within(table).getAllByText('Tạm ngưng')).toHaveLength(1);
    // Per-state counts > 0 only, glyph + text.
    expect(within(table).getAllByText(/Bị ngắt/).length).toBe(2);
    expect(within(table).queryByText(/Cần quét QR/)).toBeNull();
    expect(within(table).getAllByText('09:41 / 08:55')).toHaveLength(2);
  });

  it('filters by a tile (aria-pressed), searches after the debounce and pages by cursor', async () => {
    const calls = mockApi((c: Call) => {
      if (c.path !== '/platform/channel-health') return undefined;
      if (c.search.includes(`cursor=${uid(99)}`)) return json(list([tenant(2)]));
      return json(list([tenant(1)], uid(99)));
    });
    renderScreen(<ChannelHealthOverview />);
    const tiles = await screen.findByRole('list', { name: 'Tổng quan toàn nền tảng' });

    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByRole('link', { name: 'Spa 2' })).toBeTruthy();
    expect(calls.some((c) => c.search.includes(`cursor=${uid(99)}`))).toBe(true);

    const takenOver = within(tiles).getByRole('button', { name: /Bị ngắt/ });
    expect(takenOver.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(takenOver);
    await waitFor(() =>
      expect(calls.some((c) => c.search.includes('filter=taken_over'))).toBe(true),
    );
    expect(
      within(tiles)
        .getByRole('button', { name: /Bị ngắt/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      within(tiles)
        .getByRole('button', { name: /Đã kết nối/ })
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect((screen.getByRole('combobox', { name: 'Bộ lọc' }) as HTMLSelectElement).value).toBe(
      'taken_over',
    );

    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Tìm tên hoặc slug tenant' }),
      'hoa',
    );
    await waitFor(() => expect(calls.some((c) => c.search.includes('q=hoa'))).toBe(true));
    expect(calls.filter((c) => c.search.includes('q='))).toHaveLength(1);
  });

  it('switches the filter from the select', async () => {
    const calls = mockApi((c) =>
      c.path === '/platform/channel-health' ? json(list([tenant(1)])) : undefined,
    );
    renderScreen(<ChannelHealthOverview />);
    const select = await screen.findByRole('combobox', { name: 'Bộ lọc' });
    expect((select as HTMLSelectElement).value).toBe('unhealthy');
    expect(within(select).getByRole('option', { name: 'Có tài khoản không ổn' })).toBeTruthy();
    await userEvent.selectOptions(select, 'all');
    await waitFor(() => expect(calls.some((c) => c.search.includes('filter=all'))).toBe(true));
    await userEvent.selectOptions(select, 'unconfirmed');
    await waitFor(() =>
      expect(calls.some((c) => c.search.includes('filter=unconfirmed'))).toBe(true),
    );
  });

  it('tells an empty platform from an empty filter, and retries after an error', async () => {
    mockApi(() => json(list([], null, { ...OVERVIEW, total: 0, byState: zero })));
    renderScreen(<ChannelHealthOverview />);
    expect(await screen.findByText('Chưa có tài khoản Zalo nào trên nền tảng.')).toBeTruthy();
    cleanup();

    mockApi(() => json(list([])));
    renderScreen(<ChannelHealthOverview />);
    expect(await screen.findByText('Không có tenant nào khớp bộ lọc.')).toBeTruthy();
    cleanup();

    let failing = true;
    const calls = mockApi(() =>
      failing ? problem(503, 'SERVICE_UNAVAILABLE') : json(list([tenant(1)])),
    );
    renderScreen(<ChannelHealthOverview />);
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    failing = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('link', { name: 'Spa 1' })).toBeTruthy();
    expect(calls).toHaveLength(2);
  });

  it('reloads on [Làm mới]', async () => {
    const calls = mockApi(() => json(list([tenant(1)])));
    renderScreen(<ChannelHealthOverview />);
    await screen.findByRole('link', { name: 'Spa 1' });
    await userEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it('shows all tenants from an empty filter while keeping the search', async () => {
    const calls = mockApi(() => json(list([])));
    renderScreen(<ChannelHealthOverview />);
    await screen.findByText('Không có tenant nào khớp bộ lọc.');
    const search = screen.getByRole('searchbox', { name: 'Tìm tên hoặc slug tenant' });
    await userEvent.type(search, 'spa-khoe');
    await waitFor(() => expect(calls.some((c) => c.search.includes('q=spa-khoe'))).toBe(true));
    expect((screen.getByRole('combobox', { name: 'Bộ lọc' }) as HTMLSelectElement).value).toBe(
      'unhealthy',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Xem tất cả tenant' }));

    await waitFor(() => {
      const params = new URLSearchParams(calls.at(-1)?.search);
      expect(params.get('filter')).toBe('all');
      expect(params.get('q')).toBe('spa-khoe');
    });
    expect((search as HTMLInputElement).value).toBe('spa-khoe');
    expect(screen.queryByRole('button', { name: 'Xem tất cả tenant' })).toBeNull();
  });

  it('has no show-all action when the empty list is already unfiltered', async () => {
    const calls = mockApi(() => json(list([])));
    renderScreen(<ChannelHealthOverview />);
    await screen.findByText('Không có tenant nào khớp bộ lọc.');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Bộ lọc' }), 'all');
    await waitFor(() => expect(calls.at(-1)?.search).toContain('filter=all'));
    expect(screen.queryByRole('button', { name: 'Xem tất cả tenant' })).toBeNull();
  });

  it('has no show-all action when there are no accounts on the platform', async () => {
    mockApi(() => json(list([], null, { total: 0, byState: zero, unconfirmed: 0, drops24h: 0 })));
    renderScreen(<ChannelHealthOverview />);
    await screen.findByText('Chưa có tài khoản Zalo nào trên nền tảng.');
    expect(screen.queryByRole('button', { name: 'Xem tất cả tenant' })).toBeNull();
  });
});

const ID = uid(60);
const account = (n: number, over: Record<string, unknown> = {}) => ({
  channelAccountId: uid(70 + n),
  kind: 'zalo_personal',
  sessionState: 'connected',
  statusReason: null,
  closeCode: null,
  statusChangedAt: '2026-11-07T00:12:00.000Z',
  lastEventAt: '2026-11-07T02:41:00.000Z',
  lastProbeAt: '2026-11-07T02:41:00.000Z',
  unconfirmed: false,
  drops24h: 1,
  ...over,
});
const detail = (items: unknown[], nextCursor: string | null = null) => ({
  asOf: AS_OF,
  tenant: { id: ID, name: 'Spa Hoa Mai', slug: 'hoamai', status: 'active' },
  items,
  nextCursor,
});
const GATE_NOTE =
  'Cổng giai đoạn 4: trang chỉ cho thấy trạng thái hiện tại và số lần rớt trong 24 giờ gần nhất, không lưu lịch sử và không đếm campaign. Số campaign tự tạm dừng xem ở trang Campaign của tenant. Kết luận cổng do chủ dự án xác nhận.';

describe('channel health of one tenant', () => {
  it('shows the full as-of date and local time with the phase 4 gate limits', async () => {
    mockApi(() => json(detail([account(1)])));
    renderScreen(<ChannelHealthTenant id={ID} />);
    await screen.findByRole('table', { name: 'Tài khoản Zalo của tenant' });
    const updated = screen.getByText(/Cập nhật lúc .*09:42/);
    expect(updated.textContent).toContain('7/11/26');
    expect(screen.getByText(GATE_NOTE)).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain('Super Admin không kết nối');
  });

  it('refreshes the tenant accounts and advances the as-of time', async () => {
    let requests = 0;
    let finishRefresh: ((response: Response) => void) | undefined;
    const calls = mockApi(() => {
      requests += 1;
      return requests === 1
        ? json(detail([account(1)]))
        : new Promise<Response>((resolve) => {
            finishRefresh = resolve;
          });
    });
    renderScreen(<ChannelHealthTenant id={ID} />);
    await screen.findByRole('table', { name: 'Tài khoản Zalo của tenant' });
    expect(screen.getByText(/Cập nhật lúc .*09:42/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Làm mới' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    finishRefresh!(json({ ...detail([account(2)]), asOf: '2026-11-07T02:50:00.000Z' }));
    expect(await screen.findByText(/Cập nhật lúc .*09:50/)).toBeTruthy();
    expect(screen.getByText('…0072')).toBeTruthy();
    expect(screen.queryByText('…0071')).toBeNull();
    expect(screen.getByRole('button', { name: 'Làm mới' }).getAttribute('aria-disabled')).toBe(
      'false',
    );
    expect(calls.every((c) => c.path === `/platform/channel-health/tenants/${ID}`)).toBe(true);
  });

  it('keeps the previous table and as-of time when refresh returns 503', async () => {
    let requests = 0;
    const calls = mockApi(() =>
      ++requests === 1 ? json(detail([account(1)])) : problem(503, 'SERVICE_UNAVAILABLE'),
    );
    renderScreen(<ChannelHealthTenant id={ID} />);
    await screen.findByRole('table', { name: 'Tài khoản Zalo của tenant' });
    const updated = screen.getByText(/Cập nhật lúc .*09:42/).textContent;
    await userEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    expect(calls).toHaveLength(2);
    expect(screen.getByRole('table', { name: 'Tài khoản Zalo của tenant' })).toBeTruthy();
    expect(screen.getByText('…0071')).toBeTruthy();
    expect(screen.getByText(/Cập nhật lúc .*09:42/).textContent).toBe(updated);
    expect(screen.getByText(GATE_NOTE)).toBeTruthy();
  });

  it('shows the as-of time and gate limits even for a tenant without accounts', async () => {
    mockApi(() => json(detail([])));
    renderScreen(<ChannelHealthTenant id={ID} />);
    await screen.findByText('Tenant này chưa có tài khoản Zalo nào.');
    expect(screen.getByText(/Cập nhật lúc .*09:42/)).toBeTruthy();
    expect(screen.getByText(GATE_NOTE)).toBeTruthy();
    expect(screen.getByText('Tenant này chưa có tài khoản Zalo nào.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Làm mới' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('lists accounts by short code, state, reason with close code, and has no action', async () => {
    const calls = mockApi((c) =>
      c.path === `/platform/channel-health/tenants/${ID}`
        ? json(
            detail([
              account(1),
              account(2, {
                sessionState: 'taken_over',
                statusReason: 'taken_over',
                closeCode: 3000,
                drops24h: 3,
              }),
              account(3, { unconfirmed: true, lastProbeAt: '2026-11-07T02:30:00.000Z' }),
            ]),
          )
        : undefined,
    );
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    renderScreen(<ChannelHealthTenant id={ID} />);
    const table = await screen.findByRole('table', { name: 'Tài khoản Zalo của tenant' });
    expect(calls[0]?.path).toBe(`/platform/channel-health/tenants/${ID}`);
    expect(screen.getByText('Spa Hoa Mai (hoamai)')).toBeTruthy();
    expect(screen.getByText('Hoạt động')).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Kênh Zalo' }).getAttribute('href')).toBe(
      '/quan-tri/kenh-zalo',
    );
    expect(screen.getByRole('link', { name: 'Mở trang tenant' }).getAttribute('href')).toBe(
      `/quan-tri/tenant/${ID}`,
    );
    // The code is the last 4 characters; the full id is never printed.
    expect(within(table).getByText('…0071')).toBeTruthy();
    expect(within(table).queryByText(uid(71))).toBeNull();
    expect(within(table).getByText('Zalo Web mở ở nơi khác (3000)')).toBeTruthy();
    expect(within(table).getAllByText('—').length).toBeGreaterThan(0);
    expect(within(table).getByText('Chưa xác nhận kết nối')).toBeTruthy();
    expect(within(table).getByRole('img', { name: 'Dò sống quá hạn' })).toBeTruthy();
    expect(
      screen.getByText(
        'Super Admin không kết nối, quét lại hay gỡ tài khoản. Liên hệ Chủ sở hữu của spa.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /kết nối|quét|gỡ/i })).toBeNull();

    await user.click(within(table).getByRole('button', { name: 'Sao chép mã tài khoản …0072' }));
    expect(write).toHaveBeenCalledWith(uid(72));
  });

  it('pages by cursor', async () => {
    const calls = mockApi((c: Call) => {
      if (c.path !== `/platform/channel-health/tenants/${ID}`) return undefined;
      if (c.search.includes(`cursor=${uid(71)}`)) return json(detail([account(2)]));
      return json(detail([account(1)], uid(71)));
    });
    renderScreen(<ChannelHealthTenant id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByText('…0072')).toBeTruthy();
    expect(calls.some((c) => c.search.includes(`cursor=${uid(71)}`))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
  });

  it('says the tenant was not found on 404', async () => {
    mockApi(() => problem(404, 'NOT_FOUND'));
    renderScreen(<ChannelHealthTenant id={ID} />);
    expect(await screen.findByText(/Không tìm thấy tenant/)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Làm mới' })).toBeNull();
    expect(screen.queryByText(GATE_NOTE)).toBeNull();
  });
});
