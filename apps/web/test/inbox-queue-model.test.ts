// S3-17g; US-INB-13, US-INB-10; brainstorm §3.7; invariants 2, 6: the pure rules of the queue
// first-reply hint and of the quick-reply picker.
import { describe, expect, it } from 'vitest';
import { inQueue, queueOutcome } from '../lib/inbox/assignees';
import { filterQuickReplies, groupQuickReplies } from '../lib/inbox/quick-replies';

const ME = '0190b2c0-0000-7000-8000-000000000001';
const OTHER = '0190b2c0-0000-7000-8000-000000000002';
const person = (userId: string, kind: 'sale' | 'technician' | 'doctor') => ({
  userId,
  name: 'X',
  kind,
  mode: 'auto' as const,
  assignedAt: '2026-11-12T03:00:00.000Z',
});

describe('inQueue', () => {
  it.each([
    ['empty', [], true],
    ['only a technician', [person(OTHER, 'technician')], true],
    ['only a doctor', [person(OTHER, 'doctor')], true],
    ['a sale', [person(OTHER, 'sale')], false],
    ['a sale and a technician', [person(OTHER, 'technician'), person(ME, 'sale')], false],
  ] as const)('%s', (_name, list, expected) => {
    expect(inQueue(list)).toBe(expected);
  });
});

describe('queueOutcome', () => {
  it.each([
    ['still waiting', [], [], null],
    ['I became the sale', [], [person(ME, 'sale')], 'won'],
    ['another became the sale', [], [person(OTHER, 'sale')], 'lost'],
    ['a technician came, no sale yet', [], [person(OTHER, 'technician')], null],
    ['there was a sale before', [person(OTHER, 'sale')], [person(ME, 'sale')], null],
  ] as const)('%s', (_name, before, after, expected) => {
    expect(queueOutcome(before, after, ME)).toBe(expected);
  });
});

const reply = (
  id: string,
  title: string,
  branchId: string | null,
  text = 't',
  branchName: string | null = null,
) => ({
  id,
  branchId,
  branchName,
  title,
  text,
  missing: [] as 'gio_hen'[],
  tooLong: false,
});

describe('filterQuickReplies', () => {
  const items = [reply('a', 'Chào khách mới', null), reply('b', 'Nhắc lịch hẹn', null)];
  it.each([
    ['chao', ['a']],
    ['CHÀO', ['a']],
    ['lich', ['b']],
    ['  ', ['a', 'b']],
    ['', ['a', 'b']],
    ['xyz', []],
  ])('query "%s"', (query, ids) => {
    expect(filterQuickReplies(items, query).map((i) => i.id)).toEqual(ids);
  });
});

describe('groupQuickReplies', () => {
  it('puts the whole spa first, then the conversation branch', () => {
    const groups = groupQuickReplies(
      [reply('b', 'B', 'br'), reply('a', 'A', null), reply('c', 'C', 'br')],
      'Cơ sở Q1',
    );
    expect(groups.map((g) => [g.branchName, g.items.map((i) => i.id)])).toEqual([
      [null, ['a']],
      ['Cơ sở Q1', ['b', 'c']],
    ]);
  });
  it('drops an empty group', () => {
    const groups = groupQuickReplies([reply('b', 'B', 'br')], 'Cơ sở Q1');
    expect(groups.map((g) => g.branchName)).toEqual(['Cơ sở Q1']);
  });
  it('S15-04c: one group per branch of the account list, by name; items keep the server order', () => {
    const groups = groupQuickReplies(
      [
        reply('a', 'A', null),
        reply('b', 'B', 'br1', 't', 'Cơ sở Q3'),
        reply('c', 'C', 'br2', 't', 'Cơ sở Q1'),
        reply('d', 'D', 'br1', 't', 'Cơ sở Q3'),
      ],
      'Cơ sở Q7',
    );
    expect(groups.map((g) => g.branchName)).toEqual([null, 'Cơ sở Q1', 'Cơ sở Q3']);
    expect(groups.map((g) => g.key)).toEqual(['all', 'br2', 'br1']);
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([['a'], ['c'], ['b', 'd']]);
  });
});
