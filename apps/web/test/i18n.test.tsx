// @vitest-environment jsdom
// S1-17a: the Vietnamese i18n foundation (lib/i18n.ts, lib/i18n.server.ts, lib/i18n-provider.tsx)
// and its place in the root layout. Rendered with Testing Library in jsdom; the server render is
// react-dom/server.
import { act, cleanup, render, screen } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { useFormatter, useLocale, useTimeZone, useTranslations } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootLayout, { generateMetadata } from '../app/layout';
import { ToastProvider } from '../components/ui/toast';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { translator } from '../lib/i18n.server';
import { QueryProvider } from '../lib/query-provider';

// The default brand: no Host header, so no brand lookup is made.
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

const MACHINE_TZ = process.env.TZ;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (MACHINE_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = MACHINE_TZ;
});

// 2026-10-24 17:30 UTC is already 00:30 on the 25th in Ho Chi Minh City (UTC+7, no DST).
const LATE_EVENING_UTC = new Date('2026-10-24T17:30:00.000Z');
const RENDERED_AT = new Date('2026-10-24T17:32:00.000Z');
const SHOWN_TIME = '00:30 25/10/26';
const SHOWN_RELATIVE = '2 phút trước';

function Probe() {
  const t = useTranslations('offline');
  const format = useFormatter();
  return (
    <p>
      <span data-testid="text">{t('body', { product: 'Spa A' })}</span>
      <span data-testid="locale">{useLocale()}</span>
      <span data-testid="zone">{useTimeZone()}</span>
      <time data-testid="time">
        {format.dateTime(LATE_EVENING_UTC, { dateStyle: 'short', timeStyle: 'short' })}
      </time>
      {/* No explicit `now`: the provider's. */}
      <span data-testid="relative">{format.relativeTime(LATE_EVENING_UTC)}</span>
    </p>
  );
}

const tree = (
  <I18nProvider now={RENDERED_AT}>
    <Probe />
  </I18nProvider>
);

describe('translator and server render', () => {
  it('reads the Vietnamese catalog and fills placeholders', () => {
    expect(DEFAULT_LOCALE).toBe('vi');
    expect(translator('meta.title')).toBe('Spa Marketing');
    expect(translator('offline.body', { product: 'Spa A' })).toBe(
      'Không kết nối được tới Spa A. Hãy kiểm tra Wi-Fi hoặc dữ liệu di động rồi thử lại.',
    );
  });

  it('formats dates in Asia/Ho_Chi_Minh, not in the machine time zone', () => {
    process.env.TZ = 'America/Los_Angeles';
    expect(TIME_ZONE).toBe('Asia/Ho_Chi_Minh');
    expect(renderToString(tree)).toContain(SHOWN_TIME);
  });
});

describe('I18nProvider (client components)', () => {
  it('gives client components the vi locale, catalog, time zone and render time', () => {
    process.env.TZ = 'Asia/Tokyo';
    render(tree);
    expect(screen.getByTestId('text').textContent).toBe(
      messages.offline.body.replace('{product}', 'Spa A'),
    );
    expect(screen.getByTestId('locale').textContent).toBe('vi');
    expect(screen.getByTestId('zone').textContent).toBe('Asia/Ho_Chi_Minh');
    expect(screen.getByTestId('time').textContent).toBe(SHOWN_TIME);
    expect(screen.getByTestId('relative').textContent).toBe(SHOWN_RELATIVE);
  });

  it('hydrates a server render made in another time zone and at an earlier clock', async () => {
    // The server (Node in a container) and the phone disagree on time zone and clock.
    process.env.TZ = 'America/Los_Angeles';
    const serverHour = new Intl.DateTimeFormat('vi', { timeStyle: 'short' }).format(
      LATE_EVENING_UTC,
    );
    const container = document.createElement('div');
    container.innerHTML = renderToString(tree);
    document.body.append(container);
    const serverHtml = container.innerHTML;

    process.env.TZ = 'Asia/Tokyo';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(RENDERED_AT.getTime() + 60 * 60 * 1000));
    // The two environments really do differ: without the fixed zone and `now`, text would too.
    expect(new Intl.DateTimeFormat('vi', { timeStyle: 'short' }).format(LATE_EVENING_UTC)).not.toBe(
      serverHour,
    );

    const onRecoverableError = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, tree, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe(serverHtml);
    expect(container.querySelector('time')?.textContent).toBe(SHOWN_TIME);
    expect(container.querySelector('[data-testid="relative"]')?.textContent).toBe(SHOWN_RELATIVE);
    act(() => root?.unmount());
    container.remove();
    consoleError.mockRestore();
  });
});

describe('root layout', () => {
  const layout = () =>
    RootLayout({ children: 'page' }) as ReactElement<{ lang: string; children: ReactElement[] }>;
  const bodyChildren = () => {
    // The theme init script adds a head sibling; select body instead of assuming a sole child.
    const body = layout().props.children.find((child) => child.type === 'body') as ReactElement<{
      children: ReactNode;
    }>;
    return [body.props.children].flat().filter(isValidElement) as ReactElement<{
      children: ReactNode;
      now?: Date;
    }>[];
  };

  it('declares Vietnamese on <html> and keeps the translated metadata', async () => {
    expect(layout().props.lang).toBe('vi');
    const metadata = await generateMetadata();
    expect(metadata.title).toBe(messages.meta.title);
    expect(metadata.description).toBe(messages.meta.description);
    expect(metadata.applicationName).toBe(messages.meta.title);
  });

  it('wraps the page in the i18n and query providers, with the render time as `now`', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(RENDERED_AT);
    const [i18n] = bodyChildren();
    expect(i18n?.type).toBe(I18nProvider);
    expect(i18n?.props.now).toEqual(RENDERED_AT);
    const query = i18n?.props.children as ReactElement<{ children: ReactNode }>;
    expect(query.type).toBe(QueryProvider);
    const toasts = query.props.children as ReactElement<{ children: ReactNode }>;
    expect(toasts.type).toBe(ToastProvider);
    expect(toasts.props.children).toBe('page');
  });
});
