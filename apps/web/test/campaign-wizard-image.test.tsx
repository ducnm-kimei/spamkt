// @vitest-environment jsdom
// US-CMP-26: the one image of a broadcast in the wizard (content step, save, remove).
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import type { Me } from '../lib/auth/use-me';
import type { Campaign } from '../lib/campaign/model';
import { emptyWizardDraft, wizardReducer } from '../lib/campaign/wizard';
import { json, managerMe, mockApi, renderScreen, uid } from './helpers/api-harness';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const manager = {
  ...managerMe,
  permissions: { ...managerMe.permissions, 'campaign.create': ALL, 'channel.view': ALL },
} as unknown as Me;
const campaign = (over: Record<string, unknown> = {}) =>
  ({
    id: uid(70),
    version: 1,
    status: 'draft',
    kind: 'broadcast',
    name: 'Ưu đãi',
    branchId: uid(2),
    channelAccountId: uid(10),
    segmentId: uid(50),
    template: 'Chào {ten_khach}',
    startsAt: null,
    image: null,
    ...over,
  }) as unknown as Campaign;
const stored = { mimeType: 'image/png', sizeBytes: 3, width: 1, height: 1 };
const png = (name = 'uu-dai.png', size = 3, type = 'image/png') =>
  new File([new Uint8Array(size)], name, { type });

function setup() {
  return mockApi((c) => {
    if (c.path === '/segments')
      return json({
        items: [{ id: uid(50), name: 'Khách Q1', branchId: uid(2), status: 'active', version: 1 }],
        nextCursor: null,
      });
    if (c.path === '/channel-accounts/health') return json({ items: [], nextCursor: null });
    if (c.path === `/campaigns/${uid(70)}/image`) return json({ url: 'https://files.test/a.png' });
    if (c.path === '/campaigns/images') return json({ imageId: uid(90), ...stored }, 201);
    if (c.method === 'PATCH') return json(campaign({ version: 2 }));
    return undefined;
  });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function contentStep() {
  for (let i = 0; i < 2; i++) {
    vi.advanceTimersByTime(500);
    await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
  }
  await screen.findByRole('heading', { level: 2, name: 'Nội dung' });
}
const preview = () => screen.queryByRole('img', { name: 'Ảnh gửi kèm tin' });
const input = () => screen.getByLabelText<HTMLInputElement>(/Ảnh gửi kèm \(không bắt buộc\)/);
const save = () => userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));

describe('campaign image in the wizard', () => {
  it('previews a chosen image, uploads it on save and attaches its id', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={manager} initial={campaign()} />);
    await contentStep();
    expect(preview()).toBeNull();
    await userEvent.upload(input(), png());
    expect(preview()?.getAttribute('src')).toBe('blob:preview');
    await save();
    await screen.findByText('Đã lưu nháp.');
    const upload = calls.find((c) => c.path === '/campaigns/images')!;
    expect(upload.search).toBe(`?branchId=${uid(2)}`);
    expect(upload.headers['content-type']).toBe('image/png');
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
      version: 1,
      imageId: uid(90),
    });
  });

  it('shows the stored image and removes it with imageId null', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={manager} initial={campaign({ image: stored })} />);
    await contentStep();
    await vi.waitFor(() => expect(preview()?.getAttribute('src')).toBe('https://files.test/a.png'));
    await userEvent.click(screen.getByRole('button', { name: 'Bỏ ảnh' }));
    expect(preview()).toBeNull();
    await save();
    await screen.findByText('Đã lưu nháp.');
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ version: 1, imageId: null });
    expect(calls.some((c) => c.path === '/campaigns/images')).toBe(false);
  });

  it('refuses another type or more than 5 MB before any upload', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={manager} initial={campaign()} />);
    await contentStep();
    await userEvent.upload(input(), png('a.gif', 3, 'image/gif'), { applyAccept: false });
    expect(screen.getByRole('alert').textContent).toBe('Chỉ nhận ảnh JPEG hoặc PNG.');
    await userEvent.upload(input(), png('a.png', 5 * 1024 * 1024 + 1));
    expect(screen.getByRole('alert').textContent).toBe('Ảnh tối đa 5 MB.');
    expect(preview()).toBeNull();
    expect(calls.some((c) => c.path === '/campaigns/images')).toBe(false);
  });
});

describe('reload after a conflict', () => {
  const saved = {
    name: 'Ưu đãi',
    segmentId: uid(50),
    template: 'Chào',
    startDate: '',
    startTime: '',
  } as unknown as Parameters<typeof wizardReducer>[1] extends infer A
    ? A extends { type: 'load'; saved: infer S }
      ? S
      : never
    : never;

  it.each([
    ['a removal', null],
    ['a pending file', png()],
  ])('drops %s made over the older copy, so the server image stays', (_name, image) => {
    const draft = { ...emptyWizardDraft(uid(2)), image };
    const loaded = wizardReducer(draft, { type: 'load', saved });
    expect(loaded.image).toBeUndefined();
  });
});
