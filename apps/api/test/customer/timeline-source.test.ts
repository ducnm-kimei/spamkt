// S3-13a (US-CUS-07; brainstorm §3.5): the pure core of the customer timeline, no database. The
// cursor keeps microseconds and rejects anything that is not a real instant, kind and id; the merge
// orders (at desc, kind desc, id desc) by bytes (COLLATE "C"); olderThan renders the three
// operators; paging three fake sources whose filters mirror olderThan in JS never skips or repeats
// an entry, even when many entries share one instant (same kind and across kinds).
// S3-13d (brainstorm §3.3, §3.10): the registry is complete: one source per TIMELINE_KINDS entry,
// none repeated, one OpenAPI class per source; a kind without a source fails (a pure sample).
import {
  type EffectivePermissions,
  TIMELINE_KINDS,
  type TimelineItem,
  type TimelineKind,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  TIMELINE_ITEM_DTOS,
  TIMELINE_SOURCES,
} from '../../src/modules/customer/timeline/sources.js';
import {
  decodeTimelineCursor,
  encodeTimelineCursor,
  mergeTimeline,
  olderThan,
  selectSources,
  type TimelineCursor,
  type TimelineEntry,
  type TimelineSource,
} from '../../src/modules/customer/timeline/timeline-source.js';

const ID = '019a0000-0000-7000-8000-00000000000a';
const AT = '2026-11-10T08:15:30.123456Z';
const b64 = (s: string) => Buffer.from(s).toString('base64url');

function entry(at: string, kind: TimelineKind, id: string): TimelineEntry {
  const item = {
    kind: 'customer_note',
    id,
    at: `${at.slice(0, 23)}Z`,
    author: { id: ID, name: 'A' },
    body: 'x',
  } as TimelineItem;
  return { at, kind, id, item };
}
const keyOf = (e: TimelineEntry) => `${e.at}|${e.kind}|${e.id}`;

describe('timeline cursor', () => {
  it('round-trips and keeps the six microsecond digits', () => {
    for (const c of [
      { at: AT, kind: 'customer_note', id: ID },
      { at: AT, kind: 'appointment', id: ID },
      { at: '2026-01-01T00:00:00.000001Z', kind: 'assignee', id: ID },
      { at: AT, kind: 'conversation_day', id: `${ID}:2026-11-10` },
    ] as TimelineCursor[]) {
      const encoded = encodeTimelineCursor(c);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeTimelineCursor(encoded)).toEqual(c);
    }
  });

  it('lowercases an upper-case id', () => {
    expect(decodeTimelineCursor(b64(`${AT}|customer_note|${ID.toUpperCase()}`))).toEqual({
      at: AT,
      kind: 'customer_note',
      id: ID,
    });
  });

  it.each([
    ['base64 garbage', '!!!not-base64!!!'],
    ['random bytes', b64('hello world')],
    ['empty', ''],
    ['February 31', b64(`2026-02-31T08:15:30.123456Z|customer_note|${ID}`)],
    ['hour 25', b64(`2026-11-10T25:15:30.123456Z|customer_note|${ID}`)],
    ['year 1999', b64(`1999-12-31T23:59:59.999999Z|customer_note|${ID}`)],
    ['milliseconds only', b64(`2026-11-10T08:15:30.123Z|customer_note|${ID}`)],
    ['unknown kind', b64(`${AT}|unknown_kind|${ID}`)],
    ['upper-case kind', b64(`${AT}|CUSTOMER_NOTE|${ID}`)],
    ['id not a uuid', b64(`${AT}|customer_note|not-a-uuid`)],
    ['id month 13', b64(`${AT}|conversation_day|${ID}:2026-13-01`)],
    ['id February 30', b64(`${AT}|conversation_day|${ID}:2026-02-30`)],
    ['extra part', b64(`${AT}|customer_note|${ID}|x`)],
    ['missing id', b64(`${AT}|customer_note|`)],
  ])('rejects %s', (_name, raw) => {
    expect(decodeTimelineCursor(raw)).toBeUndefined();
  });
});

describe('mergeTimeline', () => {
  const [i1, i2, i3] = [
    '019a0000-0000-7000-8000-000000000001',
    '019a0000-0000-7000-8000-000000000002',
    '019a0000-0000-7000-8000-000000000003',
  ];
  const T1 = '2026-11-10T08:00:00.000001Z';
  const T2 = '2026-11-10T08:00:00.000002Z';
  const lists = [
    [
      entry(T2, 'customer_note', i2),
      entry(T2, 'customer_note', i1),
      entry(T1, 'customer_note', i3),
    ],
    [entry(T2, 'assignee', i3), entry(T1, 'assignee', i1)],
    [entry(T2, 'merge', i1)],
  ];
  const ordered = [
    `${T2}|merge|${i1}`,
    `${T2}|customer_note|${i2}`,
    `${T2}|customer_note|${i1}`,
    `${T2}|assignee|${i3}`,
    `${T1}|customer_note|${i3}`,
    `${T1}|assignee|${i1}`,
  ];

  it('orders by at desc, kind desc, id desc', () => {
    const { entries, next } = mergeTimeline(lists, 10);
    expect(entries.map(keyOf)).toEqual(ordered);
    expect(next).toBeNull();
  });

  it('no next cursor when the total equals the limit', () => {
    expect(mergeTimeline(lists, 6).next).toBeNull();
  });

  it('cuts at limit; next is the key of the last entry of the page', () => {
    const { entries, next } = mergeTimeline(lists, 3);
    expect(entries.map(keyOf)).toEqual(ordered.slice(0, 3));
    expect(next).toEqual({ at: T2, kind: 'customer_note', id: i1 });
  });

  it('compares ids by bytes (COLLATE "C"), not by locale', () => {
    const [a, b] = [`${ID}:2026-11-09`, `${ID}:2026-11-10`];
    const { entries } = mergeTimeline(
      [[entry(T1, 'conversation_day', a)], [entry(T1, 'conversation_day', b)]],
      5,
    );
    expect(entries.map((e) => e.id)).toEqual([b, a]);
  });
});

describe('paging is stable when many entries share one instant', () => {
  const INSTANTS = [
    '2026-11-10T08:00:00.000000Z',
    '2026-11-10T08:00:00.000001Z',
    '2026-11-10T08:00:00.000500Z',
    '2026-11-10T09:30:00.123456Z',
  ];
  const kinds: TimelineKind[] = ['assignee', 'conversation_day', 'customer_note'];
  const all: TimelineEntry[] = [];
  for (let n = 0; n < 40; n += 1) {
    const kind = kinds[n % 3]!;
    const id = kind === 'conversation_day' ? `${uuidv7()}:2026-11-${10 + (n % 2)}` : uuidv7();
    all.push(entry(INSTANTS[n % INSTANTS.length]!, kind, id));
  }
  /** The JS mirror of olderThan (same semantics as the SQL). */
  const older = (c: TimelineCursor | undefined, kind: TimelineKind, e: TimelineEntry) =>
    c === undefined ||
    (kind < c.kind
      ? e.at <= c.at
      : kind > c.kind
        ? e.at < c.at
        : e.at < c.at || (e.at === c.at && e.id < c.id));
  const fetchOf = (kind: TimelineKind, c: TimelineCursor | undefined, limit: number) =>
    all
      .filter((e) => e.kind === kind && older(c, kind, e))
      .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
      .slice(0, limit);
  const expected = mergeTimeline([all], all.length).entries.map(keyOf);

  it.each([1, 7, 30])('pages of %i cover every entry once, in order', (limit) => {
    const seen: string[] = [];
    let cursor: TimelineCursor | undefined;
    for (let page = 0; page < 100; page += 1) {
      const lists = kinds.map((k) => fetchOf(k, cursor, limit + 1));
      const { entries, next } = mergeTimeline(lists, limit);
      expect(entries.length).toBeLessThanOrEqual(limit);
      seen.push(...entries.map(keyOf));
      if (next === null) break;
      cursor = decodeTimelineCursor(encodeTimelineCursor(next));
      expect(cursor).toEqual(next);
    }
    expect(expected).toHaveLength(40);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expected);
  });
});

describe('olderThan', () => {
  const dialect = new PgDialect();
  const render = (c: TimelineCursor | undefined, kind: TimelineKind) =>
    dialect.sqlToQuery(olderThan(c, kind, sql`n.created_at`, sql`n.id::text`));
  const c: TimelineCursor = { at: AT, kind: 'customer_note', id: ID };

  it('is true without a cursor', () => {
    expect(render(undefined, 'customer_note')).toEqual({ sql: 'true', params: [] });
  });

  it.each([
    ['a smaller kind: at <=', 'assignee', 'n.created_at <= $1::timestamptz', [AT]],
    ['a greater kind: at <', 'merge', 'n.created_at < $1::timestamptz', [AT]],
    [
      'the same kind: at <, or the same at and a smaller id',
      'customer_note',
      '(n.created_at < $1::timestamptz OR (n.created_at = $2::timestamptz AND n.id::text COLLATE "C" < $3 COLLATE "C"))',
      [AT, AT, ID],
    ],
  ] as const)('%s', (_name, kind, text, params) => {
    const q = render(c, kind);
    expect(q.sql).toBe(text);
    expect(q.params).toEqual(params);
  });
});

describe('selectSources', () => {
  const effective: EffectivePermissions = { isOwner: false, permissions: {} };
  const source = (kind: TimelineKind, visible: boolean): TimelineSource => ({
    kind,
    visible: () => visible,
    fetch: async () => [],
  });
  const note = source('customer_note', true);
  const hidden = source('internal_note', false);
  const merge = source('merge', true);

  it('never selects a source that is not visible', () => {
    expect(selectSources([note, hidden, merge], effective)).toEqual([note, merge]);
  });

  it('selects only the requested kinds', () => {
    expect(selectSources([note, hidden, merge], effective, ['customer_note'])).toEqual([note]);
    expect(selectSources([note, hidden, merge], effective, ['internal_note'])).toEqual([]);
  });
});

/** What keeps the registry from covering `kinds` exactly once (empty when complete). */
export function registryGaps(
  kinds: readonly string[],
  sourceKinds: readonly string[],
  dtoCount: number,
): string[] {
  const gaps: string[] = [];
  for (const kind of kinds) if (!sourceKinds.includes(kind)) gaps.push(`no source: ${kind}`);
  for (const kind of sourceKinds) if (!kinds.includes(kind)) gaps.push(`unknown kind: ${kind}`);
  if (new Set(sourceKinds).size !== sourceKinds.length) gaps.push('repeated source kind');
  if (dtoCount !== sourceKinds.length) gaps.push('dto count');
  return gaps;
}

describe('timeline source registry (S3-13d)', () => {
  const kinds = TIMELINE_SOURCES.map((s) => s.kind);

  it('has exactly one source per TIMELINE_KINDS entry and one DTO per source', () => {
    expect([...kinds].sort()).toEqual([...TIMELINE_KINDS]);
    expect(new Set(kinds).size).toBe(kinds.length);
    expect(TIMELINE_ITEM_DTOS.length).toBe(TIMELINE_SOURCES.length);
    expect(new Set(TIMELINE_ITEM_DTOS).size).toBe(TIMELINE_ITEM_DTOS.length);
    expect(registryGaps(TIMELINE_KINDS, kinds, TIMELINE_ITEM_DTOS.length)).toEqual([]);
  });

  it('fails on a kind without a source, a repeated or unknown source, a missing DTO', () => {
    const fake = ['a', 'b'];
    expect(registryGaps(fake, ['a', 'b'], 2)).toEqual([]);
    expect(registryGaps([...fake, 'appointment'], ['a', 'b'], 2)).toEqual([
      'no source: appointment',
    ]);
    expect(registryGaps(fake, ['a', 'b', 'b'], 3)).toEqual(['repeated source kind']);
    expect(registryGaps(fake, ['a', 'b', 'c'], 3)).toEqual(['unknown kind: c']);
    expect(registryGaps(fake, ['a', 'b'], 1)).toEqual(['dto count']);
  });
});
