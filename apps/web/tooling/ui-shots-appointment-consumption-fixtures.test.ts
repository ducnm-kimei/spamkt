// @vitest-environment node
import { readFile } from 'node:fs/promises';
import {
  consumptionAvailabilitySchema,
  consumptionDeductionSchema,
  consumptionOptionsSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  CONSUMPTION_FIXTURE_APPOINTMENT_ID,
  CONSUMPTION_FIXTURE_PATTERNS,
  appointmentConsumptionFixture,
  myDayConsumptionFixture,
} from './ui-shots-appointment-consumption-fixtures.mjs';
import {
  APPOINTMENTS_FIXTURE_PATTERNS,
  appointmentsFixture,
} from './ui-shots-appointments-fixtures.mjs';

const base = `/api/inventory/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`;
const get = (path: string) => appointmentConsumptionFixture(path, 'GET');

describe('ui-shots appointment consumption fixture', () => {
  it('serves a private consume-only own schedule with no reader navigation or sensitive amounts', () => {
    const me = myDayConsumptionFixture('/api/me', 'GET');
    expect(me?.body).toMatchObject({ permissions: { 'inventory.consume': { assigned: true } } });
    expect(JSON.stringify(me)).not.toMatch(/inventory.view|inventory.manage/);
    const day = myDayConsumptionFixture('/api/me/today', 'GET');
    expect(day?.body).toMatchObject({
      appointments: [{ id: CONSUMPTION_FIXTURE_APPOINTMENT_ID, status: 'in_progress' }],
    });
    expect(JSON.stringify(day)).not.toMatch(/balance|onHand|cost|price|\+84|"0\d{9}"/i);
    for (const path of ['/api/me', '/api/me/today', `${base}/consumption`]) {
      expect(myDayConsumptionFixture(path, 'POST')).toEqual({
        status: 409,
        body: { code: 'UI_SHOTS_READ_ONLY' },
      });
    }
  });
  it('serves the in-progress appointment of the appointments day with its performer', () => {
    const result = get(`/api/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`);
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({
      id: CONSUMPTION_FIXTURE_APPOINTMENT_ID,
      status: 'in_progress',
      allowedActions: ['complete'],
      history: [],
    });
    expect((result?.body as { performerUserId: string | null }).performerUserId).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });

  it('delegates the calendar to the appointments fixture', () => {
    expect(get('/api/appointments/pending-count')).toEqual(
      appointmentsFixture('/api/appointments/pending-count', 'GET'),
    );
    expect(CONSUMPTION_FIXTURE_PATTERNS).toEqual([
      ...APPOINTMENTS_FIXTURE_PATTERNS,
      '**/api/inventory/appointments/**',
    ]);
  });

  it('answers the inventory reads with responses that match the shared schemas', () => {
    expect(
      consumptionAvailabilitySchema.parse(get('/api/inventory/appointments/availability')?.body),
    ).toEqual({
      enabled: true,
    });
    expect(consumptionDeductionSchema.parse(get(`${base}/deduction`)?.body).status).toBe('none');
    const options = consumptionOptionsSchema.parse(get(`${base}/consumption-options`)?.body);
    expect(options.extraMaterials).toBeUndefined();
    expect(options.norm.length).toBeGreaterThan(0);
    const extra = consumptionOptionsSchema.parse(
      get(`${base}/consumption-options?includeExtra=true&limit=20`)?.body,
    );
    const normIds = new Set(extra.norm.map((n) => n.productId));
    expect(extra.extraMaterials?.items.some((item) => normIds.has(item.productId))).toBe(false);
  });

  it('is read-only and knows no other appointment or inventory path', () => {
    for (const path of [
      `${base}/consumption`,
      `/api/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`,
      `/api/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}/complete`,
    ]) {
      expect(appointmentConsumptionFixture(path, 'POST')).toEqual({
        status: 409,
        body: { code: 'UI_SHOTS_READ_ONLY' },
      });
    }
    expect(
      get('/api/inventory/appointments/0199f000-0000-7000-8000-00000000a501/deduction'),
    ).toEqual({ status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } });
    expect(get('/api/inventory/balances')).toBeNull();
  });

  it('carries no stock amounts, costs or contact details', () => {
    const text = JSON.stringify([
      get(`/api/appointments/${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`),
      get(`${base}/consumption-options?includeExtra=true`),
    ]);
    expect(text).not.toMatch(/balance|onHand|cost|price|\+84|"0\d{9}"/i);
    expect(text).toContain('"contactPhoneE164":null');
  });

  it('registers the fixture patterns and handler in the screenshot runner', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    expect(runner).toContain('CONSUMPTION_FIXTURE_PATTERNS');
    expect(runner).toContain('appointmentConsumptionFixture(');
  });
});
