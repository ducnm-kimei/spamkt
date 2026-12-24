import { describe, expect, it } from 'vitest';
import { customerLabel } from '../lib/appointments/customer-label';

describe('customerLabel', () => {
  it.each([
    ['Lan', 'Lan'],
    ['  Lan  ', 'Lan'],
    ['', 'Khách chưa có tên'],
    ['   ', 'Khách chưa có tên'],
    [null, 'Khách chưa có tên'],
    [undefined, 'Khách chưa có tên'],
    ['Khách', 'Khách'],
  ])('shows %j as %j', (name, expected) => {
    expect(customerLabel(name, 'Khách chưa có tên')).toBe(expected);
  });
});
