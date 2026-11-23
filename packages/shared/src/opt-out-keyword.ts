// S6-05b; Q-51 (1a): whole-message opt-out keywords, accent- and punctuation-insensitive. Pure.
export const OPT_OUT_KEYWORDS = [
  'dung',
  'stop',
  'dung gui',
  'khong nhan tin',
  'tu choi nhan tin',
] as const;

const MAX_LENGTH = 200;

export function normalizeOptOutText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function matchesOptOutKeyword(text: string): boolean {
  if (text.length > MAX_LENGTH) return false;
  const n = normalizeOptOutText(text);
  return (OPT_OUT_KEYWORDS as readonly string[]).includes(n);
}
