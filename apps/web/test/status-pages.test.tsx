// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { ForbiddenPage, NotFoundPage } from '../components/app/status-page';

afterEach(cleanup);

const renderPage = (ui: React.ReactNode) =>
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      {ui}
    </IntlProvider>,
  );

describe('status pages', () => {
  it('404 does not say whether the page exists', () => {
    renderPage(<NotFoundPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Không tìm thấy trang' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về trang chủ' }).getAttribute('href')).toBe('/');
  });

  it('403 points to the manager', () => {
    renderPage(<ForbiddenPage />);
    expect(
      screen.getByRole('heading', { level: 1, name: 'Bạn chưa có quyền truy cập' }),
    ).toBeTruthy();
    expect(screen.getByText(/liên hệ quản lý/)).toBeTruthy();
  });
});
