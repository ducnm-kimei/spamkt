import { describe, expect, it } from 'vitest';
import { threadItemsOf, type MessagePage } from '../lib/inbox/model';

describe('threadItemsOf', () => {
  it('leaves out a campaign message that failed or is unconfirmed', () => {
    const row = (id: string, origin: string, sendStatus: string) =>
      ({ id, origin, sendStatus, sentAt: '2027-01-01T00:00:00Z' }) as MessagePage['items'][number];
    const items = [
      row('a', 'campaign', 'sent'),
      row('b', 'campaign', 'failed'),
      row('c', 'campaign', 'unknown'),
      row('d', 'staff', 'failed'),
    ];
    const shown = threadItemsOf([{ items, nextCursor: null }], [], false).items;
    expect(shown.map((i) => (i.kind === 'message' ? i.message.id : ''))).toEqual(['a', 'd']);
  });
});
