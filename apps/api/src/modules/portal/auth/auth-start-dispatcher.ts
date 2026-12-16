// Seam of POST /portal/auth/start (S11-03c; CLAUDE.md invariants 6, 7). The endpoint answers one
// neutral 202 and hands the work to a dispatcher it never awaits: S11-04 (Zalo lookup) and S11-06
// (counter) plug in here and call issueCode. No phone, code or outcome comes back to the handler.
import type { Sensitive } from '../../../platform/crypto/sensitive.js';

export const PORTAL_AUTH_START_DISPATCHER = Symbol('PORTAL_AUTH_START_DISPATCHER');

export interface PortalAuthStartDispatcher {
  /** MUST NOT be awaited by the handler: response timing must not depend on account existence. */
  dispatch(input: {
    tenantId: string;
    phone: Sensitive<string>;
    purpose: 'register' | 'reset';
  }): void;
}

/** Default until S11-04: sends nothing, calls no Zalo API, logs nothing. */
export class NoopAuthStartDispatcher implements PortalAuthStartDispatcher {
  dispatch(): void {
    // Intentionally empty.
  }
}
