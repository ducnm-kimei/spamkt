// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ForbiddenPage, NotFoundPage } from '../components/app/status-page';

afterEach(cleanup);

describe('status pages', () => {
  it('404 does not say whether the page exists', () => {
    render(<NotFoundPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Không tìm thấy trang' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('403 points to the manager', () => {
    render(<ForbiddenPage />);
    expect(
      screen.getByRole('heading', { level: 1, name: 'Bạn chưa có quyền truy cập' }),
    ).toBeTruthy();
    expect(screen.getByText(/liên hệ quản lý/)).toBeTruthy();
  });
});
