// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_CONFIRMED_FIXTURE_ID,
  APPOINTMENT_FIXTURE_ID,
  APPOINTMENTS_FIXTURE_PATTERNS,
  APPOINTMENTS_FIXTURE_DATE,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';

const appointmentKeys = [
  'blockedUntil',
  'branchId',
  'contactName',
  'contactPhoneE164',
  'customer',
  'customerNotNotified',
  'customerNote',
  'endsAt',
  'id',
  'internalNote',
  'performerName',
  'performerUserId',
  'resourceId',
  'serviceId',
  'serviceName',
  'source',
  'startsAt',
  'status',
  'version',
].sort();
type AppointmentItem = Record<string, unknown> & {
  startsAt: string;
  status: string;
  performerUserId: string | null;
};

function response(path: string, method = 'GET') {
  const result = appointmentsFixture(path, method);
  expect(result).toBeDefined();
  return result!;
}

function range(from: string, to: string) {
  return `/api/appointments?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
}

function itemsFor(from: string, to: string) {
  return (response(range(from, to)).body as { items: AppointmentItem[] }).items;
}

function contactPhoneValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(contactPhoneValues);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, nested]) =>
      key === 'contactPhoneE164' ? [nested] : contactPhoneValues(nested),
    );
  }
  return [];
}

describe('ui-shots appointments fixture', () => {
  it('keeps each appointment item on the strict AppointmentDto key list', () => {
    const items = itemsFor('2026-11-02T17:00:00.000Z', '2026-11-03T17:00:00.000Z');
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(appointmentKeys);
  });

  it('returns all day states and an overlap for different performers', () => {
    const items = itemsFor('2026-11-02T17:00:00.000Z', '2026-11-03T17:00:00.000Z');
    expect(items).toHaveLength(9);
    expect(new Set(items.map((item) => item.status))).toEqual(
      new Set([
        'pending',
        'proposed',
        'confirmed',
        'checked_in',
        'in_progress',
        'completed',
        'cancelled',
        'no_show',
      ]),
    );
    const overlapping = items.filter(
      (item) =>
        item.startsAt === '2026-11-03T01:00:00.000Z' ||
        item.startsAt === '2026-11-03T01:15:00.000Z',
    );
    expect(overlapping).toHaveLength(2);
    expect(overlapping[0]?.performerUserId).not.toBe(overlapping[1]?.performerUserId);
    expect(
      items.every((item) => item.startsAt.toString().startsWith(APPOINTMENTS_FIXTURE_DATE)),
    ).toBe(true);
    expect(
      response(
        `/api/appointments?from=2026-11-02T17%3A00%3A00.000Z&to=2026-11-03T17%3A00%3A00.000Z`,
      ).body,
    ).toMatchObject({
      truncated: false,
    });
  });

  it('returns the day plus three appointments spread across the week', () => {
    const items = itemsFor('2026-11-01T17:00:00.000Z', '2026-11-08T17:00:00.000Z');
    expect(items).toHaveLength(12);
    expect(new Set(items.map((item) => item.startsAt.toString().slice(0, 10)))).toEqual(
      new Set(['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']),
    );
  });

  it('returns an empty list for a range without fixtures', () => {
    expect(response(range('2026-11-30T17:00:00.000Z', '2026-12-01T17:00:00.000Z')).body).toEqual({
      items: [],
      truncated: false,
    });
  });

  it('returns exactly the two pending items and the pending count', () => {
    const pending = response('/api/appointments?tab=pending').body as {
      items: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    expect(pending).toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({ status: 'pending' }),
        expect.objectContaining({ status: 'pending' }),
      ]),
      truncated: false,
    });
    expect(pending.items).toHaveLength(2);
    expect(pending.items.every((item) => item.status === 'pending')).toBe(true);
    expect(response('/api/appointments/pending-count').body).toEqual({ count: 2 });
  });

  it('returns detail with allowed actions and history only for the known id', () => {
    const detail = response(`/api/appointments/${APPOINTMENT_FIXTURE_ID}`).body as {
      allowedActions: string[];
      history: Array<Record<string, unknown>>;
    };
    expect(detail.allowedActions).toContain('confirm');
    expect(detail.history).toHaveLength(2);
    expect(detail.history[0]).toMatchObject({
      actorKind: 'system',
      actorUserId: null,
      fromStatus: null,
      toStatus: 'pending',
    });
    expect(detail.history[1]).toMatchObject({ actorUserId: null });
    expect(response('/api/appointments/unknown').status).toBe(404);
    expect(response('/api/appointments/unknown').body).toEqual({ code: 'UI_SHOTS_NOT_FOUND' });
  });

  it('returns the confirmed appointment detail with edit and cancel actions', () => {
    const detail = response(`/api/appointments/${APPOINTMENT_CONFIRMED_FIXTURE_ID}`).body as {
      status: string;
      allowedActions: string[];
      history: Array<Record<string, unknown>>;
      reminders: unknown[];
    };
    expect(detail).toMatchObject({
      status: 'confirmed',
      allowedActions: ['edit', 'cancel'],
      reminders: [],
    });
    expect(detail.allowedActions).toContain('edit');
    expect(detail.history).toHaveLength(2);
    expect(detail.history[1]).toMatchObject({ fromStatus: 'pending', toStatus: 'confirmed' });
  });

  it('returns exact-start availability slots for a requested date', () => {
    const result = response(`/api/appointments/availability?date=${APPOINTMENTS_FIXTURE_DATE}`);
    expect(result.status).toBe(200);
    const body = result.body as {
      slots: Array<{
        startsAt: string;
        endsAt: string;
        free: boolean;
        performers: Array<{ userId: string; name: string; free: boolean }>;
      }>;
      reason: string | null;
      performers: Array<{ userId: string; name: string }>;
      overlapOverrideAllowed: boolean;
      startMode: string;
      exactStartAllowed: boolean;
      slotStepMinutes: number;
    };
    expect(body).toMatchObject({
      reason: null,
      overlapOverrideAllowed: true,
      startMode: 'exact',
      exactStartAllowed: true,
      slotStepMinutes: 15,
    });
    expect(body.performers).toHaveLength(2);
    expect(body.slots).toHaveLength(4);
    expect(body.slots.filter((slot) => !slot.free)).toHaveLength(1);
    expect(body.slots.map((slot) => slot.startsAt)).toEqual([
      `${APPOINTMENTS_FIXTURE_DATE}T09:00:00+07:00`,
      `${APPOINTMENTS_FIXTURE_DATE}T09:15:00+07:00`,
      `${APPOINTMENTS_FIXTURE_DATE}T10:00:00+07:00`,
      `${APPOINTMENTS_FIXTURE_DATE}T10:15:00+07:00`,
    ]);
    expect(body.slots.map((slot) => slot.free)).toEqual([true, false, true, true]);
    for (const slot of body.slots) {
      expect(slot.startsAt.startsWith(APPOINTMENTS_FIXTURE_DATE)).toBe(true);
      expect(Date.parse(slot.endsAt) - Date.parse(slot.startsAt)).toBe(60 * 60_000);
      expect(slot.performers).toHaveLength(2);
      expect(slot.performers.every((performer) => performer.free === slot.free)).toBe(true);
      for (const performer of slot.performers) {
        expect(body.performers).toContainEqual({ userId: performer.userId, name: performer.name });
      }
    }
  });

  it.each([
    ['/api/branches/any-branch/services', 'services'],
    ['/api/branches/another-branch/resources', 'resources'],
  ])('supports form data from %s', (path, kind) => {
    const result = response(path);
    expect(result.status).toBe(200);
    const items = (result.body as { items: Array<Record<string, unknown>> }).items;
    expect(items.length).toBeGreaterThan(0);
    if (kind === 'services') {
      expect(items).toHaveLength(2);
      expect(
        items.some((item) => (item.service as { requiresDoctor: boolean }).requiresDoctor),
      ).toBe(true);
    } else {
      expect(items).toHaveLength(2);
    }
  });

  it.each([
    ['/api/appointments', 'POST'],
    [`/api/appointments/${APPOINTMENT_FIXTURE_ID}`, 'PATCH'],
    [`/api/appointments/${APPOINTMENT_FIXTURE_ID}/confirm`, 'POST'],
    ['/api/appointments/availability', 'POST'],
  ])('rejects writes with a fixed read-only response: %s %s', (path, method) => {
    expect(response(path, method)).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });

  it('returns not-found for unmatched owned GET paths', () => {
    expect(response('/api/appointments/availability')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
  });

  it('exports patterns and never includes an unmasked phone number', () => {
    expect(APPOINTMENTS_FIXTURE_PATTERNS).toEqual([
      '**/api/appointments**',
      '**/api/branches/*/services',
      '**/api/branches/*/resources',
    ]);
    const paths = [
      range('2026-11-02T17:00:00.000Z', '2026-11-04T17:00:00.000Z'),
      '/api/appointments?tab=pending',
      `/api/appointments/${APPOINTMENT_FIXTURE_ID}`,
      `/api/appointments/${APPOINTMENT_CONFIRMED_FIXTURE_ID}`,
      `/api/appointments/availability?date=${APPOINTMENTS_FIXTURE_DATE}`,
      '/api/branches/b/services',
      '/api/branches/b/resources',
    ];
    const results = paths.map((path) => response(path));
    const serialized = JSON.stringify(results);
    expect(serialized).not.toMatch(/0[1-9][0-9]{8}/);
    expect(serialized).not.toMatch(/\+84[0-9]{9}/);
    const phones = contactPhoneValues(results);
    expect(phones).not.toHaveLength(0);
    expect(phones.every((phone) => phone === null)).toBe(true);
  });

  it('is deterministic for identical requests', () => {
    const requests = [
      range('2026-11-02T17:00:00.000Z', '2026-11-04T17:00:00.000Z'),
      '/api/appointments?tab=pending',
      `/api/appointments/${APPOINTMENT_FIXTURE_ID}`,
      `/api/appointments/${APPOINTMENT_CONFIRMED_FIXTURE_ID}`,
      `/api/appointments/availability?date=${APPOINTMENTS_FIXTURE_DATE}`,
      '/api/branches/b/services',
      '/api/branches/b/resources',
    ];
    expect(requests.map((path) => appointmentsFixture(path, 'GET'))).toEqual(
      requests.map((path) => appointmentsFixture(path, 'GET')),
    );
  });
});
