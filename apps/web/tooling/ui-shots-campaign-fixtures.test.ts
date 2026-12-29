// @vitest-environment node
import { readFile } from 'node:fs/promises';
import {
  campaignReportSchema,
  campaignSettingsSchema,
  customerLookupSchema,
  parseSegmentFilter,
  SEGMENT_PREVIEW_REASONS,
  type CampaignDto,
  type CampaignHistoryDto,
  type CampaignReport,
  type SegmentDto,
  type SegmentPreviewDto,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_FIXTURE_ID,
  CAMPAIGN_FIXTURE_PATTERNS,
  campaignFixture,
  SEGMENT_FIXTURE_ID,
} from './ui-shots-campaign-fixtures.mjs';

const id = (suffix: string) => `0199f000-0000-7000-8000-00000000${suffix}`;
const PHONE = /(\+84|\b0)\d{9}\b/;
const rules = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
const campaignsPath = '/api/campaigns';
const segmentsPath = '/api/segments';
const campaignPath = `${campaignsPath}/${id('c101')}`;
const segmentPath = `${segmentsPath}/${id('c201')}`;
const unknownPaths = [
  `${campaignsPath}/${id('ffff')}`,
  `${segmentsPath}/${id('ffff')}`,
  `${campaignsPath}/${id('c102')}/history`,
  `${campaignPath}/recipients`,
  `${campaignPath}/other`,
  `${campaignsPath}/${id('ffff')}/report`,
  '/api/unknown',
  `${segmentsPath}/preview`,
];
const writes = [
  ['POST', campaignsPath],
  ['POST', `${campaignPath}/resume`],
  ['PATCH', '/api/tenant/campaign'],
  ['DELETE', segmentPath],
] as const;

function read<T>(path: string, method = 'GET', body?: unknown): T {
  const response = campaignFixture(path, method, body);
  expect(response.status).toBe(200);
  return response.body as unknown as T;
}

describe('ui-shots campaign fixture', () => {
  it('exports stable ids and exactly the six interception patterns in order', () => {
    expect(CAMPAIGN_FIXTURE_ID).toBe(id('c101'));
    expect(SEGMENT_FIXTURE_ID).toBe(id('c201'));
    expect(CAMPAIGN_FIXTURE_PATTERNS).toEqual([
      '**/api/campaigns**',
      '**/api/segments**',
      '**/api/tenant/campaign',
      '**/api/channel-accounts/health**',
      '**/api/customer-tags',
      '**/api/customers/lookup',
    ]);
  });

  it('returns eight campaigns with every CampaignDto field and recipient count', () => {
    const body = read<{ items: CampaignDto[]; nextCursor: null }>(campaignsPath);
    expect(body.nextCursor).toBeNull();
    expect(body.items.map((item) => item.status)).toEqual([
      'auto_paused',
      'running',
      'pending_approval',
      'draft',
      'completed',
      'running',
      'running',
      'running',
    ]);
    expect(body.items.map((item) => item.id)).toEqual(
      ['c101', 'c102', 'c103', 'c104', 'c105', 'c106', 'c107', 'c108'].map(id),
    );
    expect(body.items.map((item) => item.kind)).toEqual([
      'broadcast',
      'broadcast',
      'broadcast',
      'broadcast',
      'broadcast',
      'event',
      'drip',
      'reactivation',
    ]);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'branchId',
          'channelAccountId',
          'kind',
          'name',
          'status',
          'segmentId',
          'template',
          'filterSnapshot',
          'filterVersion',
          'rulesSnapshot',
          'startsAt',
          'createdBy',
          'approvedBy',
          'approvedAt',
          'rejectionReason',
          'pausedBy',
          'pauseReason',
          'pausedAt',
          'editedSinceApproval',
          'completedAt',
          'cancelledAt',
          'version',
          'createdAt',
          'updatedAt',
          'recipientCounts',
          ...(item.kind === 'broadcast'
            ? []
            : ['trigger', 'steps', 'endsAt', 'lastTickAt', 'segmentBaselineAt']),
        ].sort(),
      );
      expect(Object.keys(item.recipientCounts).sort()).toEqual(
        ['pending', 'queued', 'sent', 'unknown', 'failed', 'skipped'].sort(),
      );
      expect([id('d101'), id('d102')]).toContain(item.branchId);
      expect(item.createdBy).toBe(id('c601'));
      expect(item.name).toContain('mẫu');
      if (item.kind === 'broadcast') expect(item.template).not.toMatch(/[{}]/);
      else {
        expect(item.template).toBeNull();
        for (const step of item.steps) expect(step.template).not.toMatch(/[{}]/);
      }
      expect(Number.isNaN(Date.parse(item.createdAt))).toBe(false);
      expect(Number.isNaN(Date.parse(item.updatedAt))).toBe(false);
      if (['draft', 'pending_approval'].includes(item.status)) {
        expect(item).toMatchObject({
          filterSnapshot: null,
          filterVersion: null,
          rulesSnapshot: null,
          approvedBy: null,
          approvedAt: null,
        });
      } else {
        expect(item).toMatchObject({ filterVersion: 1, rulesSnapshot: rules });
        expect(item.approvedBy).toEqual(expect.any(String));
        expect(item.approvedAt).toEqual(expect.any(String));
      }
      if (item.status === 'draft') expect(item.startsAt).toBeNull();
    }
  });

  it.each(['draft', 'pending_approval'])('has no recipients before approval: %s', (status) => {
    const { items } = read<{ items: CampaignDto[] }>(`${campaignsPath}?status=${status}`);
    expect(items).toHaveLength(1);
    expect(items[0]?.recipientCounts).toEqual({
      pending: 0,
      queued: 0,
      sent: 0,
      unknown: 0,
      failed: 0,
      skipped: 0,
    });
  });

  it('uses existing segments available to each campaign branch', () => {
    const { items: segments } = read<{ items: SegmentDto[] }>(segmentsPath);
    for (const item of read<{ items: CampaignDto[] }>(campaignsPath).items) {
      const segment = segments.find((segment) => segment.id === item.segmentId);
      expect(segment).toBeDefined();
      expect([item.branchId, null]).toContain(segment?.branchId);
      expect(item.segmentId).toBe(item.branchId === id('d102') ? id('c202') : SEGMENT_FIXTURE_ID);
    }
  });

  it.each(['c101', 'c102', 'c105'])(
    'copies the selected segment filter on approval: %s',
    (suffix) => {
      const item = read<CampaignDto>(`${campaignsPath}/${id(suffix)}`);
      const segment = read<SegmentDto>(`${segmentsPath}/${item.segmentId}`);
      expect(item.approvedAt).not.toBeNull();
      expect(item.filterSnapshot).toEqual(segment.filter);
      expect(item.filterSnapshot).not.toBe(segment.filter);
    },
  );

  it.each([
    ['c101', { pending: 40, queued: 0, sent: 42, unknown: 3, failed: 6, skipped: 8 }],
    ['c102', { pending: 60, queued: 5, sent: 30, unknown: 0, failed: 1, skipped: 4 }],
    ['c105', { pending: 0, queued: 0, sent: 90, unknown: 0, failed: 2, skipped: 8 }],
  ] as const)('preserves recipient counts after sending starts: %s', (suffix, counts) => {
    expect(read<CampaignDto>(`${campaignsPath}/${id(suffix)}`).recipientCounts).toEqual(counts);
  });

  it.each([
    ['?status=running', ['running', 'running', 'running', 'running']],
    ['?status=cancelled', []],
    [
      '?limit=30',
      [
        'auto_paused',
        'running',
        'pending_approval',
        'draft',
        'completed',
        'running',
        'running',
        'running',
      ],
    ],
  ])('filters campaign lists for %s', (query, statuses) => {
    const body = read<{ items: CampaignDto[]; nextCursor: null }>(campaignsPath + query);
    expect(body.items.map((item) => item.status)).toEqual(statuses);
    expect(body.nextCursor).toBeNull();
  });

  it.each([
    ['c106', 'event', { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 }, [0]],
    ['c107', 'drip', { type: 'new_customer', delayMinutes: 60 }, [0, 2]],
    ['c108', 'reactivation', { type: 'reactivation', inactiveDays: 60 }, [0]],
  ] as const)('provides saved continuous configuration for %s', (suffix, kind, trigger, days) => {
    const item = read<CampaignDto>(`${campaignsPath}/${id(suffix)}`);
    expect(item).toMatchObject({
      kind,
      status: 'running',
      trigger,
      endsAt: '2027-02-25T16:59:00.000Z',
    });
    expect(item.steps?.map((step) => step.delayDays)).toEqual(days);
  });

  it('serves schema-valid reports for every known campaign', () => {
    for (const item of read<{ items: CampaignDto[] }>(campaignsPath).items) {
      const report = read<CampaignReport>(`${campaignsPath}/${item.id}/report`);
      expect(campaignReportSchema.safeParse(report).success).toBe(true);
      expect(report).toMatchObject({ campaignId: item.id, kind: item.kind });
      expect(report.totals.sent).toBe(item.recipientCounts.sent);
      expect(report.totals.unknown.total).toBe(item.recipientCounts.unknown);
      expect(report.totals.failed.total).toBe(item.recipientCounts.failed);
      expect(report.totals.skipped.total).toBe(item.recipientCounts.skipped);
      expect(report.steps).toHaveLength(item.kind === 'drip' ? 2 : 1);
    }
  });

  it('provides the drip report counts reused by report screenshots', () => {
    const report = read<CampaignReport>(`${campaignsPath}/${id('c107')}/report`);
    expect(
      report.steps.map(({ stepNo, customersAtStep }) => ({ stepNo, customersAtStep })),
    ).toEqual([
      { stepNo: 1, customersAtStep: 12 },
      { stepNo: 2, customersAtStep: 3 },
    ]);
    expect(report.totals).toMatchObject({
      replied: 8,
      repliedRate: 0.1,
      bookings: 3,
      bookingsCompleted: 2,
      failed: { total: 1, byCode: [{ code: 'not_connected', count: 1 }] },
      skipped: {
        total: 4,
        byReason: [
          { code: 'frequency_cap', count: 3 },
          { code: 'no_thread', count: 1 },
        ],
      },
    });
    for (const field of [
      'expected',
      'sent',
      'waiting',
      'replied',
      'bookings',
      'bookingsCompleted',
    ] as const)
      expect(report.steps.reduce((sum, step) => sum + step[field], 0)).toBe(report.totals[field]);
    for (const metrics of [report.totals, ...report.steps]) {
      expect(metrics.failed.byCode.reduce((sum, entry) => sum + entry.count, 0)).toBe(
        metrics.failed.total,
      );
      expect(metrics.skipped.byReason.reduce((sum, entry) => sum + entry.count, 0)).toBe(
        metrics.skipped.total,
      );
    }
  });

  it('returns each campaign detail and an auto-pause history consistent with the error rate', () => {
    for (const item of read<{ items: CampaignDto[] }>(campaignsPath).items) {
      expect(read<CampaignDto>(`${campaignsPath}/${item.id}`)).toEqual(item);
    }
    const detail = read<CampaignDto>(campaignPath);
    expect(detail).toMatchObject({
      status: 'auto_paused',
      pauseReason: 'error_rate',
      pausedBy: null,
      pausedAt: expect.any(String),
      recipientCounts: { sent: 42, unknown: 3, failed: 6, skipped: 8, pending: 40, queued: 0 },
    });
    const { sent, failed } = detail.recipientCounts;
    expect((failed / (sent + failed)) * 100).toBeGreaterThan(rules.autoPauseErrorPct);
    const { items } = read<{ items: CampaignHistoryDto[] }>(`${campaignPath}/history`);
    expect(items.map(({ fromStatus, toStatus }) => [fromStatus, toStatus])).toEqual([
      [null, 'draft'],
      ['draft', 'pending_approval'],
      ['pending_approval', 'scheduled'],
      ['scheduled', 'running'],
      ['running', detail.status],
    ]);
    expect(items[2]?.actorUserId).toEqual(expect.any(String));
    expect(items.at(-1)).toMatchObject({ actorUserId: null, reasonCode: 'error_rate' });
    expect(items.at(-1)?.createdAt).toBe(detail.pausedAt);
    for (const [index, item] of items.entries()) {
      expect(Object.keys(item).sort()).toEqual(
        ['fromStatus', 'toStatus', 'actorUserId', 'reasonCode', 'createdAt'].sort(),
      );
      if (index > 0) expect(item.createdAt > items[index - 1]!.createdAt).toBe(true);
    }
  });

  it.each(unknownPaths)('returns 404 for unsupported GET %s', (path) => {
    expect(campaignFixture(path, 'GET')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
  });

  it.each(writes)('rejects writes: %s %s', (method, path) => {
    expect(campaignFixture(path, method)).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });

  it('returns active segments with valid filters and matching sample tags', () => {
    const { items } = read<{ items: SegmentDto[] }>(segmentsPath);
    expect(items).toHaveLength(3);
    expect(read<{ items: SegmentDto[] }>(`${segmentsPath}?status=active`).items).toEqual(items);
    expect(read<{ items: SegmentDto[] }>(`${segmentsPath}?status=archived`).items).toEqual([]);
    expect(items[0]).toMatchObject({
      id: SEGMENT_FIXTURE_ID,
      branchId: id('d101'),
      filter: {
        tiers: ['vip', 'loyal'],
        stages: ['dormant'],
        birthMonths: [11],
        tagIdsNone: [id('c501')],
        appointment: { kind: 'completed_between', from: '2026-08-01', to: '2026-10-31' },
      },
    });
    expect(items[1]).toMatchObject({
      id: id('c202'),
      branchId: null,
      filter: { tagIdsAny: [id('c502')], sale: { kind: 'has_sale' } },
    });
    expect(items[2]).toMatchObject({
      id: id('c203'),
      name: 'Khách mẫu chọn tay',
      branchId: id('d101'),
      filterVersion: 2,
      filter: {
        stages: ['dormant'],
        includeCustomerIds: [id('c701'), id('c702')],
        excludeCustomerIds: [id('c703')],
      },
    });
    const tags = read<{ items: { id: string; name: string; color: string }[] }>(
      '/api/customer-tags',
    );
    expect(tags.items).toEqual([
      {
        id: id('c501'),
        name: 'Nhãn mẫu A',
        color: 'rose',
        archived: false,
        updatedAt: expect.any(String),
      },
      {
        id: id('c502'),
        name: 'Nhãn mẫu B',
        color: 'sky',
        archived: false,
        updatedAt: expect.any(String),
      },
    ]);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'name',
          'branchId',
          'filter',
          'filterVersion',
          'status',
          'version',
          'createdAt',
          'updatedAt',
        ].sort(),
      );
      expect(item).toMatchObject({
        status: 'active',
        filterVersion: item.id === id('c203') ? 2 : 1,
        version: 1,
      });
      expect(item.name).toContain('mẫu');
      expect(parseSegmentFilter(item.filterVersion, item.filter).ok).toBe(true);
      expect(read<SegmentDto>(`${segmentsPath}/${item.id}`)).toEqual(item);
      for (const tagId of [
        ...((item.filter.tagIdsAny ?? []) as string[]),
        ...((item.filter.tagIdsNone ?? []) as string[]),
      ])
        expect(tags.items.map((tag) => tag.id)).toContain(tagId);
    }
  });

  it('previews counts without writing and reconciles exclusions against shared reason codes', () => {
    const preview = read<SegmentPreviewDto>(`${segmentsPath}/preview`, 'POST', {
      channelAccountId: id('c301'),
      filterVersion: 1,
      filter: { stages: ['dormant'] },
    });
    expect(preview).toEqual({
      total: 128,
      includedAdded: 0,
      excludedRemoved: 0,
      remaining: 128,
      afterExclusions: 103,
      exclusions: [
        { reason: 'opted_out', count: 6 },
        { reason: 'open_conversation', count: 11 },
        { reason: 'recent_contact', count: 5 },
        { reason: 'no_thread', count: 3 },
      ],
      notEvaluated: ['frequency_cap'],
      sample: ['A', 'B', 'C'].map((letter) => ({
        id: expect.any(String),
        name: `Khách mẫu ${letter}`,
        phone: null,
      })),
    });
    expect(preview.exclusions.reduce((sum, item) => sum + item.count, 0)).toBe(
      preview.total - preview.afterExclusions,
    );
    for (const item of preview.exclusions) expect(SEGMENT_PREVIEW_REASONS).toContain(item.reason);
  });

  it('derives preview counts from the manual include and exclude lists of c203', () => {
    const segment = read<SegmentDto>(`${segmentsPath}/${id('c203')}`);
    const preview = read<SegmentPreviewDto>(`${segmentsPath}/preview`, 'POST', {
      channelAccountId: id('c301'),
      filterVersion: segment.filterVersion,
      filter: segment.filter,
    });
    expect(preview).toMatchObject({
      total: 128,
      includedAdded: 2,
      excludedRemoved: 1,
      remaining: 129,
      afterExclusions: 104,
    });
    expect(preview.total + preview.includedAdded - preview.excludedRemoved).toBe(preview.remaining);
    expect(preview.exclusions.reduce((sum, item) => sum + item.count, 0)).toBe(
      preview.remaining - preview.afterExclusions,
    );
  });

  it('returns schema-valid masked lookup items for the selected segment customers', () => {
    const body = read<{ items: Array<{ id: string; name: string; phone: string | null }> }>(
      '/api/customers/lookup',
      'POST',
    );
    expect(customerLookupSchema.parse(body)).toEqual(body);
    expect(body.items).toEqual([
      { id: id('c701'), name: 'Khách mẫu A', phone: '09xx xxx 001' },
      { id: id('c702'), name: 'Khách mẫu B', phone: '09xx xxx 002' },
      { id: id('c703'), name: 'Khách mẫu C', phone: '09xx xxx 003' },
    ]);
    for (const item of body.items)
      expect(customerLookupSchema.safeParse({ items: [item] }).success).toBe(true);
  });

  it('returns valid settings and the stricter unfriended limits', () => {
    const { unfriendedLimit, ...settings } = read<Record<string, unknown>>('/api/tenant/campaign');
    expect(settings).toEqual({ approvalRequired: true, ...rules });
    expect(campaignSettingsSchema.safeParse(settings).success).toBe(true);
    expect(unfriendedLimit).toEqual({ perHour: 5, perDay: 20 });
  });

  it('has one connected account per seeded branch matching the campaigns', () => {
    type Health = { id: string; branchId: string; branchName: string; displayName: string };
    const health = read<{ asOf: string; nextCursor: null; items: Health[] }>(
      '/api/channel-accounts/health?limit=30',
    );
    expect(health.asOf).toEqual(expect.any(String));
    expect(health.nextCursor).toBeNull();
    expect(health.items).toHaveLength(2);
    expect(new Set(health.items.map((item) => item.branchId)).size).toBe(2);
    for (const [index, item] of health.items.entries()) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'branchId',
          'branchName',
          'displayName',
          'sessionState',
          'statusReason',
          'statusChangedAt',
          'lastConnectedAt',
          'lastEventAt',
          'lastProbeAt',
          'drops24h',
          'unconfirmed',
        ].sort(),
      );
      expect(item).toMatchObject({
        id: id(`c30${index + 1}`),
        branchId: id(`d10${index + 1}`),
        branchName: `Spa Demo - Cơ sở ${index + 1}`,
        displayName: `Zalo mẫu ${index + 1}`,
        sessionState: 'connected',
        statusReason: null,
        drops24h: 0,
        unconfirmed: false,
        statusChangedAt: expect.any(String),
        lastConnectedAt: expect.any(String),
        lastEventAt: expect.any(String),
        lastProbeAt: expect.any(String),
      });
    }
    for (const item of read<{ items: CampaignDto[] }>(campaignsPath).items) {
      expect(health.items.find((account) => account.id === item.channelAccountId)?.branchId).toBe(
        item.branchId,
      );
    }
  });

  it('keeps full phone numbers out of every response', () => {
    const paths = [
      campaignsPath,
      `${campaignsPath}?status=running`,
      `${campaignsPath}?status=cancelled`,
      `${campaignsPath}?limit=30`,
      ...['c101', 'c102', 'c103', 'c104', 'c105', 'c106', 'c107', 'c108'].flatMap((suffix) => [
        `${campaignsPath}/${id(suffix)}`,
        `${campaignsPath}/${id(suffix)}/report`,
      ]),
      `${campaignPath}/history`,
      segmentsPath,
      `${segmentsPath}?status=active`,
      `${segmentsPath}?status=archived`,
      segmentPath,
      `${segmentsPath}/${id('c202')}`,
      '/api/tenant/campaign',
      '/api/channel-accounts/health',
      '/api/customer-tags',
      ...unknownPaths,
    ];
    for (const path of paths)
      expect(JSON.stringify(campaignFixture(path, 'GET'))).not.toMatch(PHONE);
    for (const [method, path] of [...writes, ['POST', `${segmentsPath}/preview`] as const]) {
      expect(JSON.stringify(campaignFixture(path, method))).not.toMatch(PHONE);
    }
  });

  it('registers the fixture patterns and handler in the screenshot runner', async () => {
    const runner = await readFile(
      new URL('../../../scripts/ui-shots/run.mjs', import.meta.url),
      'utf8',
    );
    expect(runner).toContain('CAMPAIGN_FIXTURE_PATTERNS');
    expect(runner).toContain('campaignFixture(');
    expect(runner).toContain('postDataJSON()');
  });
});
