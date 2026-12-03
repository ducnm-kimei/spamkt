import { describe, expect, it } from 'vitest';
import {
  toSupplierCreateBody,
  toSupplierUpdateBody,
  validateSupplierForm,
  type SupplierForm,
} from '../lib/inventory/supplier-form';

const valid: SupplierForm = {
  name: 'Đối tác A',
  contactName: 'Chị Mai',
  phoneE164: '+84901234567',
  email: 'mai@example.vn',
  note: 'Giao buổi sáng',
};

describe('supplier form model', () => {
  it.each(['', ' '.repeat(2), 'x'.repeat(201)])(
    'requires a trimmed name within 1–200 characters (%s)',
    (name) => {
      expect(validateSupplierForm({ ...valid, name })).toHaveProperty('name');
    },
  );

  it('accepts a one-character name and the 200-character boundary', () => {
    expect(validateSupplierForm({ ...valid, name: 'A' })).toEqual({});
    expect(validateSupplierForm({ ...valid, name: 'x'.repeat(200) })).toEqual({});
  });

  it.each(['not-an-email', 'missing@domain', 'x'.repeat(190) + '@example.vn'])(
    'rejects invalid or overlong email %s',
    (email) => {
      expect(validateSupplierForm({ ...valid, email })).toHaveProperty('email');
    },
  );

  it.each(['0901234567', '+0123456789', '+849012', '+84901234567890123'])(
    'rejects non-E.164 phone %s',
    (phoneE164) => {
      expect(validateSupplierForm({ ...valid, phoneE164 })).toHaveProperty('phoneE164');
    },
  );

  it('allows empty optional contact fields and trims text', () => {
    const form = {
      ...valid,
      name: '  Đối tác A  ',
      contactName: ' ',
      phoneE164: '',
      email: '',
      note: '',
    };
    expect(validateSupplierForm(form)).toEqual({});
    expect(toSupplierCreateBody(form)).toEqual({ name: 'Đối tác A' });
    expect(toSupplierUpdateBody(form, 7)).toEqual({
      expectedVersion: 7,
      name: 'Đối tác A',
      contactName: null,
      phoneE164: null,
      email: null,
      note: null,
    });
  });
});
