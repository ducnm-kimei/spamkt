import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_APP_TERMS,
  CUSTOMER_APP_TERMS_CURRENT_VERSION,
  customerAppTermsFor,
} from './customer-app-terms.ts';

describe('customer app terms', () => {
  it('publishes the current bundled version with draft state and nine clauses', () => {
    const entry = CUSTOMER_APP_TERMS[CUSTOMER_APP_TERMS_CURRENT_VERSION];
    expect(entry).toBeDefined();
    expect(entry?.draft).toBe(true);
    expect(entry?.clauses).toHaveLength(9);
    expect(customerAppTermsFor(CUSTOMER_APP_TERMS_CURRENT_VERSION, 'Lavender Spa')).toEqual({
      version: CUSTOMER_APP_TERMS_CURRENT_VERSION,
      draft: true,
      clauses: entry?.clauses.map((clause) => ({
        title: clause.title,
        body: clause.body.replaceAll('[Tên spa]', 'Lavender Spa'),
      })),
    });
  });

  it.each(['v9', 'constructor', 'toString', '__proto__', null])(
    'returns null for unknown, prototype or missing version %j',
    (version) => {
      expect(customerAppTermsFor(version, 'Lavender Spa')).toBeNull();
    },
  );
});
