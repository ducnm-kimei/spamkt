import { describe, expect, it } from 'vitest';
import { maskPhonesInText } from './inbox.ts';
import { SEND_TEXT_MAX } from './messaging.ts';
import {
  conversationQuickReplyListSchema,
  conversationQuickReplySchema,
  createQuickReplyBodySchema,
  QUICK_REPLY_BODY_MAX,
  QUICK_REPLY_ERROR_CODES,
  QUICK_REPLY_MAX_PER_TENANT,
  QUICK_REPLY_TITLE_MAX,
  QUICK_REPLY_VARIABLES,
  quickReplyListSchema,
  quickReplySchema,
  renderQuickReply,
  updateQuickReplyBodySchema,
} from './quick-replies.ts';

const id = '01900000-0000-7000-8000-000000000001';
const at = '2026-11-05T01:02:03.456Z';
const ctx = (over: Partial<Parameters<typeof renderQuickReply>[1]> = {}) => ({
  customerName: 'Lan' as string | null,
  phoneFull: false,
  appointmentLabel: null as string | null,
  ...over,
});

describe('quick reply constants', () => {
  it('pins the limits, variables and error codes', () => {
    expect(QUICK_REPLY_MAX_PER_TENANT).toBe(200);
    expect(QUICK_REPLY_TITLE_MAX).toBe(100);
    expect(QUICK_REPLY_BODY_MAX).toBe(2000);
    expect(QUICK_REPLY_VARIABLES).toEqual(['ten_khach', 'gio_hen']);
    expect(QUICK_REPLY_ERROR_CODES).toEqual({
      QUICK_REPLY_LIMIT_REACHED: 'QUICK_REPLY_LIMIT_REACHED',
      QUICK_REPLY_TITLE_TAKEN: 'QUICK_REPLY_TITLE_TAKEN',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
    });
  });
});

describe('renderQuickReply: customer name', () => {
  it.each([
    ['0901234567', false, `Chào ${maskPhonesInText('0901234567')}`],
    ['0901234567', true, 'Chào 0901234567'],
    ['Lan 0901 234 567', false, `Chào ${maskPhonesInText('Lan 0901 234 567')}`],
    ['Lan 0901 234 567', true, 'Chào Lan 0901 234 567'],
    ['Chị Lan', false, 'Chào Chị Lan'],
    ['Chị Lan', true, 'Chào Chị Lan'],
  ])('name %j with phoneFull=%s', (customerName, phoneFull, text) => {
    const out = renderQuickReply('Chào {ten_khach}', ctx({ customerName, phoneFull }));
    expect(out).toEqual({ text, missing: [], tooLong: false });
    if (!phoneFull) {
      expect(out.text).not.toContain('0901234567');
      expect(out.text).not.toContain('0901 234 567');
    }
  });

  it.each([[null], ['   '], ['']])('name %j renders empty and is missing', (customerName) => {
    expect(renderQuickReply('Chào {ten_khach}!', ctx({ customerName }))).toEqual({
      text: 'Chào !',
      missing: ['ten_khach'],
      tooLong: false,
    });
  });
});

describe('renderQuickReply: appointment', () => {
  it.each([
    [null, 'Chào Lan, hẹn ', ['gio_hen']],
    ['14:30 12/11', 'Chào Lan, hẹn 14:30 12/11', []],
  ])('label %j', (appointmentLabel, text, missing) => {
    expect(renderQuickReply('Chào {ten_khach}, hẹn {gio_hen}', ctx({ appointmentLabel }))).toEqual({
      text,
      missing,
      tooLong: false,
    });
  });
});

describe('renderQuickReply: substitution rules', () => {
  it.each([
    ['{ten}', '{ten}'],
    ['{TEN_KHACH}', '{TEN_KHACH}'],
    ['{ ten_khach }', '{ ten_khach }'],
    ['{gio_hen', '{gio_hen'],
    ['{}', '{}'],
    ['{{ten_khach}}', '{Lan}'],
  ])('%j renders %j', (body, text) => {
    expect(renderQuickReply(body, ctx({ appointmentLabel: '9:00' }))).toEqual({
      text,
      missing: [],
      tooLong: false,
    });
  });

  it('lists each missing variable once, in order of first appearance', () => {
    const out = renderQuickReply(
      '{gio_hen} {ten_khach} {ten_khach} {gio_hen}',
      ctx({ customerName: null }),
    );
    expect(out).toEqual({ text: '   ', missing: ['gio_hen', 'ten_khach'], tooLong: false });
  });

  it('replaces every occurrence of a present variable', () => {
    const out = renderQuickReply('{ten_khach} {ten_khach} {gio_hen} {gio_hen}', ctx());
    expect(out).toEqual({ text: 'Lan Lan  ', missing: ['gio_hen'], tooLong: false });
  });

  it('never rescans a substituted value (one pass)', () => {
    expect(renderQuickReply('Chào {ten_khach}', ctx({ customerName: '{gio_hen}' }))).toEqual({
      text: 'Chào {gio_hen}',
      missing: [],
      tooLong: false,
    });
  });
});

describe('renderQuickReply: send limit', () => {
  it('returns the unrendered body when the result exceeds the send limit', () => {
    const variable = '{ten_khach}';
    const repeats = Math.floor(QUICK_REPLY_BODY_MAX / variable.length);
    const body = variable.repeat(repeats) + 'x'.repeat(QUICK_REPLY_BODY_MAX - repeats * 11);
    expect([...body].length).toBe(QUICK_REPLY_BODY_MAX);
    const out = renderQuickReply(body, ctx({ customerName: 'L'.repeat(200) }));
    expect(out).toEqual({ text: body, missing: [], tooLong: true });
  });

  it('accepts a result of exactly SEND_TEXT_MAX code points, refuses one more', () => {
    // 1000 emoji in the template + a name of 3000 emoji = 4000 code points (8000 UTF-16 units).
    const body = `${'😀'.repeat(1000)}{ten_khach}`;
    const out = renderQuickReply(body, ctx({ customerName: '😀'.repeat(SEND_TEXT_MAX - 1000) }));
    expect([...out.text].length).toBe(SEND_TEXT_MAX);
    expect(out.tooLong).toBe(false);
    const over = renderQuickReply(body, ctx({ customerName: '😀'.repeat(SEND_TEXT_MAX - 999) }));
    expect(over).toEqual({ text: body, missing: [], tooLong: true });
  });
});

describe('quick reply request schemas', () => {
  const create = { branchId: null, title: 'Chào', body: 'Chào {ten_khach}' };

  it.each([
    ['', false],
    ['a', true],
    ['😀'.repeat(QUICK_REPLY_TITLE_MAX), true],
    ['😀'.repeat(QUICK_REPLY_TITLE_MAX + 1), false],
    ['   ', false],
    ['Chào\u0000', false],
    ['Chào\ud83d', false],
  ])('title %j valid=%s', (title, ok) => {
    expect(createQuickReplyBodySchema.safeParse({ ...create, title }).success).toBe(ok);
  });

  it.each([
    ['😀'.repeat(QUICK_REPLY_BODY_MAX), true],
    ['😀'.repeat(QUICK_REPLY_BODY_MAX + 1), false],
    ['', false],
    [' \n ', false],
    ['a\u0000', false],
  ])('body of %#', (body, ok) => {
    expect(createQuickReplyBodySchema.safeParse({ ...create, body }).success).toBe(ok);
  });

  it('requires the branchId key (null or uuid) and refuses extra keys', () => {
    expect(createQuickReplyBodySchema.safeParse(create).success).toBe(true);
    expect(createQuickReplyBodySchema.safeParse({ ...create, branchId: id }).success).toBe(true);
    expect(createQuickReplyBodySchema.safeParse({ title: 'a', body: 'b' }).success).toBe(false);
    expect(createQuickReplyBodySchema.safeParse({ ...create, branchId: 'x' }).success).toBe(false);
    expect(createQuickReplyBodySchema.safeParse({ ...create, extra: 1 }).success).toBe(false);
  });

  it.each([
    [{ version: 1, title: 'a' }, true],
    [{ version: 1, body: 'b' }, true],
    [{ version: 2, title: 'a', body: 'b' }, true],
    [{ version: 1 }, false],
    [{ version: 0, title: 'a' }, false],
    [{ version: 1.5, title: 'a' }, false],
    [{ title: 'a' }, false],
    [{ version: 1, title: 'a', branchId: null }, false],
    [{ version: 1, title: '   ' }, false],
  ])('update %j valid=%s', (body, ok) => {
    expect(updateQuickReplyBodySchema.safeParse(body).success).toBe(ok);
  });
});

describe('quick reply response schemas', () => {
  const reply = {
    id,
    branchId: null,
    title: 'Chào',
    body: 'Chào {ten_khach}',
    version: 1,
    updatedAt: at,
    canEdit: true,
  };
  const rendered = {
    id,
    branchId: id,
    branchName: 'Cơ sở Q1',
    title: 'Chào',
    text: 'Chào Lan',
    missing: ['gio_hen'],
    tooLong: false,
  };

  it('parses valid items and lists', () => {
    expect(quickReplySchema.parse(reply)).toEqual(reply);
    expect(quickReplyListSchema.parse({ items: [reply] }).items).toHaveLength(1);
    expect(conversationQuickReplySchema.parse(rendered)).toEqual(rendered);
    expect(conversationQuickReplySchema.safeParse({ ...rendered, text: '' }).success).toBe(true);
    expect(conversationQuickReplyListSchema.parse({ items: [rendered] }).items).toHaveLength(1);
  });

  it('is strict and bounded', () => {
    expect(quickReplySchema.safeParse({ ...reply, tenantId: id }).success).toBe(false);
    expect(conversationQuickReplySchema.safeParse({ ...rendered, body: 'x' }).success).toBe(false);
    // S15-04c: branchName iff branchId.
    const whole = { ...rendered, branchId: null, branchName: null };
    expect(conversationQuickReplySchema.safeParse(whole).success).toBe(true);
    const unnamed = { ...rendered, branchName: null };
    expect(conversationQuickReplySchema.safeParse(unnamed).success).toBe(false);
    const named = { ...rendered, branchId: null };
    expect(conversationQuickReplySchema.safeParse(named).success).toBe(false);
    expect(conversationQuickReplySchema.safeParse({ ...rendered, branchName: '' }).success).toBe(
      false,
    );
    for (const missing of [['ten'], ['TEN_KHACH'], ['ten_khach', 'gio_hen', 'ten_khach']]) {
      expect(conversationQuickReplySchema.safeParse({ ...rendered, missing }).success).toBe(false);
    }
    const long = '😀'.repeat(SEND_TEXT_MAX + 1);
    expect(conversationQuickReplySchema.safeParse({ ...rendered, text: long }).success).toBe(false);
    const many = Array.from({ length: QUICK_REPLY_MAX_PER_TENANT + 1 }, () => reply);
    expect(quickReplyListSchema.safeParse({ items: many }).success).toBe(false);
    const manyRendered = Array.from({ length: QUICK_REPLY_MAX_PER_TENANT + 1 }, () => rendered);
    expect(conversationQuickReplyListSchema.safeParse({ items: manyRendered }).success).toBe(false);
  });
});
