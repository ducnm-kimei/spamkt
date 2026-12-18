// @vitest-environment node
import { roleSchema, staffSchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  ROLE_FIXTURE_ID,
  STAFF_FIXTURE_ID,
  STAFF_FIXTURE_PATTERNS,
  staffFixture,
} from './ui-shots-staff-fixtures.mjs';

const UNKNOWN = '0199f000-0000-7000-8000-00000000ffff';

describe('ui-shots staff fixture', () => {
  it('matches only the detail endpoints', () => {
    expect(STAFF_FIXTURE_PATTERNS).toEqual([
      '**/api/users/*',
      '**/api/users/*/sessions',
      '**/api/roles/*',
    ]);
  });

  it('serves a valid staff member without a phone, token or cookie', () => {
    const res = staffFixture(`/api/users/${STAFF_FIXTURE_ID}`, 'GET');
    expect(res.status).toBe(200);
    const staff = staffSchema.parse(res.body);
    expect(staff.phone).toBeNull();
    const json = JSON.stringify(res.body);
    expect(json).not.toMatch(/(\b0)\d{9}\b/);
    expect(json).not.toMatch(/token|password|cookie/i);
  });

  it('serves a valid role', () => {
    const res = staffFixture(`/api/roles/${ROLE_FIXTURE_ID}`, 'GET');
    expect(res.status).toBe(200);
    expect(roleSchema.parse(res.body).id).toBe(ROLE_FIXTURE_ID);
  });

  it('serves an empty session list', () => {
    expect(staffFixture(`/api/users/${STAFF_FIXTURE_ID}/sessions`, 'GET')).toEqual({
      status: 200,
      body: { items: [], nextCursor: null },
    });
  });

  it.each([`/api/users/${UNKNOWN}`, `/api/roles/${UNKNOWN}`])('returns 404 for %s', (path) => {
    expect(staffFixture(path, 'GET')).toEqual({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  it.each(['POST', 'PUT', 'DELETE'])('rejects %s as read-only', (method) => {
    expect(staffFixture(`/api/users/${STAFF_FIXTURE_ID}`, method)).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });
});
