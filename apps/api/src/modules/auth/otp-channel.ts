// OtpChannel boundary (S1-11a; US-TEN-04, Q-05 (d)): how a login code reaches a user. Q-05 settled
// that S1 has no real channel, so the runtime registers `unavailableOtpChannel` and OTP cannot be
// turned on; only tests inject a channel (test/support/fake-otp-channel.ts). The channel resolves
// the destination (phone, email, ...) from `userId` itself: the destination never passes through the
// core, its logs, audit or database. `code` is plaintext: a channel must not log or retain it. A
// real network adapter needs its own delivery/retry design (never an outbox or queue payload with
// the code) after Q-05 is reopened.

export interface OtpDelivery {
  readonly tenantId: string;
  readonly userId: string;
  readonly challengeId: string;
  /** Six digits, transient. */
  readonly code: string;
  readonly expiresAt: Date;
}

export interface OtpChannel {
  /** Lower-case key stored in `otp_challenges.channel` (`^[a-z][a-z0-9_]{0,31}$`). */
  readonly key: string;
  /** Advisory only (cheap pre-check, e.g. refusing to enable OTP): delivery may still fail.
   * False: OTP cannot be enabled and a login that requires it fails closed. */
  readonly available: boolean;
  /** Delivers the code or rejects; a rejection means nothing was accepted. Contract: when this
   * rejects, the caller rolls back the challenge row (no challenge without a delivered code) and
   * maps the failure to OTP_CHANNEL_UNAVAILABLE (503). Real adapters throw `OtpChannelError` (or a
   * subclass); any other rejection is treated the same. */
  deliver(delivery: OtpDelivery, signal?: AbortSignal): Promise<void>;
}

/** Delivery failure raised by channel adapters. Its message must never contain the code or the
 * destination. */
export class OtpChannelError extends Error {
  constructor(message = 'OTP delivery failed') {
    super(message);
    this.name = 'OtpChannelError';
  }
}

export class OtpChannelUnavailableError extends OtpChannelError {
  constructor() {
    super('No OTP channel is available');
    this.name = 'OtpChannelUnavailableError';
  }
}

/** The runtime channel until a real one is approved. */
export const unavailableOtpChannel: OtpChannel = Object.freeze({
  key: 'unavailable',
  available: false,
  deliver: () => Promise.reject(new OtpChannelUnavailableError()),
});
/** DI token of the runtime OtpChannel: unavailable until a real one is approved (Q-05). */
export const OTP_CHANNEL = Symbol('OTP_CHANNEL');
