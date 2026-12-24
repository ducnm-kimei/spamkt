import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_APP_TERMS,
  CUSTOMER_APP_TERMS_CURRENT_VERSION,
  customerAppTermsFor,
} from './customer-app-terms.ts';

describe('customer app terms', () => {
  it('publishes the official current version with 18 clauses and no draft flag', () => {
    expect(CUSTOMER_APP_TERMS_CURRENT_VERSION).toBe('2026-12-19');
    const entry = CUSTOMER_APP_TERMS[CUSTOMER_APP_TERMS_CURRENT_VERSION];
    expect(entry).toBeDefined();
    expect(entry?.draft).toBe(false);
    expect(entry?.clauses).toHaveLength(18);
    expect(customerAppTermsFor(CUSTOMER_APP_TERMS_CURRENT_VERSION, 'Lavender Spa')).toEqual({
      version: CUSTOMER_APP_TERMS_CURRENT_VERSION,
      draft: false,
      clauses: entry?.clauses.map((clause) => ({
        title: clause.title.replaceAll('[Tên spa]', 'Lavender Spa'),
        body: clause.body.replaceAll('[Tên spa]', 'Lavender Spa'),
      })),
    });
    const resolved = customerAppTermsFor(CUSTOMER_APP_TERMS_CURRENT_VERSION, 'Lavender Spa');
    for (const clause of resolved?.clauses ?? []) {
      expect(clause.title.length).toBeGreaterThan(0);
      expect(clause.body.length).toBeGreaterThan(0);
      expect(clause.title).not.toContain('[Tên spa]');
      expect(clause.body).not.toContain('[Tên spa]');
    }
  });

  it('keeps the legacy draft-1 version available for already published tenants', () => {
    const legacy = customerAppTermsFor('draft-1', 'Lavender Spa');
    expect(legacy?.draft).toBe(true);
    expect(legacy?.clauses).toHaveLength(9);
    expect(CUSTOMER_APP_TERMS['draft-1']?.draft).toBe(true);
  });

  it.each(['v9', 'constructor', 'toString', '__proto__', null])(
    'returns null for unknown, prototype or missing version %j',
    (version) => {
      expect(customerAppTermsFor(version, 'Lavender Spa')).toBeNull();
    },
  );
});
