import { localDate } from './model';

export function parseExactStart(day: string, hhmm: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return null;
  const d = new Date(`${day}T${hhmm}:00.000+07:00`);
  if (Number.isNaN(d.valueOf()) || localDate(d.toISOString()) !== day) return null;
  return d.toISOString();
}

export function formatHHmm(iso: string): string {
  return new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16);
}

export function sameInstant(a: string, b: string): boolean {
  return Boolean(a) && Boolean(b) && Date.parse(a) === Date.parse(b);
}
