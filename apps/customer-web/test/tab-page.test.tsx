// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TabPage, { dynamicParams, generateStaticParams } from '../app/[tab]/page';

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/', notFound }));

afterEach(() => {
  cleanup();
  notFound.mockClear();
});

it('generates only the three known tab segments', () => {
  expect(dynamicParams).toBe(false);
  expect(generateStaticParams()).toEqual([
    { tab: 'lieu-trinh' },
    { tab: 'lich-hen' },
    { tab: 'tai-khoan' },
  ]);
});

it.each([
  ['lieu-trinh', 'Liệu trình'],
  ['lich-hen', 'Lịch hẹn'],
  ['tai-khoan', 'Tài khoản'],
])('renders the unavailable shell for %s', async (tab, title) => {
  const { container } = render(await TabPage({ params: Promise.resolve({ tab }) }));
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(title);
  expect(screen.getByRole('status').textContent).toContain('App của spa chưa mở.');
  expect(screen.queryByRole('button')).toBeNull();
  expect(container.textContent).not.toMatch(/\d|Đăng nhập/);
});

it('rejects an unsupported tab with notFound', async () => {
  await expect(TabPage({ params: Promise.resolve({ tab: 'tin-nhan' }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
  expect(notFound).toHaveBeenCalledOnce();
});
