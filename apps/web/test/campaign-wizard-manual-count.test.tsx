// @vitest-environment jsdom
// S18-07c: wizard audience step shows the saved segment's manual lists from its filter.
import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WizardStepAudience } from '../components/campaign/wizard-step-audience';
import type { Me } from '../lib/auth/use-me';
import { emptyWizardDraft } from '../lib/campaign/wizard';
import { json, mockApi, ownerMe, renderScreen, uid } from './helpers/api-harness';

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

const segment = (filterVersion: number, filter: Record<string, unknown>, id: number = 50) => ({
  id: uid(id),
  name: 'Khách Q1',
  branchId: null,
  filter,
  filterVersion,
  status: 'active',
  version: 1,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-20T03:00:00.000Z',
});

function renderAudience(chosen: ReturnType<typeof segment> | null) {
  mockApi((c) => {
    if (c.path === '/segments' && c.method === 'GET')
      return json({ items: chosen === null ? [] : [chosen], nextCursor: null });
    if (c.path === '/me') return json(ownerMe);
    return undefined;
  });
  const draft = {
    ...emptyWizardDraft(uid(2)),
    segmentId: chosen === null ? '' : chosen.id,
  };
  return renderScreen(
    <WizardStepAudience
      me={ownerMe as unknown as Me}
      draft={draft}
      dispatch={vi.fn()}
      errors={[]}
      onPreview={vi.fn()}
    />,
  );
}

describe('wizard audience manual-customer count', () => {
  it('shows the hand-picked counts, only-included note and edit link for a v2 segment', async () => {
    renderAudience(
      segment(2, {
        includeCustomerIds: [uid(60), uid(61)],
        excludeCustomerIds: [uid(62)],
        onlyIncluded: true,
      }),
    );
    expect(await screen.findByText('Khách chọn tay: 2 chỉ định, 1 loại trừ')).toBeTruthy();
    expect(screen.getByText('Chỉ gửi cho khách chỉ định')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Sửa segment (mở tab mới)' });
    expect(link.getAttribute('href')).toBe(`/campaign/segment?sua=${uid(50)}`);
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('shows the include count without the only-included note for a v2 segment with conditions', async () => {
    renderAudience(segment(2, { tiers: ['vip'], includeCustomerIds: [uid(60)] }));
    expect(await screen.findByText('Khách chọn tay: 1 chỉ định, 0 loại trừ')).toBeTruthy();
    expect(screen.queryByText('Chỉ gửi cho khách chỉ định')).toBeNull();
  });

  it.each([
    ['a v1 segment', segment(1, {})],
    ['a v2 segment without lists', segment(2, { tiers: ['vip'] })],
    ['an unparsable filter', segment(2, { x: 1 })],
    ['no segment chosen', null],
  ])('shows no manual count or edit link for %s', async (_label, chosen) => {
    renderAudience(chosen);
    await waitFor(() => {
      expect(
        screen.queryByLabelText('Nhóm khách') ??
          screen.queryByText('Chưa có segment dùng được cho cơ sở này.'),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/Khách chọn tay/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Sửa segment (mở tab mới)' })).toBeNull();
  });
});
