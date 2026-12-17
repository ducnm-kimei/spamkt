// S12-03c; CLAUDE.md invariant 7: the customer appointment push payload carries ids and the kind
// only; privacy on shows one generic body; nothing else (time, service, staff, name) ever appears.
import { CUSTOMER_PUSH_KINDS, type CustomerPushKind } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { buildCustomerAppointmentPayload } from '../../src/modules/portal/push/customer-push-payload.js';

const ID = '0197c5a4-5b1e-7c3a-9d2e-1f2a3b4c5d6e';
const BODY: Record<CustomerPushKind, string> = {
  appointment_confirmed: 'Lịch hẹn của bạn đã được xác nhận',
  appointment_rescheduled: 'Lịch hẹn của bạn đã được đổi giờ',
  appointment_proposed: 'Spa đề xuất giờ khác cho lịch hẹn của bạn',
  appointment_rejected: 'Lịch hẹn của bạn không được nhận',
  appointment_cancelled: 'Lịch hẹn của bạn đã bị hủy',
  appointment_reminder: 'Nhắc lịch: bạn có lịch hẹn sắp tới',
};
const build = (over: Partial<Parameters<typeof buildCustomerAppointmentPayload>[0]> = {}) =>
  buildCustomerAppointmentPayload({
    kind: 'appointment_confirmed',
    appointmentId: ID,
    privacy: false,
    spaName: 'Spa Lan',
    ...over,
  });

describe('buildCustomerAppointmentPayload', () => {
  it.each(CUSTOMER_PUSH_KINDS)('%s: exact JSON with privacy off', (kind) => {
    expect(JSON.parse(build({ kind }))).toEqual({
      v: 1,
      kind,
      id: ID,
      title: 'Spa Lan',
      body: BODY[kind],
    });
  });

  it.each(CUSTOMER_PUSH_KINDS)('%s: one generic body with privacy on', (kind) => {
    expect(JSON.parse(build({ kind, privacy: true }))).toEqual({
      v: 1,
      kind,
      id: ID,
      title: 'Spa Lan',
      body: 'Bạn có thông báo mới từ Spa Lan',
    });
  });

  it('lower-cases the id', () => {
    expect(JSON.parse(build({ appointmentId: ID.toUpperCase() })).id).toBe(ID);
  });

  it('refuses an id that is not a UUID', () => {
    for (const appointmentId of ['', 'not-a-uuid', `${ID}x`, `../${ID}`, '1'])
      expect(() => build({ appointmentId })).toThrow(TypeError);
  });

  it('refuses a kind outside the customer list', () => {
    for (const kind of ['mention', 'campaign_started', 'appointment_pending', ''])
      expect(() => build({ kind: kind as CustomerPushKind })).toThrow(TypeError);
  });

  it('falls back to "Spa" for a missing, empty or control-only name', () => {
    for (const spaName of [null, undefined, '', '   ', '\u0000\u0007\u200b'])
      expect(JSON.parse(build({ spaName })).title).toBe('Spa');
  });

  it('strips control characters and cuts a long name to 80', () => {
    expect(JSON.parse(build({ spaName: 'Spa\n\u0000 Lan' })).title).toBe('Spa Lan');
    const long = JSON.parse(build({ spaName: 'a'.repeat(200) })).title as string;
    expect(Array.from(long).length).toBeLessThanOrEqual(80);
    expect(long.endsWith('…')).toBe(true);
  });

  it('never carries more than the five fields', () => {
    expect(Object.keys(JSON.parse(build())).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
  });
});
