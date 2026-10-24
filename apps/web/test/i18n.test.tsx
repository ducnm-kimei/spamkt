// @vitest-environment jsdom
// S1-17a: the Vietnamese i18n foundation (lib/i18n.ts, lib/i18n-provider.tsx) and its place in the
// root layout. Rendered with Testing Library in jsdom; the server render is react-dom/server.
import { act, cleanup, render, screen } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { useFormatter, useLocale, useTimeZone, useTranslations } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootLayout, { metadata } from '../app/layout';
import { DEFAULT_LOCALE, messages, TIME_ZONE, translator } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { QueryProvider } from '../lib/query-provider';

afterEach(cleanup);

// 2026-10-24 17:30 UTC is already 00:30 on the 25th in Ho Chi Minh City (UTC+7, no DST).
const LATE_EVENING_UTC = new Date('2026-10-24T17:30:00.000Z');

function Probe() {
  const t = useTranslations('offline');
  const format = useFormatter();
  return (
    <p>
      <span data-testid="text">{t('body', { product: messages.meta.title })}</span>
      <span data-testid="locale">{useLocale()}</span>
      <span data-testid="zone">{useTimeZone()}</span>
      <time data-testid="time">
        {format.dateTime(LATE_EVENING_UTC, { dateStyle: 'short', timeStyle: 'short' })}
      </time>
    </p>
  );
}

describe('translator (server components and metadata)', () => {
  it('reads the Vietnamese catalog and fills placeholders', () => {
    expect(DEFAULT_LOCALE).toBe('vi');
    expect(translator('meta.title')).toBe(messages.meta.title);
    expect(translator('offline.body', { product: 'Spa A' })).toBe(
      messages.offline.body.replace('{product}', 'Spa A'),
    );
  });

  it('formats dates in Asia/Ho_Chi_Minh, not in the machine time zone', () => {
    expect(TIME_ZONE).toBe('Asia/Ho_Chi_Minh');
    const expected = new Intl.DateTimeFormat('vi', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(LATE_EVENING_UTC);
    expect(expected).toContain('00:30');
    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByTestId('time').textContent).toBe(expected);
  });
});

describe('I18nProvider (client components)', () => {
  it('gives client components the vi locale, catalog and time zone', () => {
    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByTestId('text').textContent).toBe(
      messages.offline.body.replace('{product}', messages.meta.title),
    );
    expect(screen.getByTestId('locale').textContent).toBe('vi');
    expect(screen.getByTestId('zone').textContent).toBe('Asia/Ho_Chi_Minh');
  });

  it('hydrates the server markup without a mismatch', async () => {
    const tree = (
      <I18nProvider>
        <Probe />
      </I18nProvider>
    );
    const container = document.createElement('div');
    container.innerHTML = renderToString(tree);
    document.body.append(container);
    const serverHtml = container.innerHTML;
    const onRecoverableError = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, tree, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe(serverHtml);
    act(() => root?.unmount());
    container.remove();
    consoleError.mockRestore();
  });
});

describe('root layout', () => {
  const layout = () =>
    RootLayout({ children: 'page' }) as ReactElement<{ lang: string; children: ReactElement }>;
  const bodyChildren = () => {
    const body = layout().props.children as ReactElement<{ children: ReactNode }>;
    return [body.props.children].flat().filter(isValidElement) as ReactElement<{
      children: ReactNode;
    }>[];
  };

  it('declares Vietnamese on <html> and keeps the translated metadata', () => {
    expect(layout().props.lang).toBe('vi');
    expect(metadata.title).toBe(messages.meta.title);
    expect(metadata.description).toBe(messages.meta.description);
    expect(metadata.applicationName).toBe(messages.meta.title);
  });

  it('wraps the page in the i18n and query providers', () => {
    const [i18n] = bodyChildren();
    expect(i18n?.type).toBe(I18nProvider);
    const query = i18n?.props.children as ReactElement<{ children: ReactNode }>;
    expect(query.type).toBe(QueryProvider);
    expect(query.props.children).toBe('page');
  });
});
