import { describe, expect, it } from 'vitest';
import { needsReconnect } from './messaging.js';

describe('needsReconnect', () => {
  it.each([
    ['qr_required', null],
    ['taken_over', null],
    ['blocked', 'restart_limit'],
    ['disconnected', 'qr_timeout'],
    ['disconnected', 'qr_declined'],
    ['disconnected', 'qr_expired'],
    ['disconnected', 'unknown_terminal'],
    ['disconnected', 'self_uid_invalid'],
  ])('is true for %s / %s: only a person can bring it back', (state, reason) => {
    expect(needsReconnect(state, reason)).toBe(true);
  });

  it.each([
    ['connected', null],
    ['connected', 'qr_timeout'],
    ['connecting', null],
    ['disconnected', null],
    ['disconnected', 'network'],
  ])('is false for %s / %s: messages wait in the queue', (state, reason) => {
    expect(needsReconnect(state, reason)).toBe(false);
  });
});
