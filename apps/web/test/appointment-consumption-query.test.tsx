// @vitest-environment jsdom
// S8-17b2: the appointment consumption hooks. The API is a scripted fetch; no real service is
// reached. Covers query keys, consume-only availability, the independently scoped deduction read,
// no unauthorized requests, cache hidden after 401/403/404 and revocation, the Idempotency-Key on
// the frozen body, the synchronous double-submit guard, and invalidation after a recorded use.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import baseMessages from '../messages/vi.json';
import inventoryContextMessages from '../messages/inventory-context.vi.json';
import { messages } from '../lib/i18n';
import { ME_QUERY_KEY } from '../lib/auth/use-me';
import {
  CONSUMPTION_KEY,
  consumptionKeys,
  useAppointmentDeduction,
  useConsumptionAccess,
  useConsumptionAvailability,
  useConsumptionExtras,
  useConsumptionOptions,
  useRecordConsumption,
} from '../lib/appointments/consumption';
import type {
  ConsumptionAppointmentRef,
  ConsumptionRequestBody,
  ConsumptionViewer,
} from '../lib/appointments/consumption-model';
import { json, problem, renderScreen } from './helpers/api-harness';

const USER = '0190a000-0000-7000-8000-000000000001';
const OTHER = '0190a000-0000-7000-8000-000000000002';
const BRANCH = '0190a000-0000-7000-8000-0000000000b1';
const OTHER_BRANCH = '0190a000-0000-7000-8000-0000000000b2';
const APPT = '0190a000-0000-7000-8000-0000000000a1';
const WH = '0190a000-0000-7000-8000-0000000000d1';
const P1 = '0190a000-0000-7000-8000-0000000000e1';

type Scope = { all: boolean; branchIds: string[]; assigned: boolean; own: boolean };
const none: Scope = { all: false, branchIds: [], assigned: false, own: false };
const assigned: Scope = { ...none, assigned: true };
const branch = (...ids: string[]): Scope => ({ ...none, branchIds: ids });
const all: Scope = { ...none, all: true };

const meWith = (permissions: Record<string, Scope>) => ({
  user: { id: USER, fullName: 'KTV', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: BRANCH, name: 'Q1' }],
  permissions,
});

const appt = (over: Partial<ConsumptionAppointmentRef> = {}): ConsumptionAppointmentRef => ({
  id: APPT,
  branchId: BRANCH,
  status: 'in_progress',
  performerUserId: USER,
  ...over,
});

const OPTIONS = {
  appointmentId: APPT,
  branchId: BRANCH,
  serviceId: '0190a000-0000-7000-8000-0000000000c1',
  status: 'in_progress',
  restrictedToNorm: false,
  norm: [],
  warehouses: [{ id: WH, name: 'Kho', isDefault: true }],
  lots: [],
};
const BODY: ConsumptionRequestBody = {
  warehouseId: WH,
  lines: [{ productId: P1, enteredUnit: 'ml', enteredQuantity: '2' }],
};
const RESULT = { document: { id: OTHER }, lines: [] };

interface Call {
  method: string;
  path: string;
  search: string;
  key: string | null;
  body: unknown;
  signal: AbortSignal;
}

/** Scripted fetch that also records the Idempotency-Key header and the abort signal. */
function stubApi(route: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const text = await request.text();
      const call: Call = {
        method: request.method,
        path: url.pathname.replace('/api', ''),
        search: url.search,
        key: request.headers.get('Idempotency-Key'),
        body: text ? JSON.parse(text) : null,
        signal: request.signal,
      };
      calls.push(call);
      return route(call);
    }),
  );
  return calls;
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderHookInScreen<T>(hook: () => T, client = newClient()) {
  const result: { current?: T } = {};
  function Probe() {
    result.current = hook();
    return null;
  }
  const screen = renderScreen(<Probe />, client);
  return { result: result as { current: T }, client, screen };
}

/** Every hook a detail sheet would mount, wired like the component will wire them. */
function useAll(appointment: ConsumptionAppointmentRef, open = false, q = '') {
  const access = useConsumptionAccess(appointment);
  const availability = useConsumptionAvailability(access.viewer, access.hasConsumeGrant);
  const deduction = useAppointmentDeduction(access.viewer, appointment);
  const options = useConsumptionOptions(access.viewer, appointment, {
    available: availability.status === 'ready',
    open,
  });
  const extras = useConsumptionExtras(access.viewer, appointment, {
    q,
    enabled: open && options.data?.restrictedToNorm === false,
  });
  return { access, availability, deduction, options, extras };
}

const paths = (calls: Call[]) => calls.map((c) => `${c.method} ${c.path}`);
const isInventoryPath = (p: string) => p.includes('/inventory');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('consumption messages', () => {
  it('composes the additive catalog without overlapping vi.json namespaces', () => {
    const base = Object.keys(baseMessages);
    for (const ns of Object.keys(inventoryContextMessages)) expect(base).not.toContain(ns);
    expect(messages.appointmentConsumption.action).toBe(
      inventoryContextMessages.appointmentConsumption.action,
    );
    expect(messages.appointments).toBe(baseMessages.appointments);
  });
});

describe('consumption query keys', () => {
  const v = (permissions: Record<string, Scope>, userId: string | null = USER) =>
    ({ userId, permissions }) as ConsumptionViewer;
  it('include user, scope, appointment, status and search', () => {
    const a = consumptionKeys.extras(v({ 'inventory.consume': assigned }), appt(), 'serum');
    expect(a.slice(0, 1)).toEqual([...CONSUMPTION_KEY]);
    expect(a).toContain(USER);
    expect(a).toContain(APPT);
    expect(a).toContain('in_progress');
    expect(a).toContain('serum');
    const k = (x: readonly unknown[]) => JSON.stringify(x);
    const base = k(consumptionKeys.deduction(v({ 'inventory.consume': assigned }), appt()));
    expect(k(consumptionKeys.deduction(v({ 'inventory.consume': all }), appt()))).not.toBe(base);
    expect(
      k(consumptionKeys.deduction(v({ 'inventory.consume': assigned }, OTHER), appt())),
    ).not.toBe(base);
    expect(
      k(
        consumptionKeys.deduction(
          v({ 'inventory.consume': assigned }),
          appt({ status: 'completed' }),
        ),
      ),
    ).not.toBe(base);
    expect(
      k(
        consumptionKeys.deduction(
          v({ 'inventory.consume': assigned }),
          appt({ id: APPT.toUpperCase() }),
        ),
      ),
    ).toBe(base);
    expect(k(consumptionKeys.extras(v({}), appt(), 'a'))).not.toBe(
      k(consumptionKeys.extras(v({}), appt(), 'b')),
    );
  });
});

describe('consumption reads', () => {
  it('retains and deduplicates lots from all extra-material pages', async () => {
    const lot = { warehouseId: WH, productId: P1, lotCode: 'LO-01', expiryDate: '2027-01-31' };
    stubApi((c) => {
      const next = new URLSearchParams(c.search).has('cursor');
      return json({
        ...OPTIONS,
        lots: next
          ? [
              {
                ...lot,
                warehouseId: WH.toUpperCase(),
                productId: P1.toUpperCase(),
                lotCode: 'lo-01',
              },
              { ...lot, lotCode: 'LO-02' },
              { ...lot, warehouseId: OTHER },
              { ...lot, productId: OTHER },
            ]
          : [lot],
        extraMaterials: { items: [], nextCursor: next ? null : 'page-2' },
      });
    });
    const viewer: ConsumptionViewer = { userId: USER, permissions: { 'inventory.consume': all } };
    const { result } = renderHookInScreen(() =>
      useConsumptionExtras(viewer, appt(), { q: '', enabled: true }),
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.hasMore).toBe(false));
    expect(result.current.lots).toEqual([
      lot,
      { ...lot, lotCode: 'LO-02' },
      { ...lot, warehouseId: OTHER },
      { ...lot, productId: OTHER },
    ]);
  });

  it('consume-only performer: availability, deduction, options on open; no reader lists', async () => {
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.consume': assigned }));
      if (c.path === '/inventory/appointments/availability') return json({ enabled: true });
      if (c.path.endsWith('/deduction')) return json({ appointmentId: APPT, status: 'none' });
      if (c.path.endsWith('/consumption-options')) return json(OPTIONS);
      return problem(500, 'UNEXPECTED');
    });
    const first = renderHookInScreen(() => useAll(appt(), false));
    await waitFor(() => expect(first.result.current.deduction.status).toBe('ready'));
    expect(first.result.current.availability.status).toBe('ready');
    expect(first.result.current.access.canConsume).toBe(true);
    expect(paths(calls).filter((p) => p.includes('consumption-options'))).toEqual([]);
    cleanup();

    const second = renderHookInScreen(() => useAll(appt(), true));
    await waitFor(() => expect(second.result.current.options.status).toBe('ready'));
    await waitFor(() => expect(second.result.current.extras.status).toBe('ready'));
    const inventory = paths(calls).filter(isInventoryPath);
    for (const p of inventory)
      expect(p).toMatch(
        /^GET \/inventory\/appointments\/(availability|[0-9a-f-]+\/(deduction|consumption-options))$/,
      );
    const extra = calls.find((c) => c.search.includes('includeExtra'));
    expect(extra?.search).toContain('includeExtra=true');
    expect(extra?.search).toContain('limit=20');
  });

  it('reader-only: deduction for a covered branch, never availability or options', async () => {
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.view': branch(BRANCH) }));
      if (c.path.endsWith('/deduction')) return json({ appointmentId: APPT, status: 'deducted' });
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderHookInScreen(() =>
      useAll(appt({ performerUserId: OTHER, status: 'confirmed' }), true),
    );
    await waitFor(() => expect(result.current.deduction.data?.status).toBe('deducted'));
    expect(result.current.access.canConsume).toBe(false);
    expect(result.current.availability.status).toBe('idle');
    expect(result.current.options.status).toBe('idle');
    expect(paths(calls).filter(isInventoryPath)).toEqual([
      `GET /inventory/appointments/${APPT}/deduction`,
    ]);
  });

  it('makes no inventory request without a grant, for another branch or for others', async () => {
    for (const permissions of [
      {},
      { 'inventory.view': branch(OTHER_BRANCH) },
      { 'inventory.view': assigned, 'appointment.view': all },
    ] as Record<string, Scope>[]) {
      const calls = stubApi((c) =>
        c.path === '/me' ? json(meWith(permissions)) : problem(500, 'UNEXPECTED'),
      );
      const { result } = renderHookInScreen(() => useAll(appt({ performerUserId: OTHER }), true));
      await waitFor(() => expect(result.current.access.viewer.userId).toBe(USER));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(paths(calls).filter(isInventoryPath)).toEqual([]);
      expect(result.current.deduction.status).toBe('idle');
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('assigned consume on another performer reads nothing appointment-specific', async () => {
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.consume': assigned }));
      if (c.path === '/inventory/appointments/availability') return json({ enabled: true });
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderHookInScreen(() => useAll(appt({ performerUserId: OTHER }), true));
    await waitFor(() => expect(result.current.availability.status).toBe('ready'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(paths(calls).filter(isInventoryPath)).toEqual([
      'GET /inventory/appointments/availability',
    ]);
  });

  it('drops every cached answer after an unrecoverable 401', async () => {
    let deny = false;
    stubApi((c) => {
      if (c.path.startsWith('/auth')) return problem(401, 'UNAUTHENTICATED');
      if (c.path === '/me') return json(meWith({ 'inventory.view': branch(BRANCH) }));
      if (c.path.endsWith('/deduction'))
        return deny
          ? problem(401, 'UNAUTHENTICATED')
          : json({ appointmentId: APPT, status: 'deducted' });
      return problem(500, 'UNEXPECTED');
    });
    const { result, client } = renderHookInScreen(() => useAll(appt()));
    await waitFor(() => expect(result.current.deduction.status).toBe('ready'));
    deny = true;
    act(() => result.current.deduction.refetch());
    await waitFor(() => expect(result.current.deduction.data).toBeUndefined());
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: CONSUMPTION_KEY })
          .filter((q) => q.state.data !== undefined && !('denied' in (q.state.data as object))),
      ).toEqual([]),
    );
  });

  it.each([
    [403, 'PERMISSION_DENIED'],
    [404, 'NOT_FOUND'],
  ])('hides the cached deduction after %i and reads /me again', async (status, code) => {
    let deny = false;
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.view': branch(BRANCH) }));
      if (c.path.endsWith('/deduction'))
        return deny ? problem(status, code) : json({ appointmentId: APPT, status: 'deducted' });
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderHookInScreen(() => useAll(appt()));
    await waitFor(() => expect(result.current.deduction.status).toBe('ready'));
    const meBefore = calls.filter((c) => c.path === '/me').length;
    deny = true;
    act(() => result.current.deduction.refetch());
    await waitFor(() => expect(result.current.deduction.status).toBe('denied'));
    expect(result.current.deduction.data).toBeUndefined();
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/me').length).toBeGreaterThan(meBefore),
    );
  });

  it('plan disabled (403 on availability) hides the action and reads no options', async () => {
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.consume': assigned }));
      if (c.path === '/inventory/appointments/availability')
        return problem(403, 'INVENTORY_DISABLED');
      if (c.path.endsWith('/deduction')) return problem(403, 'INVENTORY_DISABLED');
      return problem(500, 'UNEXPECTED');
    });
    const { result } = renderHookInScreen(() => useAll(appt(), true));
    await waitFor(() => expect(result.current.availability.status).toBe('denied'));
    expect(result.current.options.status).toBe('idle');
    expect(paths(calls).some((p) => p.includes('consumption-options'))).toBe(false);
  });

  it('drops the cache as soon as /me no longer grants access (revocation)', async () => {
    let permissions: Record<string, Scope> = { 'inventory.consume': assigned };
    stubApi((c) => {
      if (c.path === '/me') return json(meWith(permissions));
      if (c.path === '/inventory/appointments/availability') return json({ enabled: true });
      if (c.path.endsWith('/deduction')) return json({ appointmentId: APPT, status: 'none' });
      if (c.path.endsWith('/consumption-options')) return json(OPTIONS);
      return json({ items: [], nextCursor: null });
    });
    const { result, client } = renderHookInScreen(() => useAll(appt(), true));
    await waitFor(() => expect(result.current.options.status).toBe('ready'));
    permissions = {};
    await act(() => client.invalidateQueries({ queryKey: ME_QUERY_KEY }));
    await waitFor(() => expect(result.current.access.canConsume).toBe(false));
    expect(result.current.options.data).toBeUndefined();
    expect(result.current.deduction.data).toBeUndefined();
    expect(result.current.availability.data).toBeUndefined();
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: CONSUMPTION_KEY })
          .filter((q) => q.state.data !== undefined),
      ).toEqual([]),
    );
  });

  it('aborts an unfinished read when the screen goes away', async () => {
    const calls = stubApi((c) => {
      if (c.path === '/me') return json(meWith({ 'inventory.view': all }));
      return new Promise<Response>(() => undefined);
    });
    const { screen } = renderHookInScreen(() => useAll(appt()));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/deduction'))).toBe(true));
    const read = calls.find((c) => c.path.endsWith('/deduction'))!;
    expect(read.signal.aborted).toBe(false);
    screen.unmount();
    await waitFor(() => expect(read.signal.aborted).toBe(true));
  });
});

describe('recording consumption', () => {
  const consumeRoutes =
    (
      post: (c: Call) => Response | Promise<Response>,
      permissions = { 'inventory.consume': assigned },
    ) =>
    (c: Call) => {
      if (c.path === '/me') return json(meWith(permissions));
      if (c.method === 'POST') return post(c);
      if (c.path === '/inventory/appointments/availability') return json({ enabled: true });
      if (c.path.endsWith('/deduction')) return json({ appointmentId: APPT, status: 'none' });
      return problem(500, 'UNEXPECTED');
    };

  function useRecorder(appointment = appt(), makeKey?: () => string) {
    const access = useConsumptionAccess(appointment);
    const deduction = useAppointmentDeduction(access.viewer, appointment);
    return { access, deduction, record: useRecordConsumption(access.viewer, appointment, makeKey) };
  }
  const counter = () => {
    let n = 0;
    return () => `key-${++n}`;
  };

  it('POSTs the exact frozen body with an Idempotency-Key and blocks a double submit', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const calls = stubApi(
      consumeRoutes(async () => {
        await held;
        return json(RESULT, 201);
      }),
    );
    const makeKey = counter();
    const { result } = renderHookInScreen(() => useRecorder(appt(), makeKey));
    await waitFor(() => expect(result.current.access.canConsume).toBe(true));
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = result.current.record.submit(BODY);
      second = result.current.record.submit(BODY);
    });
    await expect(second).resolves.toEqual({ kind: 'busy' });
    release();
    await act(async () => {
      await expect(first).resolves.toMatchObject({ kind: 'completed' });
    });
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`/inventory/appointments/${APPT}/consumption`);
    expect(posts[0]!.key).toBe('key-1');
    expect(posts[0]!.body).toEqual(BODY);
  });

  it('retries an uncertain attempt with the same key and body, then a new key after success', async () => {
    let n = 0;
    const calls = stubApi(
      consumeRoutes(() => (++n === 1 ? problem(503, 'SERVICE_UNAVAILABLE') : json(RESULT, 201))),
    );
    const makeKey = counter();
    const { result } = renderHookInScreen(() => useRecorder(appt(), makeKey));
    await waitFor(() => expect(result.current.access.canConsume).toBe(true));
    await act(async () => {
      await expect(result.current.record.submit(BODY)).resolves.toMatchObject({
        kind: 'uncertain',
      });
    });
    expect(result.current.record.outcome).toBe('uncertain');
    await act(async () => {
      await expect(result.current.record.submit(structuredClone(BODY))).resolves.toMatchObject({
        kind: 'completed',
      });
    });
    await act(async () => {
      await result.current.record.submit(BODY);
    });
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.key)).toEqual(['key-1', 'key-1', 'key-2']);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });

  it('never rotates the key silently after IDEMPOTENCY_KEY_REUSED', async () => {
    const calls = stubApi(consumeRoutes(() => problem(409, 'IDEMPOTENCY_KEY_REUSED')));
    const makeKey = counter();
    const { result } = renderHookInScreen(() => useRecorder(appt(), makeKey));
    await waitFor(() => expect(result.current.access.canConsume).toBe(true));
    await act(async () => {
      await expect(result.current.record.submit(BODY)).resolves.toMatchObject({
        kind: 'keyReused',
      });
    });
    await act(async () => {
      await expect(result.current.record.submit(BODY)).resolves.toEqual({
        kind: 'keyReusedBlocked',
      });
    });
    await act(async () => {
      await result.current.record.submit(BODY, { acknowledgeKeyReuse: true });
    });
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.key)).toEqual(['key-1', 'key-2']);
  });

  it('sends nothing when the user may not consume this appointment', async () => {
    const calls = stubApi(consumeRoutes(() => json(RESULT, 201)));
    const makeKey = counter();
    const { result } = renderHookInScreen(() =>
      useRecorder(appt({ performerUserId: OTHER }), makeKey),
    );
    await waitFor(() => expect(result.current.access.viewer.userId).toBe(USER));
    await act(async () => {
      await expect(result.current.record.submit(BODY)).resolves.toEqual({ kind: 'denied' });
    });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('refreshes /me, the appointment, lists and MyDay after a recorded use', async () => {
    stubApi(consumeRoutes(() => json(RESULT, 201)));
    const client = newClient();
    const makeKey = counter();
    const { result } = renderHookInScreen(() => useRecorder(appt(), makeKey), client);
    await waitFor(() => expect(result.current.deduction.status).toBe('ready'));
    // Seed after sign-in: the auth provider starts the session with a clean cache.
    client.setQueryData(['appointments', 'detail', APPT], { id: APPT });
    client.setQueryData(['appointments', { from: 'a', to: 'b' }], { items: [] });
    client.setQueryData(['my-day', USER], { items: [] });
    const meReads = () => client.getQueryState(ME_QUERY_KEY)?.dataUpdateCount ?? 0;
    const before = meReads();
    await act(async () => {
      await result.current.record.submit(BODY);
    });
    expect(client.getQueryState(['appointments', 'detail', APPT])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['appointments', { from: 'a', to: 'b' }])?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(['my-day', USER])?.isInvalidated).toBe(true);
    await waitFor(() => expect(meReads()).toBeGreaterThan(before));
  });

  it('hides cached consumption data at once when the POST is refused (403/404)', async () => {
    stubApi(consumeRoutes(() => problem(404, 'NOT_FOUND')));
    const makeKey = counter();
    const { result } = renderHookInScreen(() => useRecorder(appt(), makeKey));
    await waitFor(() => expect(result.current.deduction.status).toBe('ready'));
    await act(async () => {
      await expect(result.current.record.submit(BODY)).resolves.toMatchObject({
        kind: 'rejected',
      });
    });
    expect(result.current.deduction.status).toBe('denied');
    expect(result.current.deduction.data).toBeUndefined();
  });
});
