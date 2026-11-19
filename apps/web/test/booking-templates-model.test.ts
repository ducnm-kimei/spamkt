import { BOOKING_TEMPLATE_KEYS, DEFAULT_BOOKING_TEMPLATES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  insertVariable,
  previewTemplate,
  templateErrorKey,
  TEMPLATE_LABEL_KEYS,
} from '../lib/booking/templates';

describe('booking template helpers', () => {
  it('inserts a variable at the caret and returns the caret after it', () => {
    expect(insertVariable('Dạ , ', 3, 3, 'ten_khach')).toEqual({
      text: 'Dạ {ten_khach}, ',
      caret: 14,
    });
  });

  it('replaces the selected text with a variable', () => {
    expect(insertVariable('Xin Ngọc nhé', 4, 8, 'ten_khach')).toEqual({
      text: 'Xin {ten_khach} nhé',
      caret: 15,
    });
  });

  it('exposes the shared template labels and previews all allowed values', () => {
    expect(TEMPLATE_LABEL_KEYS).toBe(BOOKING_TEMPLATE_KEYS);
    const preview = previewTemplate('received', DEFAULT_BOOKING_TEMPLATES.received);
    expect(preview).toContain('chị Ngọc Anh');
    expect(preview).toContain('Peel da sinh học');
    expect(preview).toContain('15:00 14/11/2026');
    expect(preview).toContain('Cơ sở Quận 1');
    expect(preview).not.toMatch(/\{[^}]+\}/);
  });

  it('keeps variables unavailable to this template and masks phone numbers', () => {
    expect(previewTemplate('received', 'Link {link}; lý do {ly_do}')).toBe(
      'Link {link}; lý do {ly_do}',
    );
    expect(previewTemplate('received', 'Gọi 0912345678')).toBe('Gọi 09xx xxx 678');
  });

  it.each([
    ['TEMPLATE_INVALID_CHARACTER', 'invalidCharacter'],
    ['TEMPLATE_EMPTY', 'empty'],
    ['TEMPLATE_TOO_LONG', 'tooLong'],
    ['TEMPLATE_VARIABLE_INVALID', 'variableInvalid'],
    ['TEMPLATE_CONTAINS_PHONE', 'containsPhone'],
    ['TEMPLATE_RENDERED_TOO_LONG', 'renderedTooLong'],
    ['SOME_UNKNOWN_ERROR', 'templateInvalid'],
  ])('maps %s to its visible error key', (code, key) => {
    expect(templateErrorKey(code)).toBe(key);
  });
});
