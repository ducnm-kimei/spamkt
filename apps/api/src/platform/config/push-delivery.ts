// S3-15c (US-PUSH-05, US-PUSH-07; brainstorm §3.4; invariant 7): the business push kill switch and
// storm limits, read by api and worker in every NODE_ENV (independent of VAPID). Unset or empty =
// default, checked explicitly ('0' really is 0: WSM REPORT §2 lesson 11); anything else strict.
//   PUSH_ENABLED        0 | 1, default 1 (0: the sender sends nothing)
//   PUSH_USER_CAP       0-100, default 10 pushes per user per window (0: nobody gets a push)
//   PUSH_USER_WINDOW_S  1-3600, default 240 (the per-user cap window)
//   PUSH_COOLDOWN_S     1-3600, default 60 (per user, conversation and kind group)
// Every bad variable goes into one ConfigError naming variables and fixed reasons, never values.
import type { LogConfigReason } from '@spamkt/logger';
import { ConfigError, type Env } from './config.module.js';

export interface ApiPushDeliveryConfig {
  readonly enabled: boolean;
  readonly userCap: number;
  readonly userWindowS: number;
  readonly cooldownS: number;
}

export const PUSH_DELIVERY_DEFAULTS: ApiPushDeliveryConfig = Object.freeze({
  enabled: true,
  userCap: 10,
  userWindowS: 240,
  cooldownS: 60,
});

export function loadPushDeliveryConfig(env: Env): ApiPushDeliveryConfig {
  const invalid: string[] = [];
  const reasons: Record<string, LogConfigReason> = {};
  const read = <T>(
    name: string,
    fallback: T,
    pattern: RegExp,
    parse: (raw: string) => T | undefined,
    reason: LogConfigReason,
  ): T => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = pattern.test(raw) ? parse(raw) : undefined;
    if (value !== undefined) return value;
    invalid.push(name);
    reasons[name] = reason;
    return fallback;
  };
  const whole = (min: number, max: number) => (raw: string) => {
    const n = Number(raw);
    return n >= min && n <= max ? n : undefined;
  };
  const d = PUSH_DELIVERY_DEFAULTS;
  const fromZero = 'must be a whole number from 0 to its documented maximum';
  const fromOne = 'must be a whole number from 1 to its documented maximum';
  const seconds = /^[0-9]{1,4}$/;
  const config = {
    enabled: read('PUSH_ENABLED', d.enabled, /^[01]$/, (raw) => raw === '1', 'must be 0 or 1'),
    userCap: read('PUSH_USER_CAP', d.userCap, /^[0-9]{1,3}$/, whole(0, 100), fromZero),
    userWindowS: read('PUSH_USER_WINDOW_S', d.userWindowS, seconds, whole(1, 3600), fromOne),
    cooldownS: read('PUSH_COOLDOWN_S', d.cooldownS, seconds, whole(1, 3600), fromOne),
  };
  if (invalid.length > 0) throw new ConfigError([], invalid, reasons);
  return Object.freeze(config);
}
