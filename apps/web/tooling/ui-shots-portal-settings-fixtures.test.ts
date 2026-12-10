// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { channelAccountListSchema, portalSettingsViewSchema } from '@spamkt/shared';
import {
  PORTAL_SETTINGS_FIXTURE_PATTERNS,
  portalSettingsFixture,
} from './ui-shots-portal-settings-fixtures.mjs';

const get = (variant: 'brandA' | 'brandB' | 'empty' | 'error', path = '/api/portal-settings') =>
  portalSettingsFixture(variant, path, 'GET');
const view = (variant: 'brandA' | 'brandB' | 'empty') =>
  portalSettingsViewSchema.parse(get(variant).body);

describe('portal settings screenshot fixtures', () => {
  it('serves schema-valid views', () => {
    for (const variant of ['brandA', 'brandB', 'empty'] as const) {
      expect(get(variant).status).toBe(200);
      expect(() => view(variant)).not.toThrow();
    }
    expect(PORTAL_SETTINGS_FIXTURE_PATTERNS).toContain('**/api/portal-settings**');
  });

  it('differs between the two brands', () => {
    const [a, b] = [view('brandA'), view('brandB')];
    expect(a.settings.primaryColor).not.toBe(b.settings.primaryColor);
    expect([a.branches.length, b.branches.length]).toEqual([2, 1]);
    expect(a.branches.filter((x) => x.published)).toHaveLength(1);
    expect(a.services).toHaveLength(2);
    expect(b.warnings).toEqual(['PRIMARY_COLOR_DARKENED']);
  });

  it('serves an empty first-run view', () => {
    const v = view('empty');
    expect(v.settings.version).toBe(0);
    expect(v.settings.enabled).toBe(false);
    expect(v.services).toEqual([]);
    expect(v.branches).toHaveLength(1);
    expect((get('empty', '/api/channel-accounts').body as { items: unknown[] }).items).toEqual([]);
  });

  it('lists one connected sender account', () => {
    const body = get('brandA', '/api/channel-accounts').body as { items: { kind: string }[] };
    expect(() =>
      channelAccountListSchema.parse(get('brandA', '/api/channel-accounts').body),
    ).not.toThrow();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.kind).toBe('zalo_personal');
  });

  it('fails with 500 for the error variant', () => {
    expect(get('error').status).toBe(500);
  });

  it('is read-only and rejects unknown paths', () => {
    for (const path of ['/api/portal-settings', '/api/portal-settings/assets']) {
      for (const method of ['PUT', 'POST']) {
        expect(portalSettingsFixture('brandA', path, method).status).toBe(409);
      }
    }
    expect(get('brandA', '/api/other').status).toBe(404);
  });

  it('contains no phone-like numbers or tokens', () => {
    for (const variant of ['brandA', 'brandB', 'empty'] as const) {
      const json =
        JSON.stringify(get(variant).body) +
        JSON.stringify(get(variant, '/api/channel-accounts').body);
      expect(json).not.toMatch(/(\b0)\d{9}\b/);
      expect(json).not.toContain('token');
    }
  });
});
