// @vitest-environment jsdom
// S3-19a (US-PUSH-07; brainstorm §3.1; invariants 7, 10): the opened-notification metric. The API is
// a scripted fetch and the router a stand-in; no push service, nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { PUSH_SETTING_KINDS } from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import {
  PUSH_OPENED_PARAM,
  openedKind,
  usePushOpenedReport,
  withoutOpenedParam,
} from '../lib/push/opened';
import { json, mockApi, problem, renderScreen, type Call } from './helpers/api-harness';

const replace = vi.fn();
let pathname = '/hop-chat/c1';
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}));

function Reporter() {
  usePushOpenedReport();
  return <p>shell</p>;
}

beforeEach(() => {
  replace.mockReset();
  pathname = '/hop-chat/c1';
  search = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('openedKind', () => {
  it('uses the shared parameter name', () => {
    expect(PUSH_OPENED_PARAM).toBe('push');
  });

  it.each(PUSH_SETTING_KINDS)('returns %s', (kind) => {
    expect(openedKind(new URLSearchParams(`push=${kind}`))).toBe(kind);
  });

  it.each([
    ['diagnostic', 'push=diagnostic'],
    ['an upper-case kind', 'push=MESSAGE'],
    ['an empty value', 'push='],
    ['two values', 'push=message&push=queue'],
    ['no parameter', 'note=abc'],
    ['nothing', ''],
  ])('returns null for %s', (_case, query) => {
    expect(openedKind(new URLSearchParams(query))).toBeNull();
  });
});

describe('withoutOpenedParam', () => {
  it.each([
    ['/hop-chat/x', 'push=mention&note=n', '/hop-chat/x?note=n'],
    ['/hop-chat/x', 'push=mention', '/hop-chat/x'],
    ['/hop-chat/x', 'a=1&push=message&b=2', '/hop-chat/x?a=1&b=2'],
    ['/hop-chat/x', 'push=a&push=b', '/hop-chat/x'],
    ['/hop-chat/x', '', '/hop-chat/x'],
  ])('%s + ?%s -> %s', (path, query, expected) => {
    expect(withoutOpenedParam(path, new URLSearchParams(query))).toBe(expected);
  });
});

describe('usePushOpenedReport', () => {
  const opened = (calls: Call[]) => calls.filter((c) => c.path === '/push/opened');

  it('reports one opened notification and strips the marker at once', async () => {
    search = 'push=message';
    const calls = mockApi(() => undefined);
    renderScreen(<Reporter />);
    await waitFor(() => expect(opened(calls)).toHaveLength(1));
    expect(opened(calls)[0]).toMatchObject({ method: 'POST', body: { kind: 'message' } });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/hop-chat/c1', { scroll: false });
  });

  it('does not report twice for the same URL on a re-render', async () => {
    search = 'push=message';
    const calls = mockApi(() => undefined);
    let bump: () => void = () => {};
    const Host = () => {
      const [, set] = useState(0);
      bump = () => set((n) => n + 1);
      return <Reporter />;
    };
    renderScreen(<Host />);
    await waitFor(() => expect(opened(calls)).toHaveLength(1));
    act(() => bump());
    act(() => bump());
    await act(async () => {});
    expect(opened(calls)).toHaveLength(1);
  });

  it('does not report a diagnostic marker', async () => {
    search = 'push=diagnostic';
    const calls = mockApi(() => undefined);
    renderScreen(<Reporter />);
    await act(async () => {});
    expect(opened(calls)).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
  });

  it('keeps the other parameters when it strips the marker', async () => {
    search = 'push=mention&note=n1';
    mockApi(() => undefined);
    renderScreen(<Reporter />);
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    expect(replace).toHaveBeenCalledWith('/hop-chat/c1?note=n1', { scroll: false });
  });

  it('swallows an API failure: no throw, no toast, still strips the marker', async () => {
    search = 'push=queue';
    const calls = mockApi(() => problem(503, 'UNAVAILABLE'));
    renderScreen(<Reporter />);
    await waitFor(() => expect(opened(calls)).toHaveLength(1));
    await act(async () => {});
    expect(replace).toHaveBeenCalledExactlyOnceWith('/hop-chat/c1', { scroll: false });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(opened(calls)).toHaveLength(1); // no retry
  });

  it('waits for an authenticated session, then reports once', async () => {
    search = 'push=sla';
    const calls = mockApi(() => json({ ok: true }));
    let session: AuthSession | undefined;
    function Grab() {
      session = useAuthSession();
      return null;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Grab />
          <Reporter />
        </AuthProvider>
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(opened(calls)).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
    act(() => session?.establish('T'));
    await waitFor(() => expect(opened(calls)).toHaveLength(1));
    expect(opened(calls)[0]?.body).toEqual({ kind: 'sla' });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/hop-chat/c1', { scroll: false });
  });
});
