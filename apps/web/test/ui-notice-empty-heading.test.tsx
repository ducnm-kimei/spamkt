// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeading } from '@/components/ui/page-heading';
import { SearchBox } from '@/components/ui/search-box';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';

afterEach(cleanup);

function Search() {
  const [value, setValue] = useState('');
  return <SearchBox label="Tìm khách hàng" value={value} onChange={setValue} />;
}

it('names the search input, accepts typing and hides its icon', async () => {
  const { container } = render(<Search />);
  const input = screen.getByRole('searchbox', { name: 'Tìm khách hàng' });
  expect(input.className.split(' ')).toContain('h-11');
  await userEvent.type(input, 'Ánh');
  expect((input as HTMLInputElement).value).toBe('Ánh');
  expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
});

it.each([
  ['info', false, 'note'],
  ['warning', false, 'note'],
  ['danger', false, 'note'],
  ['info', true, 'status'],
  ['warning', true, 'status'],
  ['danger', true, 'alert'],
] as const)('gives %s / live=%s the %s role', (tone, live, role) => {
  render(
    <Notice tone={tone} live={live}>
      Không tải được dữ liệu.
    </Notice>,
  );
  const notice = screen.getByRole(role);
  expect(notice.textContent).toBe('Không tải được dữ liệu.');
  expect(notice.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
});

it.each(['h2', 'h3', 'h4'] as const)('renders an empty state with a caller-chosen %s', (as) => {
  const { container } = render(
    <EmptyState
      as={as}
      title="Chưa có khách hàng"
      description="Thử thay đổi bộ lọc."
      actions={<button>Thử lại</button>}
    />,
  );
  expect(
    screen.getByRole('heading', { name: 'Chưa có khách hàng', level: Number(as.slice(1)) }),
  ).toBeTruthy();
  expect(screen.getByText('Thử thay đổi bộ lọc.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
});

it('renders one page h1 and its optional content and actions', () => {
  render(
    <PageHeading
      eyebrow="Kết nối và chăm sóc"
      title="Khách hàng"
      description="Quản lý hồ sơ khách hàng."
      actions={<button>Thêm khách hàng</button>}
    />,
  );
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  expect(screen.getByRole('heading', { level: 1 }).className.split(' ')).toEqual(
    expect.arrayContaining(['text-3xl', 'phone:text-2xl']),
  );
  expect(screen.getByText('Kết nối và chăm sóc')).toBeTruthy();
  expect(screen.getByText('Quản lý hồ sơ khách hàng.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thêm khách hàng' })).toBeTruthy();
});

it('hides skeletons and marks their group busy, respecting reduced motion', () => {
  const { container } = render(
    <SkeletonGroup>
      <Skeleton />
    </SkeletonGroup>,
  );
  const group = container.firstElementChild;
  const skeleton = group?.firstElementChild;
  expect(group?.getAttribute('aria-busy')).toBe('true');
  expect(skeleton?.getAttribute('aria-hidden')).toBe('true');
  expect(skeleton?.className.split(' ')).toEqual(
    expect.arrayContaining([
      'bg-line',
      'rounded-card',
      'animate-pulse',
      'motion-reduce:animate-none',
    ]),
  );
});
