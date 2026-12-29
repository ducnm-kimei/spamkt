// S35-01: the customer code is for staff lists only. These files build messages to customers, push
// titles or public booking answers: none may read the code or the staff list name rule.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('customer code stays out of outbound text', () => {
  it.each([
    'campaign/campaign-send.repository.ts',
    'booking/appointment-notice.ts',
    'chat/quick-replies/quick-replies.repository.ts',
    'chat/quick-replies/quick-replies.service.ts',
    'push/push-delivery.repository.ts',
    'push/push-payload.ts',
    'booking/public/public-booking.repository.ts',
  ])('%s', (file) => {
    const source = readFileSync(new URL(`../../src/modules/${file}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/customer_code|customerCode|customerListName/);
  });
});
