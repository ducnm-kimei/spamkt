import { describe, expect, it } from 'vitest';
import { matchesOptOutKeyword, normalizeOptOutText } from './opt-out-keyword.ts';

describe('matchesOptOutKeyword', () => {
  it.each([
    'dừng',
    'Dừng!',
    'DỪNG.',
    'dung',
    'STOP',
    'Stop.',
    '  stop  ',
    'Đừng gửi',
    'không nhận tin',
    'Khong nhan tin.',
    'từ chối nhận tin',
    'stop 👍',
  ])('matches %s', (t) => expect(matchesOptOutKeyword(t)).toBe(true));
  it.each([
    'đừng gửi nữa',
    'tôi muốn dừng lại',
    'dừng lại',
    'stop it',
    'hủy',
    'huy',
    'ok',
    '',
    'a'.repeat(500),
    's.t.o.p',
  ])('does not match %s', (t) => expect(matchesOptOutKeyword(t)).toBe(false));
  it('normalizes', () => {
    expect(normalizeOptOutText('  Đừng,  GỬI! ')).toBe('dung gui');
  });
});
