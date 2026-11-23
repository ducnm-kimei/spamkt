// S6-05a; US-CMP: campaign message template validation and rendering. Pure; same rules as
// booking-templates.ts (phones masked outside the booking link, code-point bounds).
import { isWellFormedText } from './auth.ts';
import { maskPhonesInText } from './inbox.ts';
import { containsPhoneInText } from './phone-in-text.ts';

export const CAMPAIGN_TEMPLATE_VARIABLES = {
  ten_khach: 100,
  co_so: 120,
  link_dat_lich: 320,
} as const;
type Variable = keyof typeof CAMPAIGN_TEMPLATE_VARIABLES;
export const CAMPAIGN_TEMPLATE_MAX = 1000;
export const CAMPAIGN_RENDERED_MAX = 4000;

export type CampaignTemplateError =
  | 'TEMPLATE_INVALID_CHARACTER'
  | 'TEMPLATE_EMPTY'
  | 'TEMPLATE_TOO_LONG'
  | 'TEMPLATE_VARIABLE_INVALID'
  | 'TEMPLATE_CONTAINS_PHONE'
  | 'TEMPLATE_RENDERED_TOO_LONG';

const VARIABLE = /\{([^{}]+)\}/g;
const FALLBACK_NAME = 'Quý khách';
const length = (s: string) => [...s].length;
const isVariable = (v: string): v is Variable => Object.hasOwn(CAMPAIGN_TEMPLATE_VARIABLES, v);

export function validateCampaignTemplate(
  text: string,
): { ok: true } | { ok: false; code: CampaignTemplateError } {
  const fail = (code: CampaignTemplateError) => ({ ok: false as const, code });
  if (text.includes('\u0000') || !isWellFormedText(text)) return fail('TEMPLATE_INVALID_CHARACTER');
  if (!text.replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '').trim()) return fail('TEMPLATE_EMPTY');
  if (length(text) > CAMPAIGN_TEMPLATE_MAX) return fail('TEMPLATE_TOO_LONG');
  let invalid = false;
  const remaining = text.replace(VARIABLE, (_, v: string) => {
    if (!isVariable(v)) invalid = true;
    return '';
  });
  if (invalid || /[{}]/.test(remaining)) return fail('TEMPLATE_VARIABLE_INVALID');
  if (containsPhoneInText(remaining)) return fail('TEMPLATE_CONTAINS_PHONE');
  const worst = text.replace(VARIABLE, (_, v: string) =>
    'x'.repeat(CAMPAIGN_TEMPLATE_VARIABLES[v as Variable]),
  );
  if (length(worst) > CAMPAIGN_RENDERED_MAX) return fail('TEMPLATE_RENDERED_TOO_LONG');
  return { ok: true };
}

/** Greeting name: full name, then display name; a phone, digits only or empty gives "Quý khách". */
export function campaignCustomerName(
  fullName: string | null | undefined,
  displayName: string | null | undefined,
): string {
  for (const candidate of [fullName, displayName]) {
    const name = candidate?.trim();
    if (!name) continue;
    if (containsPhoneInText(name) || !/\p{L}/u.test(name)) return FALLBACK_NAME;
    return name;
  }
  return FALLBACK_NAME;
}

export function templateUsesBookingLink(text: string): boolean {
  return text.includes('{link_dat_lich}');
}

export function renderCampaignTemplate(
  text: string,
  vars: { customerName: string; branchName: string; bookingLink?: string | null },
): { ok: true; text: string } | { ok: false; code: 'LINK_MISSING' } {
  if (templateUsesBookingLink(text) && !vars.bookingLink)
    return { ok: false, code: 'LINK_MISSING' };
  const values: Record<Variable, string> = {
    ten_khach: vars.customerName,
    co_so: vars.branchName,
    link_dat_lich: vars.bookingLink ?? '',
  };
  const parts: string[] = [];
  let offset = 0;
  for (const match of text.matchAll(VARIABLE)) {
    parts.push(maskPhonesInText(text.slice(offset, match.index)));
    const [token, name] = match;
    if (isVariable(name!)) {
      const cut = [...values[name]].slice(0, CAMPAIGN_TEMPLATE_VARIABLES[name]).join('');
      parts.push(name === 'link_dat_lich' ? cut : maskPhonesInText(cut));
    } else parts.push(maskPhonesInText(token));
    offset = match.index + token.length;
  }
  parts.push(maskPhonesInText(text.slice(offset)));
  return { ok: true, text: [...parts.join('')].slice(0, CAMPAIGN_RENDERED_MAX).join('') };
}
