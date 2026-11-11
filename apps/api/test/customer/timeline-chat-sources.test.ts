// S3-13c fixes (PR #662 review; CLAUDE.md invariants 2, 7), no database. (1) A day preview masks
// the phones of the whole message text first and only then cuts to 200 code points: a cut never
// leaves a phone fragment too short to be recognised and masked. (2) Conversation days and
// internal notes need chat.view: chat.queue alone (the inbox answers 403 on notes and the message
// page for it) opens neither kind.
import { type EffectivePermissions, maskPhonesInText, type Permission } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  conversationDaySource,
  dayPreviewOf,
  internalNoteSource,
} from '../../src/modules/customer/timeline/chat-sources.js';

const PHONES = ['0912345678', '0912 345 678', '0912.345.678', '+84912345678', '84 912 345 678'];
/** Every pad length that puts the phone across code point 200 (its first digit at 200 included). */
const straddling = PHONES.flatMap((phone) => {
  const n = [...phone].length;
  return Array.from({ length: n }, (_, i) => [phone, 200 - n + 1 + i] as const);
});

describe('dayPreviewOf', () => {
  it.each(straddling)('%s after %i letters: masked, then cut to 200', (phone, pad) => {
    for (const filler of ['a', '\u{1F600}']) {
      const text = `${filler.repeat(pad)}${phone} nhe`;
      const preview = dayPreviewOf(text)!;
      expect([...preview].length).toBeLessThanOrEqual(200);
      expect(preview).toBe([...maskPhonesInText(text)].slice(0, 200).join(''));
      // Each form masks to `09xx xxx 678`: the digits shown are a prefix of 0, 9, 6, 7, 8.
      expect('09678'.startsWith(preview.replace(/[^0-9]/g, ''))).toBe(true);
      expect(preview).not.toMatch(/[0-9]{4}/);
    }
  });

  it('cuts a long text without a phone to 200 code points', () => {
    expect(dayPreviewOf('\u{1F600}'.repeat(300))).toBe('\u{1F600}'.repeat(200));
    expect(dayPreviewOf('chao spa')).toBe('chao spa');
  });

  it('null stays null', () => {
    expect(dayPreviewOf(null)).toBeNull();
  });
});

describe('chat kinds visibility', () => {
  const ALL = { all: true, branchIds: [], assigned: false, own: false };
  const effective = (...keys: Permission[]): EffectivePermissions => ({
    isOwner: false,
    permissions: Object.fromEntries(keys.map((key) => [key, ALL])),
  });
  it.each<[Permission[], boolean]>([
    [['customer.view', 'chat.view'], true],
    [['customer.view', 'chat.view', 'chat.queue'], true],
    [['customer.view', 'chat.queue'], false],
    [['customer.view'], false],
  ])('%j: conversation days and internal notes visible = %s', (keys, shown) => {
    expect(conversationDaySource.visible(effective(...keys))).toBe(shown);
    expect(internalNoteSource.visible(effective(...keys))).toBe(shown);
  });
});
