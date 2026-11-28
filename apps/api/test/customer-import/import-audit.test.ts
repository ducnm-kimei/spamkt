// S7-14b: the import audit entry records counts and a final status only, never a row value.
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import { AuditError, sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';

const entry = (after: Record<string, unknown>) => ({
  action: 'customer.imported',
  actor: { kind: 'user', id: uuidv7() },
  objectId: uuidv7(),
  after,
});
const counts = { status: 'completed', created: 3, duplicate: 1, invalid: 2 };

describe('customer.imported audit entry (S7-14b)', () => {
  it('accepts the import id, status and counts', () => {
    expect(sanitizeAuditEntry(entry(counts))).toMatchObject({
      action: 'customer.imported',
      objectType: 'customer_import',
      after: counts,
    });
  });

  it.each([
    ['a fullName key', { ...counts, fullName: 'Nguyễn Văn A' }],
    ['a phone key', { ...counts, phone: '+84912345678' }],
    ['an unknown status', { ...counts, status: 'running' }],
    ['a negative count', { ...counts, created: -1 }],
  ])('rejects %s', (_name, after) => {
    expect(() => sanitizeAuditEntry(entry(after))).toThrow(AuditError);
  });

  it('requires a user actor and an object id', () => {
    expect(() => sanitizeAuditEntry({ ...entry(counts), actor: { kind: 'system' } })).toThrow(
      AuditError,
    );
    expect(() => sanitizeAuditEntry({ ...entry(counts), objectId: undefined })).toThrow(AuditError);
  });
});
