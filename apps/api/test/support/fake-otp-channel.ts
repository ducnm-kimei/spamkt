// Test-only OtpChannel (S1-11a): captures deliveries so a test can read the code the user would
// receive. Never imported by src/ and never registered by runtime configuration.
import type { OtpChannel, OtpDelivery } from '../../src/modules/auth/otp-channel.js';

export class FakeOtpChannel implements OtpChannel {
  readonly key = 'fake';
  readonly available = true;
  readonly deliveries: OtpDelivery[] = [];
  /** Set to make the next deliveries reject (channel outage). */
  failWith: Error | undefined;

  deliver(delivery: OtpDelivery): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.deliveries.push(delivery);
    return Promise.resolve();
  }

  get last(): OtpDelivery | undefined {
    return this.deliveries.at(-1);
  }
}
