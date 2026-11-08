// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, expect, it } from 'vitest';
import { ContentSkeleton } from '../components/app/content-skeleton';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

afterEach(cleanup);

it('announces loading once and hides the noninteractive placeholder shapes', () => {
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <ContentSkeleton />
    </IntlProvider>,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Đang tải…');
  expect(screen.getAllByRole('status')).toHaveLength(1);
  expect(status.querySelector('[aria-hidden="true"]')).toBeTruthy();
  expect(within(status).queryByRole('link')).toBeNull();
  expect(within(status).queryByRole('button')).toBeNull();
});
