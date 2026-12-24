import { describe, expect, it } from 'vitest';
import {
  campaignCustomerName,
  renderCampaignTemplate,
  templateUsesBookingLink,
  validateCampaignTemplate,
} from './campaign-template.ts';

const code = (t: string) => {
  const r = validateCampaignTemplate(t);
  return r.ok ? 'ok' : r.code;
};

describe('validateCampaignTemplate', () => {
  it('one case per code', () => {
    expect(code('Chào {ten_khach}')).toBe('ok');
    expect(code('a\u0000b')).toBe('TEMPLATE_INVALID_CHARACTER');
    expect(code('a\ud800')).toBe('TEMPLATE_INVALID_CHARACTER');
    expect(code('  ​ ')).toBe('TEMPLATE_EMPTY');
    expect(code('')).toBe('TEMPLATE_EMPTY');
    expect(code('x'.repeat(1000))).toBe('ok');
    expect(code('x'.repeat(1001))).toBe('TEMPLATE_TOO_LONG');
    expect(code('Chào {dich_vu}')).toBe('TEMPLATE_VARIABLE_INVALID');
    expect(code('Chào {ten_khach')).toBe('TEMPLATE_VARIABLE_INVALID');
    expect(code('Chào } x')).toBe('TEMPLATE_VARIABLE_INVALID');
    expect(code('Gọi 0912 345 678')).toBe('TEMPLATE_CONTAINS_PHONE');
  });
  // Digits of separate offers, hours and addresses must not add up to one phone number.
  it('allows a promotion with many ordinary numbers', () => {
    const promo = [
      'Doctor.P đã mở cửa trở lại, mời khách iu đặt lịch 💕',
      'Ưu đãi: ',
      '- 20% dịch vụ triệt lông buổi lẻ ',
      '- 10% dịch vụ triệt lông liệu trình',
      '- 20% dịch vụ chăm sóc da cơ bản, peel',
      '- 15% các dịch vụ còn lại',
      'Giờ hoạt động: 17:30-21:00 và linh động theo lịch đăng hàng tuần',
      'Địa chỉ: Đường Hải Âu 8B, căn 10',
      'Mã căn: HA10-SP.8B-10',
      'Link gg map: https://maps.app.goo.gl/N8gWhhC9JwUmPARX6?g_st=ic',
    ].join('\n');
    expect(code(promo)).toBe('ok');
  });
  it.each([
    'Ưu đãi 20%\nHotline: 0901 234 567',
    'Gọi 090a123b4567',
    '090\u3164\u3164123\u3164\u31644567',
    '0901\n234\n567',
    'LH +1234 5678 nhé',
  ])('still rejects a phone in %j', (text) => {
    expect(code(text)).toBe('TEMPLATE_CONTAINS_PHONE');
  });
  it('rendered too long', () => {
    // 66 tokens fit in 1000 chars; 13 * 320 > 4000, 12 * 320 = 3840
    expect(code('{link_dat_lich}'.repeat(66))).toBe('TEMPLATE_RENDERED_TOO_LONG');
    expect(code('{link_dat_lich}'.repeat(12))).toBe('ok');
  });
});

describe('campaignCustomerName', () => {
  it.each([
    ['0912 345 678', null],
    ['+84 912 345 678', null],
    ['Lan 0912345678', null],
    ['12345', null],
    [null, null],
    ['  ', ' '],
  ])('%s falls back', (full, display) => {
    expect(campaignCustomerName(full, display)).toBe('Quý khách');
  });
  it('prefers full name then display name', () => {
    expect(campaignCustomerName(' Lan ', 'X')).toBe('Lan');
    expect(campaignCustomerName(null, ' Mai ')).toBe('Mai');
  });
});

describe('renderCampaignTemplate', () => {
  it('renders and cuts', () => {
    expect(
      renderCampaignTemplate('Chào {ten_khach} tại {co_so}: {link_dat_lich}', {
        customerName: 'Lan',
        branchName: 'Q1',
        bookingLink: 'https://x.vn/a',
      }),
    ).toEqual({ ok: true, text: 'Chào Lan tại Q1: https://x.vn/a' });
    const r = renderCampaignTemplate('{ten_khach}', {
      customerName: 'a'.repeat(150),
      branchName: 'Q1',
    });
    expect(r).toEqual({ ok: true, text: 'a'.repeat(100) });
  });
  it('LINK_MISSING and link helper', () => {
    expect(templateUsesBookingLink('x {link_dat_lich}')).toBe(true);
    expect(templateUsesBookingLink('x')).toBe(false);
    for (const bookingLink of [undefined, '']) {
      expect(
        renderCampaignTemplate('{link_dat_lich}', {
          customerName: 'A',
          branchName: 'B',
          bookingLink,
        }),
      ).toEqual({
        ok: false,
        code: 'LINK_MISSING',
      });
    }
  });
  it('masks phones except in link', () => {
    const r = renderCampaignTemplate('{co_so} {link_dat_lich}', {
      customerName: 'A',
      branchName: 'Spa 0912345678',
      bookingLink: 'https://x.vn/0912345678',
    });
    expect(r.ok).toBe(true);
    const text = r.ok ? r.text : '';
    expect(text).toContain('https://x.vn/0912345678');
    expect(text.startsWith('Spa ')).toBe(true);
    expect(text.split(' https://')[0]).not.toContain('0912345678');
    expect(text.split(' https://')[0]).toContain('678');
  });
});
