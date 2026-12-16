import { describe, expect, it } from 'vitest';
import {
  initialState,
  MAX_WRONG_CODES,
  reduce,
  RESEND_SECONDS,
  secondsLeft,
  type AuthState,
} from '../lib/portal/auth-flow';

const codeState = (): AuthState => ({
  ...initialState,
  step: 'code',
  purpose: 'register',
  phone: '+84901234567',
  resendAt: 1_000 + RESEND_SECONDS * 1000,
});

describe('auth flow reducer', () => {
  it('moves from login to phone with the chosen purpose', () => {
    const next = reduce(initialState, { type: 'choose', purpose: 'register' });
    expect(next.step).toBe('phone');
    expect(next.purpose).toBe('register');
  });

  it('moves to code after a code is sent and sets the resend deadline', () => {
    const next = reduce(
      { ...initialState, step: 'phone', purpose: 'reset' },
      { type: 'codeSent', phone: '+84901234567', now: 2_000 },
    );
    expect(next.step).toBe('code');
    expect(next.phone).toBe('+84901234567');
    expect(next.resendAt).toBe(2_000 + RESEND_SECONDS * 1000);
    expect(next.wrong).toBe(0);
  });

  it.each([
    [0, 60],
    [1, 60],
    [59_999, 1],
    [60_000, 0],
  ])('counts %i ms elapsed as %i s left', (elapsed, expected) => {
    expect(secondsLeft(60_000, elapsed)).toBe(expected);
  });

  it('increments the wrong-code counter up to the limit', () => {
    let state = codeState();
    for (let i = 0; i < 4; i += 1) state = reduce(state, { type: 'wrongCode' });
    expect(state.wrong).toBe(4);
    expect(state.notice).toBe('auth.error.proof');
    state = reduce(state, { type: 'wrongCode' });
    expect(state.wrong).toBe(MAX_WRONG_CODES);
  });

  it('resets the wrong-code counter when a resend succeeds', () => {
    const next = reduce(
      { ...codeState(), wrong: MAX_WRONG_CODES },
      { type: 'resendOk', now: 5_000 },
    );
    expect(next.wrong).toBe(0);
    expect(next.resendAt).toBe(5_000 + RESEND_SECONDS * 1000);
  });

  it('ignores a verified ticket for another purpose and shows the generic proof error', () => {
    const state = codeState();
    const next = reduce(state, { type: 'verified', ticket: 'ticket-1', purpose: 'reset' });
    expect(next.step).toBe('code');
    expect(next.ticket).toBeNull();
    expect(next.notice).toBe('auth.error.proof');
  });

  it('stores the ticket and moves to the form when the purpose matches', () => {
    const next = reduce(codeState(), { type: 'verified', ticket: 'ticket-1', purpose: 'register' });
    expect(next.step).toBe('form');
    expect(next.ticket).toBe('ticket-1');
  });

  it('locks until now plus the rate-limit seconds', () => {
    const next = reduce(codeState(), { type: 'limited', now: 5_000, seconds: 30 });
    expect(next.lockedUntil).toBe(5_000 + 30_000);
  });

  it('clears ticket and phone when returning to login', () => {
    const next = reduce(
      { ...codeState(), step: 'form', ticket: 'ticket-1', phone: '+84901234567' },
      { type: 'backToLogin' },
    );
    expect(next.step).toBe('login');
    expect(next.ticket).toBeNull();
    expect(next.phone).toBe('');
    expect(next.purpose).toBeNull();
  });

  it('stores and clears a failure notice', () => {
    const failed = reduce(initialState, { type: 'failed', messageKey: 'auth.error.busy' });
    expect(failed.notice).toBe('auth.error.busy');
    expect(reduce(failed, { type: 'clearNotice' }).notice).toBeNull();
  });
});
