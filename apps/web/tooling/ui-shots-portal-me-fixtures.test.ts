// @vitest-environment node
import {
  portalAcceptProposalResponseSchema,
  portalAppointmentListSchema,
  portalAppointmentSchema,
  portalHoldResponseSchema,
  portalMeResponseSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { PORTAL_ME_FIXTURE_PATTERNS, portalMeFixture } from './ui-shots-portal-me-fixtures.mjs';

const me = '/api/portal/me';
type Variant = 'guest' | 'book' | 'taken' | 'empty';
const call = (variant: Variant, path: string, method = 'GET', body?: unknown) =>
  portalMeFixture(variant, path, method, body);

describe('ui-shots portal me fixture', () => {
  it('covers the public and me paths', () => {
    expect(PORTAL_ME_FIXTURE_PATTERNS).toContain('**/api/portal/me');
    expect(PORTAL_ME_FIXTURE_PATTERNS).toContain('**/api/portal/me/**');
    expect(call('guest', '/api/portal/public/home').status).toBe(200);
  });

  it('guest gets 401 PORTAL_SESSION_INVALID on every me path', () => {
    for (const path of [me, `${me}/appointments`]) {
      const result = call('guest', path);
      expect(result.status).toBe(401);
      expect(result.body).toEqual({ code: 'PORTAL_SESSION_INVALID' });
    }
  });

  it('book matches the shared schemas', () => {
    expect(portalMeResponseSchema.parse(call('book', me).body)).toBeTruthy();
    const hold = call('book', `${me}/holds`, 'POST', { startsAt: '2026-12-10T07:30:00Z' });
    expect(portalHoldResponseSchema.parse(hold.body)).toBeTruthy();
    for (const tab of ['upcoming', 'history']) {
      const list = call('book', `${me}/appointments?tab=${tab}&limit=20`);
      expect(portalAppointmentListSchema.parse(list.body).items.length).toBeGreaterThan(0);
    }
    const created = call('book', `${me}/appointments`, 'POST', {});
    expect(created.status).toBe(201);
    expect(portalAppointmentSchema.parse(created.body)).toBeTruthy();
    const accepted = call('book', `${me}/appointments/x/accept-proposal`, 'POST', { version: 1 });
    expect(portalAcceptProposalResponseSchema.parse(accepted.body)).toBeTruthy();
  });

  it('taken answers the appointment POST with 409 SLOT_TAKEN', () => {
    const result = call('taken', `${me}/appointments`, 'POST', {});
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ code: 'SLOT_TAKEN' });
  });

  it('empty returns an empty list', () => {
    expect(call('empty', `${me}/appointments`).body).toEqual({ items: [], nextCursor: null });
  });
});
