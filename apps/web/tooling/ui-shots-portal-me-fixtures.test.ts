// @vitest-environment node
import {
  portalAcceptProposalResponseSchema,
  portalAppointmentListSchema,
  portalAppointmentSchema,
  portalClinicalViewSchema,
  portalConsentsSchema,
  portalHoldResponseSchema,
  decodeBase64Url,
  portalMeResponseSchema,
  portalPackageDetailSchema,
  portalOrderListSchema,
  portalPackageListSchema,
  portalPaymentListSchema,
  portalPackageSessionListSchema,
  portalTreatmentHistorySchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { portalPublicFixture } from './ui-shots-portal-public-fixtures.mjs';
import {
  PORTAL_ME_FIXTURE_PATTERNS,
  PORTAL_ME_PACKAGE_ID,
  portalMeFixture,
} from './ui-shots-portal-me-fixtures.mjs';

const me = '/api/portal/me';
const id404 = '0199f000-0000-7000-8000-00000000ffff';
type Variant =
  | 'guest'
  | 'book'
  | 'taken'
  | 'empty'
  | 'account'
  | 'treatments'
  | 'treatmentsEmpty'
  | 'treatmentsError'
  | 'consent'
  | 'clinicalLocked'
  | 'clinical'
  | 'home'
  | 'homePhase2'
  | 'accountPhase2';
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

  it('account matches the schema and exposes an unsubscribed push status', () => {
    const meResult = call('account', me);
    expect(meResult.status).toBe(200);
    expect(portalMeResponseSchema.parse(meResult.body)).toBeTruthy();
    const status = call('account', `${me}/push-subscriptions`);
    expect(status.status).toBe(200);
    const body = status.body as { subscribed: boolean; vapidPublicKey: string };
    expect(body.subscribed).toBe(false);
    expect(body.vapidPublicKey).toHaveLength(87);
    const bytes = decodeBase64Url(body.vapidPublicKey);
    expect(bytes).toHaveLength(65);
    expect(bytes?.[0]).toBe(4);
  });

  it('account delegates public paths and 404s anything else', () => {
    expect(call('account', '/api/portal/public/home')).toEqual(
      portalPublicFixture('brandA', '/api/portal/public/home', 'GET'),
    );
    for (const [path, method] of [
      [`${me}/appointments`, 'GET'],
      [me, 'POST'],
      [`${me}/push-subscriptions`, 'DELETE'],
    ] as const) {
      const result = call('account', path, method);
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ code: 'UI_SHOTS_NOT_FOUND' });
    }
  });

  it('clinical matches the schemas and keeps photos inline', () => {
    const view = portalClinicalViewSchema.parse(
      call('clinical', `${me}/packages/${PORTAL_ME_PACKAGE_ID}/clinical`).body,
    );
    expect(view.packageId).toBe(PORTAL_ME_PACKAGE_ID);
    const urls = view.sessions.flatMap((session) => session.photos.map((photo) => photo.url));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.startsWith('data:'))).toBe(true);
    const consents = portalConsentsSchema.parse(call('clinical', `${me}/consents`).body);
    expect(consents.clinicalViewAllowed).toBe(true);
  });

  it('clinicalLocked answers the clinical view with 403 and consents not allowed', () => {
    const locked = call('clinicalLocked', `${me}/packages/${PORTAL_ME_PACKAGE_ID}/clinical`);
    expect(locked.status).toBe(403);
    expect(locked.body).toEqual({ code: 'CONSENT_REQUIRED' });
    const consents = portalConsentsSchema.parse(call('clinicalLocked', `${me}/consents`).body);
    expect(consents.clinicalViewAllowed).toBe(false);
  });

  it('consent answers the consents with a valid not-yet-granted body', () => {
    const consents = portalConsentsSchema.parse(call('consent', `${me}/consents`).body);
    expect(consents.portalClinicalView).toBeNull();
    expect(consents.clinicalDataGranted).toBe(true);
  });

  it('account serves granted consents and still 404s unknown paths', () => {
    const consents = portalConsentsSchema.parse(call('account', `${me}/consents`).body);
    expect(consents.portalClinicalView?.status).toBe('granted');
    expect(call('account', `${me}/unknown`).status).toBe(404);
  });

  it('treatments match the shared package schemas', () => {
    const list = portalPackageListSchema.parse(call('treatments', `${me}/packages?limit=20`).body);
    expect(list.items.map((item) => item.displayStatus)).toEqual([
      'active',
      'near_empty',
      'completed',
      'expired',
    ]);
    const path = `${me}/packages/${PORTAL_ME_PACKAGE_ID}`;
    const detail = portalPackageDetailSchema.parse(call('treatments', path).body);
    expect(detail.upcoming).toHaveLength(1);
    const sessions = portalPackageSessionListSchema.parse(
      call('treatments', `${path}/sessions?limit=20`).body,
    );
    expect(sessions.items).toHaveLength(detail.items.reduce((sum, item) => sum + item.used, 0));
    expect(new Set(sessions.items.map((row) => row.source))).toEqual(new Set(['auto', 'manual']));
    expect(call('treatments', `${me}/packages/${id404}`).status).toBe(404);
  });

  it('treatmentsEmpty is an empty list and treatmentsError is a 500', () => {
    const empty = portalPackageListSchema.parse(call('treatmentsEmpty', `${me}/packages`).body);
    expect(empty.items).toEqual([]);
    expect(call('treatmentsError', `${me}/packages`).status).toBe(500);
  });

  describe('member home and phase 2 variants (S13-07c)', () => {
    it.each(['home', 'homePhase2'] as const)('%s serves me, upcoming and packages', (variant) => {
      const meBody = call(variant, me);
      expect(meBody.status).toBe(200);
      expect(portalMeResponseSchema.safeParse(meBody.body).success).toBe(true);
      expect(JSON.stringify(meBody.body)).toContain('09xx xxx 123');
      const upcoming = call(variant, `${me}/appointments?tab=upcoming&limit=20`);
      expect(portalAppointmentListSchema.safeParse(upcoming.body).success).toBe(true);
      const packages = call(variant, `${me}/packages?limit=20`);
      expect(portalPackageListSchema.safeParse(packages.body).success).toBe(true);
    });

    it('homePhase2 serves orders and payments that parse; home answers 404', () => {
      const orders = portalOrderListSchema.parse(call('homePhase2', `${me}/orders?limit=20`).body);
      expect(orders.totalSpentVnd).toBe(350000);
      expect(orders.creditAvailableVnd).toBe(100000);
      expect([orders.cashCreditVnd, orders.grantCreditVnd]).toEqual([60000, 40000]);
      expect(orders.items.map((o) => o.status)).toEqual(['active', 'cancelled']);
      const payments = portalPaymentListSchema.parse(
        call('homePhase2', `${me}/payments?limit=20`).body,
      );
      expect(payments.items.map((p) => p.kind)).toEqual(['reversal', 'payment', 'payment']);
      const history = portalTreatmentHistorySchema.parse(
        call('homePhase2', `${me}/treatment-history?limit=20`).body,
      );
      expect(history.items.map((item) => item.kind)).toEqual(['package', 'appointment']);
      expect(history.totalSpentVnd).toBe(350000);
      expect(history.creditAvailableVnd).toBe(100000);
      expect([history.cashCreditVnd, history.grantCreditVnd]).toEqual([60000, 40000]);
      expect(call('homePhase2', `${me}/orders`).status).toBe(200);
      expect(call('homePhase2', `${me}/payments`).status).toBe(200);
      expect(call('homePhase2', `${me}/treatment-history`).status).toBe(200);
      expect(call('home', `${me}/orders`).status).toBe(404);
      expect(call('home', `${me}/payments`).status).toBe(404);
      expect(call('home', `${me}/treatment-history`).status).toBe(404);
    });

    it('flags phase2 off for home and on for homePhase2 and accountPhase2', () => {
      const flag = (variant: Variant) =>
        (call(variant, '/api/portal/public/home').body as { features?: { phase2?: boolean } })
          .features?.phase2;
      expect(flag('home')).toBe(false);
      expect(flag('homePhase2')).toBe(true);
      expect(flag('accountPhase2')).toBe(true);
    });

    it('accountPhase2 answers like the account variant', () => {
      expect(call('accountPhase2', me)).toEqual(call('account', me));
      expect(call('accountPhase2', `${me}/push-subscriptions`).status).toBe(200);
    });

    it('guest stays 401', () => {
      expect(call('guest', me).status).toBe(401);
    });
  });
});
