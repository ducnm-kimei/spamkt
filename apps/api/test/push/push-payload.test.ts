// S3-15c (US-PUSH-03…07; brainstorm §3.3; invariant 7): business push payloads, pure. Privacy on:
// no name, no content, byte-exact generic copy. Privacy off: the customer name, phones always
// masked (format characters stripped first), bounded, fixed copy per kind; never message or note
// text (there is no parameter for it). Only v, kind, id, ref (mention), title, body.
import { CAMPAIGN_PUSH_KINDS, PUSH_SETTING_KINDS, SHIFT_PUSH_KINDS } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  buildNotificationPayload,
  buildAppointmentPayload,
  buildCampaignPayload,
  buildInventoryPayload,
  buildSchedulePayload,
  buildPushPayload,
  NOTIFICATION_PUSH_KINDS,
  type NotificationPushKind,
  PUSH_KINDS,
  PUSH_BODY_MAX,
  PUSH_TITLE_MAX,
  GENERIC_PUSH_BODY,
} from '../../src/modules/push/push-payload.js';

const C = '01900000-0000-7000-8000-00000000000c';
const N = '01900000-0000-7000-8000-00000000000e';
const PRIVATE_BODY: Record<NotificationPushKind, string> = {
  message: 'Bạn có tin nhắn mới',
  queue: 'Bạn có tin nhắn mới',
  mention: 'Bạn có thông báo mới',
  assigned: 'Bạn có thông báo mới',
  sla: 'Bạn có thông báo mới',
};
const KIND_BODY: Record<NotificationPushKind, string> = {
  message: 'Tin nhắn mới',
  queue: 'Tin nhắn mới',
  mention: 'Bạn được nhắc trong một ghi chú',
  assigned: 'Bạn được giao phụ trách khách này',
  sla: 'Hội thoại quá hạn trả lời',
};
const refOf = (kind: NotificationPushKind) => (kind === 'mention' ? { ref: N } : {});
const graphemes = (s: string) =>
  [...new Intl.Segmenter('vi', { granularity: 'grapheme' }).segment(s)].length;
const sixDigitRuns = (digits: string) =>
  Array.from({ length: digits.length - 5 }, (_, i) => digits.slice(i, i + 6));

describe('push kinds', () => {
  it('lists the diagnostic kind and the shared notification kinds', () => {
    expect(PUSH_KINDS).toEqual([
      'diagnostic',
      'message',
      'queue',
      'mention',
      'assigned',
      'sla',
      'appointment_pending',
      'appointment_pending_overdue',
      'appointment_assigned',
      'appointment_proposal_failed',
      'time_off_requested',
      'time_off_decided',
      'shift_changed',
      'appointments_affected',
      'campaign_pending_approval',
      'campaign_decided',
      'campaign_auto_paused',
      'campaign_ending',
      'campaign_ended',
      'inventory_alert',
    ]);
    expect(NOTIFICATION_PUSH_KINDS).toEqual(PUSH_SETTING_KINDS);
  });
});

describe('buildNotificationPayload, privacy on', () => {
  it.each(NOTIFICATION_PUSH_KINDS)('%s is byte-exact generic copy without the name', (kind) => {
    const json = buildNotificationPayload({
      kind,
      conversationId: C,
      ...refOf(kind),
      privacy: true,
      customerName: 'Nguyễn Thị Lan 0901234567',
    });
    const ref = kind === 'mention' ? `"ref":"${N}",` : '';
    expect(json).toBe(
      `{"v":1,"kind":"${kind}","id":"${C}",${ref}"title":"spamkt","body":"${PRIVATE_BODY[kind]}"}`,
    );
    for (const word of ['Nguyễn', 'Lan', '0901234567', '234567']) expect(json).not.toContain(word);
  });
});

describe('buildNotificationPayload, privacy off', () => {
  const titleOf = (
    customerName: string | null | undefined,
    kind: NotificationPushKind = 'message',
  ) =>
    JSON.parse(
      buildNotificationPayload({
        kind,
        conversationId: C,
        ...refOf(kind),
        privacy: false,
        customerName,
      }),
    ) as Record<string, unknown>;

  it('shows a plain name as the title', () => {
    expect(titleOf('Chị Lan').title).toBe('Chị Lan');
  });
  it.each(['0901234567', '0901 234 567', '+84 901 234 567', '09​01234567'])(
    'masks a phone name %j',
    (name) => {
      const title = String(titleOf(name).title);
      for (const run of sixDigitRuns(name.replace(/[^0-9]/g, ''))) expect(title).not.toContain(run);
      for (const run of sixDigitRuns('0901234567')) expect(title).not.toContain(run);
    },
  );
  // Review of S3-15c: invisible joiners, other separators and full-width digits let a phone through.
  // After NFKC, the title must not hold 9+ digits nor any 6-digit run of the number.
  const digitsOf = (s: string) => s.normalize('NFKC').replace(/\P{Nd}/gu, '');
  it.each([
    'Lan 0901‍234567',
    'Lan 0901‌234567',
    'Lan 09​01﻿23⁦45‮67',
    'Lan 0901_234_567',
    'Lan 0901 - 234 - 567',
    'Lan 0901\t.\t234\n567',
    'Lan ０９０１２３４５６７',
    'Lan ０９０１‍２３４　５６７',
    'Lan +84 901 234 567',
    'Lan 0901a234b567',
    'Lan ٠٩٠١٢٣٤٥٦٧',
  ])('masks a disguised phone in %j', (name) => {
    const title = String(titleOf(name).title);
    expect(title.startsWith('Lan')).toBe(true);
    expect(digitsOf(title).length).toBeLessThan(9);
    for (const run of sixDigitRuns('0901234567')) expect(digitsOf(title)).not.toContain(run);
    expect(digitsOf(title)).not.toContain('234');
  });
  it('keeps a short number in a name (not a phone)', () => {
    expect(titleOf('Lan phòng 12').title).toBe('Lan phòng 12');
  });
  it('bounds a long name', () => {
    expect(graphemes(String(titleOf('Lan '.repeat(50)).title))).toBeLessThanOrEqual(PUSH_TITLE_MAX);
  });
  it.each([null, undefined, '', '   ', '\u0000\u0001​'])('falls back on %j', (name) => {
    expect(titleOf(name).title).toBe('spamkt');
  });
  it.each(NOTIFICATION_PUSH_KINDS)('%s has its fixed body', (kind) => {
    expect(titleOf('Chị Lan', kind)).toEqual({
      v: 1,
      kind,
      id: C,
      ...refOf(kind),
      title: 'Chị Lan',
      body: KIND_BODY[kind],
    });
  });
});

describe('buildNotificationPayload input checks', () => {
  it.each(NOTIFICATION_PUSH_KINDS)('%s has only the allowed fields', (kind) => {
    for (const privacy of [true, false]) {
      const keys = Object.keys(
        JSON.parse(
          buildNotificationPayload({
            kind,
            conversationId: C.toUpperCase(),
            ...refOf(kind),
            privacy,
            customerName: 'Lan',
          }),
        ) as object,
      );
      expect(keys).toEqual([
        'v',
        'kind',
        'id',
        ...(kind === 'mention' ? ['ref'] : []),
        'title',
        'body',
      ]);
    }
  });
  it('lowercases ids', () => {
    const p = JSON.parse(
      buildNotificationPayload({
        kind: 'mention',
        conversationId: C.toUpperCase(),
        ref: N.toUpperCase(),
        privacy: true,
      }),
    ) as Record<string, unknown>;
    expect([p.id, p.ref]).toEqual([C, N]);
  });
  it.each([
    { kind: 'mention', conversationId: C },
    { kind: 'message', conversationId: C, ref: N },
    { kind: 'mention', conversationId: C, ref: 'not-a-uuid' },
    { kind: 'message', conversationId: 'https://evil.example' },
    { kind: 'diagnostic', conversationId: C },
  ])('refuses %j with a TypeError', (input) => {
    expect(() =>
      buildNotificationPayload({
        ...(input as { kind: 'message'; conversationId: string }),
        privacy: true,
      }),
    ).toThrow(TypeError);
  });
  it('buildPushPayload refuses business kinds', () => {
    expect(() =>
      buildPushPayload({
        ...({ kind: 'message' } as unknown as { kind: 'diagnostic' }),
        id: C,
        privacy: false,
        preview: { sender: 'Lan', text: 'nội dung' },
      }),
    ).toThrow(TypeError);
  });
});

describe('buildAppointmentPayload', () => {
  it('uses generic lock-screen copy and excludes customer data when privacy is on', () => {
    const json = buildAppointmentPayload({
      kind: 'appointment_pending',
      appointmentId: C,
      privacy: true,
      customerName: 'Lan 0912345678 dịch vụ 10:30',
    });
    expect(json).toBe(
      `{"v":1,"kind":"appointment_pending","id":"${C}","title":"spamkt","body":"Bạn có thông báo mới"}`,
    );
    for (const value of ['Lan', '0912345678', 'dịch vụ', '10:30'])
      expect(json).not.toContain(value);
    expect(json).not.toMatch(/"(?:url|href|link)"/);
  });

  it('masks phone-like text and uses fixed copy when privacy is off', () => {
    const payload = JSON.parse(
      buildAppointmentPayload({
        kind: 'appointment_pending_overdue',
        appointmentId: C,
        privacy: false,
        customerName: 'Lan 0912345678',
      }),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      v: 1,
      kind: 'appointment_pending_overdue',
      id: C,
      title: expect.stringContaining('Lan'),
      body: 'Lịch hẹn chờ duyệt quá hạn',
    });
    expect(String(payload.title)).not.toContain('0912345678');
    expect(graphemes(String(payload.title))).toBeLessThanOrEqual(PUSH_TITLE_MAX);
    expect(graphemes(String(payload.body))).toBeLessThanOrEqual(160);
  });

  it.each([
    { kind: 'appointment_x', appointmentId: C },
    { kind: 'message', appointmentId: C },
    { kind: 'appointment_pending', appointmentId: 'not-a-uuid' },
  ])('rejects invalid input %j', (input) => {
    expect(() => buildAppointmentPayload({ ...input, privacy: true } as never)).toThrow(TypeError);
  });
});

describe('buildSchedulePayload', () => {
  const id = '0192f1c0-0000-7000-8000-000000000001';
  const bodies = {
    time_off_requested: 'Có yêu cầu nghỉ chờ duyệt',
    time_off_decided: 'Yêu cầu nghỉ của bạn đã được xử lý',
    shift_changed: 'Ca làm của bạn có thay đổi',
    appointments_affected: 'Có lịch hẹn cần xử lý do đổi ca hoặc nghỉ',
  } as const;

  it.each(SHIFT_PUSH_KINDS)('%s: id and fixed copy only', (kind) => {
    expect(JSON.parse(buildSchedulePayload({ kind, id, privacy: false }))).toEqual({
      v: 1,
      kind,
      id,
      title: 'spamkt',
      body: bodies[kind],
    });
    expect(JSON.parse(buildSchedulePayload({ kind, id, privacy: true }))).toEqual({
      v: 1,
      kind,
      id,
      title: 'spamkt',
      body: 'Bạn có thông báo mới',
    });
  });

  it('rejects other kinds and non-UUID ids', () => {
    expect(() => buildSchedulePayload({ kind: 'message' as never, id, privacy: false })).toThrow(
      TypeError,
    );
    expect(() => buildSchedulePayload({ kind: 'shift_changed', id: 'x', privacy: false })).toThrow(
      'invalid push payload input',
    );
  });
});

describe('buildCampaignPayload', () => {
  const id = '0192F1C0-0000-7000-8000-000000000002';
  const NAME = 'Khuyến mãi tháng 12';
  const bodies = {
    campaign_pending_approval: 'Có campaign chờ duyệt',
    campaign_decided: 'Campaign của bạn đã được xử lý',
    campaign_auto_paused: 'Có campaign tự tạm dừng',
    campaign_ending: 'Có campaign sắp kết thúc',
    campaign_ended: 'Có campaign đã kết thúc',
  } as const;

  it.each(CAMPAIGN_PUSH_KINDS)('%s: exactly v, kind, id, title, body', (kind) => {
    const off = JSON.parse(buildCampaignPayload({ kind, id, privacy: false }));
    expect(Object.keys(off).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
    expect(off).toEqual({
      v: 1,
      kind,
      id: id.toLowerCase(),
      title: 'spamkt',
      body: bodies[kind],
    });
    expect(JSON.parse(buildCampaignPayload({ kind, id, privacy: true })).body).toBe(
      'Bạn có thông báo mới',
    );
  });

  it('never carries a campaign name, even if the input has one', () => {
    for (const privacy of [true, false]) {
      const input = { kind: 'campaign_decided', id, privacy, name: NAME, campaignName: NAME };
      expect(buildCampaignPayload(input as never)).not.toContain(NAME);
    }
  });

  it('rejects other kinds and non-UUID ids', () => {
    expect(() => buildCampaignPayload({ kind: 'message' as never, id, privacy: false })).toThrow(
      TypeError,
    );
    expect(() =>
      buildCampaignPayload({ kind: 'campaign_decided', id: 'x', privacy: false }),
    ).toThrow('invalid push payload input');
  });
});

describe('buildInventoryPayload', () => {
  const counts = { lowStock: 2, expiring: 3, expired: 4, pendingIssues: 0 };
  const input = { kind: 'inventory_alert' as const, id: N.toUpperCase(), counts, privacy: false };

  it('carries only the notification id and counts copy, with pending issues only when positive', () => {
    expect(JSON.parse(buildInventoryPayload(input))).toEqual({
      v: 1,
      kind: 'inventory_alert',
      id: N,
      title: 'spamkt',
      body: '2 dưới mức, 3 sắp hết hạn, 4 đã hết hạn',
    });
    expect(
      JSON.parse(buildInventoryPayload({ ...input, counts: { ...counts, pendingIssues: 5 } })).body,
    ).toBe('2 dưới mức, 3 sắp hết hạn, 4 đã hết hạn, 5 cần xử lý');
  });

  it.each([0, 99999])('accepts count boundary %i and keeps the body bounded', (n) => {
    const payload = JSON.parse(
      buildInventoryPayload({
        ...input,
        counts: { lowStock: n, expiring: n, expired: n, pendingIssues: n },
      }),
    );
    expect(payload.body).toBe(
      `${n} dưới mức, ${n} sắp hết hạn, ${n} đã hết hạn${n > 0 ? `, ${n} cần xử lý` : ''}`,
    );
    expect(graphemes(payload.body)).toBeLessThanOrEqual(PUSH_BODY_MAX);
  });

  it.each([100000, -1, 1.5, NaN, Infinity])('rejects invalid count %s in every field', (n) => {
    for (const key of ['lowStock', 'expiring', 'expired', 'pendingIssues'] as const)
      for (const privacy of [true, false]) {
        const build = () =>
          buildInventoryPayload({ ...input, privacy, counts: { ...counts, [key]: n } });
        expect(build).toThrow(TypeError);
        expect(build).toThrow('invalid push payload input');
      }
  });

  it('uses generic copy without digits in privacy mode', () => {
    const payload = JSON.parse(buildInventoryPayload({ ...input, privacy: true }));
    expect(payload).toEqual({
      v: 1,
      kind: 'inventory_alert',
      id: N,
      title: 'spamkt',
      body: GENERIC_PUSH_BODY,
    });
    expect(payload.body).not.toMatch(/\d/);
  });

  it('ignores product names, codes and lots even if extra fields reach the builder', () => {
    const canary = 'PRIVATE-INVENTORY-PRODUCT';
    for (const privacy of [true, false]) {
      const extra = {
        ...input,
        privacy,
        productName: canary,
        productCode: canary,
        lotCode: canary,
      };
      expect(buildInventoryPayload(extra)).not.toContain(canary);
    }
  });

  it('rejects other kinds and malformed UUIDs', () => {
    for (const privacy of [true, false]) {
      expect(() => buildInventoryPayload({ ...input, privacy, id: 'x' })).toThrow(
        'invalid push payload input',
      );
      expect(() => buildInventoryPayload({ ...input, privacy, kind: 'message' as never })).toThrow(
        TypeError,
      );
    }
  });
});
