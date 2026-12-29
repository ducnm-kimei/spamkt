// @vitest-environment jsdom
// S6-13c: segment preview panel. Counts come from the server; the panel never shows phones.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentPreview } from '../components/campaign/segment-preview';
import type { PreviewSource } from '../lib/campaign/preview';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const withChannel = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'channel.view': ALL },
} as unknown as Me;
const withoutChannel = ownerMe as unknown as Me;

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const Q1_ACCOUNT = uid(10);
const health = {
  items: [
    {
      id: Q1_ACCOUNT,
      branchId: uid(2),
      branchName: 'Cơ sở Q1',
      displayName: 'Zalo Q1',
      sessionState: 'connected',
      drops24h: 0,
      lastConnectedAt: null,
      lastEventAt: null,
      lastProbeAt: null,
      statusChangedAt: '2026-11-20T03:00:00.000Z',
      statusReason: null,
      unconfirmed: false,
    },
  ],
  nextCursor: null,
  asOf: '2026-11-20T03:00:00.000Z',
};
const result = (sample: unknown = null) => ({
  total: 360,
  afterExclusions: 312,
  exclusions: [
    { reason: 'recent_contact', count: 7 },
    { reason: 'no_thread', count: 41 },
    { reason: 'opted_out', count: 0 },
  ],
  notEvaluated: ['frequency_cap'],
  sample,
});

function setup(preview: (call: Call) => Response | Promise<Response> = () => json(result())) {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === '/segments/preview' && c.method === 'POST') return preview(c);
    return undefined;
  });
}
const posts = (calls: Call[]) => calls.filter((c) => c.path === '/segments/preview');
const run = async () =>
  userEvent.click(await screen.findByRole('button', { name: 'Xem số khách' }));
const FILTER = { tiers: ['vip'] };

describe('segment preview', () => {
  it('posts the draft filter for the branch account and shows the counts', async () => {
    const calls = setup();
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    expect(((await screen.findByLabelText('Tài khoản Zalo gửi')) as HTMLSelectElement).value).toBe(
      Q1_ACCOUNT,
    );
    await run();
    expect(await screen.findByText('312 khách phù hợp sau loại trừ an toàn')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.body).toEqual({
      channelAccountId: Q1_ACCOUNT,
      filterVersion: 1,
      filter: FILTER,
    });
    expect(screen.getByText('Lọc ra 360')).toBeTruthy();
    expect(screen.getByText('Chưa có hội thoại Zalo 41')).toBeTruthy();
    expect(screen.getByText('Vừa trao đổi trong 24 giờ 7')).toBeTruthy();
    expect(screen.queryByText(/Không nhận campaign/)).toBeNull();
    expect(screen.getByText(/Chưa tính giới hạn số tin mỗi khách/)).toBeTruthy();
    expect(screen.getByText(/Segment luôn cập nhật/)).toBeTruthy();
    expect(screen.queryByText(/Ví dụ khách/)).toBeNull();
  });

  it.each([
    ['an empty sample', [], null],
    ['an unnamed customer', [{ id: uid(70), name: null, phone: null }], 'Khách chưa có tên'],
  ])('handles %s', async (_label, sample, expected) => {
    setup(() => json(result(sample)));
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    await run();
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    if (expected === null) expect(screen.queryByText(/Ví dụ khách/)).toBeNull();
    else expect(screen.getByText(new RegExp(`Ví dụ khách:.*${expected}`))).toBeTruthy();
  });

  it('shows how hand-picked and excluded customers changed the audience', async () => {
    setup(() =>
      json({
        total: 128,
        includedAdded: 12,
        excludedRemoved: 3,
        remaining: 137,
        afterExclusions: 100,
        exclusions: [{ reason: 'no_thread', count: 37 }],
        notEvaluated: [],
        sample: null,
      }),
    );
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    await run();
    expect(await screen.findByText('100 khách phù hợp sau loại trừ an toàn')).toBeTruthy();
    expect(screen.getByText('Lọc ra 128')).toBeTruthy();
    expect(screen.getByText('+12 khách chỉ định thêm')).toBeTruthy();
    expect(screen.getByText('−3 khách loại trừ')).toBeTruthy();
    expect(screen.getByText('Còn 137 trước loại trừ an toàn')).toBeTruthy();
  });

  it.each([
    [
      'zero lists',
      {
        total: 360,
        includedAdded: 0,
        excludedRemoved: 0,
        remaining: 360,
        afterExclusions: 312,
        exclusions: [],
        notEvaluated: [],
        sample: null,
      },
    ],
    ['a legacy DTO without the new fields', result()],
  ])('hides the manual breakdown for %s', async (_label, dto) => {
    setup(() => json(dto));
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    await run();
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    expect(screen.queryByText(/khách chỉ định thêm/)).toBeNull();
    expect(screen.queryByText(/khách loại trừ/)).toBeNull();
    expect(screen.queryByText(/trước loại trừ an toàn/)).toBeNull();
  });

  it('shows only the include and remaining lines when nothing was excluded', async () => {
    setup(() =>
      json({
        total: 50,
        includedAdded: 5,
        excludedRemoved: 0,
        remaining: 55,
        afterExclusions: 55,
        exclusions: [],
        notEvaluated: [],
        sample: null,
      }),
    );
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    await run();
    expect(await screen.findByText('+5 khách chỉ định thêm')).toBeTruthy();
    expect(screen.getByText('Còn 55 trước loại trừ an toàn')).toBeTruthy();
    expect(screen.queryByText(/khách loại trừ/)).toBeNull();
  });

  it('never renders a phone number in the breakdown or sample', async () => {
    setup(() =>
      json({
        total: 128,
        includedAdded: 12,
        excludedRemoved: 3,
        remaining: 137,
        afterExclusions: 100,
        exclusions: [],
        notEvaluated: [],
        sample: [{ id: uid(70), name: 'Lan', greetingName: 'Lan', phone: '0901234567' }],
      }),
    );
    const view = renderScreen(
      <SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />,
    );
    await run();
    expect(await screen.findByText('+12 khách chỉ định thêm')).toBeTruthy();
    expect(view.container.textContent ?? '').not.toMatch(/\b0\d{9}\b/);
  });

  it('never renders a sample phone', async () => {
    setup(() =>
      json(
        result([
          { id: uid(70), name: 'Lan', greetingName: 'Lan', phone: '09xx xxx 123' },
          { id: uid(71), name: 'Mai', greetingName: 'Mai', phone: null },
        ]),
      ),
    );
    const view = renderScreen(
      <SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />,
    );
    await run();
    expect(await screen.findByText('Ví dụ khách: Lan · Mai')).toBeTruthy();
    expect(view.container.textContent).not.toContain('09xx');
  });

  it('asks for channel.view and calls nothing without it', async () => {
    const calls = setup();
    renderScreen(
      <SegmentPreview me={withoutChannel} branchId={uid(2)} source={{ filter: FILTER }} />,
    );
    expect(
      await screen.findByText('Cần quyền xem Kênh Zalo để tính số khách theo tài khoản gửi.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xem số khách' })).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.path === '/channel-accounts/health')).toHaveLength(0);
    expect(posts(calls)).toHaveLength(0);
  });

  it('points to the Zalo settings when the branch has no account', async () => {
    const calls = setup();
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(3)} source={{ filter: FILTER }} />);
    expect(await screen.findByText('Cơ sở này chưa có tài khoản Zalo.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kết nối Zalo' }).getAttribute('href')).toBe(
      '/cai-dat/kenh-zalo',
    );
    expect(screen.queryByRole('button', { name: 'Xem số khách' })).toBeNull();
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([
    [403, 'CAMPAIGN_DISABLED', 'Gói hiện tại chưa có tính năng Campaign. Liên hệ để nâng gói.'],
    [404, 'NOT_FOUND', 'Không tìm thấy hoặc bạn không có quyền xem.'],
  ])('shows the %s %s sentence', async (status, code, sentence) => {
    setup(() => problem(status, code));
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    await run();
    expect((await screen.findByRole('alert')).textContent).toContain(sentence);
  });

  it('ignores a second click while pending', async () => {
    let release: (r: Response) => void = () => undefined;
    const calls = setup(() => new Promise<Response>((r) => (release = r)));
    renderScreen(<SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter: FILTER }} />);
    const button = await screen.findByRole('button', { name: 'Xem số khách' });
    fireEvent.click(button);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    fireEvent.click(button);
    release(json(result()));
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    expect(posts(calls)).toHaveLength(1);
  });

  it('marks the result stale when the filter changes', async () => {
    setup();
    function Harness() {
      const [filter, setFilter] = useState<Record<string, unknown>>(FILTER);
      return (
        <>
          <button type="button" onClick={() => setFilter({ tiers: ['new'] })}>
            đổi
          </button>
          <SegmentPreview me={withChannel} branchId={uid(2)} source={{ filter }} />
        </>
      );
    }
    renderScreen(<Harness />);
    await run();
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    expect(screen.queryByText('Bộ lọc đã đổi. Bấm Xem số khách để tính lại.')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'đổi' }));
    expect(screen.getByText('Bộ lọc đã đổi. Bấm Xem số khách để tính lại.')).toBeTruthy();
  });

  it('runs once per distinct body in auto mode with a fixed account', async () => {
    const calls = setup();
    const onResult = vi.fn();
    function Harness() {
      const [source, setSource] = useState<PreviewSource>({ segmentId: uid(50) });
      return (
        <>
          <button type="button" onClick={() => setSource({ segmentId: uid(50) })}>
            same
          </button>
          <button type="button" onClick={() => setSource({ segmentId: uid(51) })}>
            next
          </button>
          <SegmentPreview
            me={withChannel}
            branchId={uid(2)}
            source={source}
            channelAccountId={Q1_ACCOUNT}
            auto
            onResult={onResult}
          />
        </>
      );
    }
    renderScreen(<Harness />);
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.body).toEqual({ channelAccountId: Q1_ACCOUNT, segmentId: uid(50) });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Tài khoản Zalo gửi')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xem số khách' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'same' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(posts(calls)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'next' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)[1]?.body).toEqual({ channelAccountId: Q1_ACCOUNT, segmentId: uid(51) });
  });
});
