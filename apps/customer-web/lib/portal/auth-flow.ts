import type { PortalAuthPurpose } from '@spamkt/shared';

export const RESEND_SECONDS = 60;
export const MAX_WRONG_CODES = 5;

export type AuthStep = 'login' | 'phone' | 'code' | 'form' | 'done';

export interface AuthState {
  step: AuthStep;
  purpose: PortalAuthPurpose | null;
  phone: string;
  ticket: string | null;
  resendAt: number;
  lockedUntil: number;
  wrong: number;
  notice: string | null;
}

export type AuthAction =
  | { type: 'choose'; purpose: PortalAuthPurpose }
  | { type: 'backToLogin' }
  | { type: 'codeSent'; phone: string; now: number }
  | { type: 'resendOk'; now: number }
  | { type: 'verified'; ticket: string; purpose: PortalAuthPurpose }
  | { type: 'wrongCode' }
  | { type: 'limited'; now: number; seconds: number }
  | { type: 'failed'; messageKey: string }
  | { type: 'clearNotice' };

export const initialState: AuthState = {
  step: 'login',
  purpose: null,
  phone: '',
  ticket: null,
  resendAt: 0,
  lockedUntil: 0,
  wrong: 0,
  notice: null,
};

export function secondsLeft(untilMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
}

export function reduce(state: AuthState, action: AuthAction): AuthState {
  switch (action.type) {
    case 'choose':
      if (state.step !== 'login') return state;
      return {
        ...initialState,
        step: 'phone',
        purpose: action.purpose,
      };
    case 'backToLogin':
      return { ...initialState };
    case 'codeSent':
      return {
        ...state,
        step: 'code',
        phone: action.phone,
        ticket: null,
        resendAt: action.now + RESEND_SECONDS * 1000,
        lockedUntil: 0,
        wrong: 0,
        notice: null,
      };
    case 'resendOk':
      return {
        ...state,
        resendAt: action.now + RESEND_SECONDS * 1000,
        wrong: 0,
        notice: null,
      };
    case 'verified':
      if (state.purpose !== action.purpose) {
        return { ...state, notice: 'auth.error.proof' };
      }
      return { ...state, step: 'form', ticket: action.ticket, notice: null };
    case 'wrongCode':
      return { ...state, wrong: state.wrong + 1, notice: 'auth.error.proof' };
    case 'limited':
      return {
        ...state,
        lockedUntil: action.now + action.seconds * 1000,
        notice: null,
      };
    case 'failed':
      return { ...state, notice: action.messageKey };
    case 'clearNotice':
      return { ...state, notice: null };
  }
}
