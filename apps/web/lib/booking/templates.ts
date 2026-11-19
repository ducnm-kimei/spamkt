import {
  BOOKING_TEMPLATE_KEYS,
  renderBookingTemplate,
  type BookingTemplateKey,
} from '@spamkt/shared';

export const TEMPLATE_LABEL_KEYS = BOOKING_TEMPLATE_KEYS;
export const PREVIEW_VARS = {
  ten_khach: 'chị Ngọc Anh',
  dich_vu: 'Peel da sinh học',
  gio_hen: '15:00 14/11/2026',
  co_so: 'Cơ sở Quận 1',
  link: 'https://example.invalid/dat-lich/xem-truoc',
  ly_do: 'Hôm nay spa kín lịch',
} as const;

export function previewTemplate(key: BookingTemplateKey, text: string): string {
  return renderBookingTemplate(key, text, PREVIEW_VARS);
}

export function insertVariable(text: string, start: number, end: number, name: string) {
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  const variable = `{${name}}`;
  return {
    text: `${text.slice(0, from)}${variable}${text.slice(to)}`,
    caret: from + variable.length,
  };
}

export type TemplateErrorKey =
  | 'invalidCharacter'
  | 'empty'
  | 'tooLong'
  | 'variableInvalid'
  | 'containsPhone'
  | 'renderedTooLong'
  | 'templateInvalid';

const templateErrors: Record<string, Exclude<TemplateErrorKey, 'templateInvalid'>> = {
  TEMPLATE_INVALID_CHARACTER: 'invalidCharacter',
  TEMPLATE_EMPTY: 'empty',
  TEMPLATE_TOO_LONG: 'tooLong',
  TEMPLATE_VARIABLE_INVALID: 'variableInvalid',
  TEMPLATE_CONTAINS_PHONE: 'containsPhone',
  TEMPLATE_RENDERED_TOO_LONG: 'renderedTooLong',
};

export function templateErrorKey(code: string): TemplateErrorKey {
  return templateErrors[code] ?? 'templateInvalid';
}
