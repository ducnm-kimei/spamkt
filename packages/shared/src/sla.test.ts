// S3-16a; US-INB-14/15; brainstorm §3.1: tenant SLA threshold, effective value and schema.
import { describe, expect, it } from 'vitest';
import { effectiveSlaMinutes, SLA_MINUTES_DEFAULT, slaMinutesSchema } from './sla.ts';

describe('effectiveSlaMinutes', () => {
  it.each([
    [undefined],
    [null],
    [{}],
    [{ inbox: {} }],
    [{ inbox: 'x' }],
    [{ inbox: { slaMinutes: 4 } }],
    [{ inbox: { slaMinutes: 241 } }],
    [{ inbox: { slaMinutes: 30.5 } }],
    [{ inbox: { slaMinutes: '30' } }],
    [{ inbox: { slaMinutes: -1 } }],
  ])('%j falls back to the default', (settings) => {
    expect(effectiveSlaMinutes(settings)).toBe(SLA_MINUTES_DEFAULT);
    expect(SLA_MINUTES_DEFAULT).toBe(15);
  });
  it('explicit null means off', () => {
    expect(effectiveSlaMinutes({ inbox: { slaMinutes: null } })).toBeNull();
  });
  it.each([5, 30, 240])('keeps %i', (minutes) => {
    expect(effectiveSlaMinutes({ inbox: { slaMinutes: minutes } })).toBe(minutes);
  });
});

describe('slaMinutesSchema', () => {
  it.each([4, 241, 30.5, '30'])('rejects %j', (value) => {
    expect(slaMinutesSchema.safeParse(value).success).toBe(false);
  });
  it.each([5, 15, 240])('accepts %i', (value) => {
    expect(slaMinutesSchema.safeParse(value).success).toBe(true);
  });
});
