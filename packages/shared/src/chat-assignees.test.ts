// S3-06b: the assignee API contracts are strict (no extra field, closed kinds, uuids only).
import { describe, expect, it } from 'vitest';
import {
  addAssigneeBodySchema,
  ASSIGNEE_CANDIDATES_MAX,
  ASSIGNEE_KINDS,
  assigneeCandidateListSchema,
  assigneeCandidatesQuerySchema,
  assigneeListSchema,
  assigneeSchema,
  CHAT_ASSIGN_ERROR_CODES,
  transferAssigneeBodySchema,
} from './chat-assignees.ts';
import * as barrel from './index.ts';

const id = '01900000-0000-7000-8000-000000000001';
const at = '2026-11-09T01:02:03.456Z';
const assignee = { userId: id, name: 'Lan', kind: 'sale', mode: 'manual', assignedAt: at } as const;

describe('assignee contracts (S3-06b)', () => {
  it('kinds and error codes', () => {
    expect([...ASSIGNEE_KINDS]).toEqual(['sale', 'technician', 'doctor']);
    expect(CHAT_ASSIGN_ERROR_CODES).toEqual({
      ASSIGNEE_NOT_ELIGIBLE: 'ASSIGNEE_NOT_ELIGIBLE',
      ASSIGNEE_EXISTS: 'ASSIGNEE_EXISTS',
    });
  });

  it('assignee and list: strict, closed kind and mode', () => {
    expect(assigneeSchema.parse(assignee)).toEqual(assignee);
    const listed = { items: [assignee], canAssign: false };
    expect(assigneeListSchema.parse(listed)).toEqual(listed);
    for (const bad of [
      { ...assignee, phone: '+84900000000' },
      { ...assignee, email: 'a@b.c' },
      { ...assignee, kind: 'manager' },
      { ...assignee, mode: 'self' },
      { ...assignee, userId: 'x' },
      { ...assignee, assignedAt: 'yesterday' },
    ]) {
      expect(assigneeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(
      assigneeListSchema.safeParse({ items: [], canAssign: true, nextCursor: null }).success,
    ).toBe(false);
  });

  // S3-17b (brainstorm §3.2): canAssign is a required display flag; candidates are id + name only.
  it('list requires the boolean canAssign', () => {
    expect(assigneeListSchema.parse({ items: [], canAssign: true })).toEqual({
      items: [],
      canAssign: true,
    });
    for (const bad of [
      { items: [] },
      { items: [], canAssign: 'yes' },
      { items: [], canAssign: 1 },
    ]) {
      expect(assigneeListSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('candidates query: optional q of 0..100 code points, nothing else', () => {
    expect(assigneeCandidatesQuerySchema.parse({})).toEqual({});
    expect(assigneeCandidatesQuerySchema.parse({ q: '' })).toEqual({ q: '' });
    expect(assigneeCandidatesQuerySchema.parse({ q: 'a'.repeat(100) }).q).toHaveLength(100);
    // 100 astral characters = 200 UTF-16 units: still 100 code points.
    expect(assigneeCandidatesQuerySchema.safeParse({ q: '😀'.repeat(100) }).success).toBe(true);
    for (const bad of [
      { q: 'a'.repeat(101) },
      { q: '😀'.repeat(101) },
      { foo: '1' },
      { q: 'Lan', limit: '5' },
      { q: ['a', 'b'] },
    ]) {
      expect(assigneeCandidatesQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('candidate list: strict id + name, at most ASSIGNEE_CANDIDATES_MAX', () => {
    expect(ASSIGNEE_CANDIDATES_MAX).toBe(20);
    const one = { userId: id, name: 'Lan' };
    expect(assigneeCandidateListSchema.parse({ items: [one] })).toEqual({ items: [one] });
    const full = { items: Array.from({ length: 20 }, () => one) };
    expect(assigneeCandidateListSchema.safeParse(full).success).toBe(true);
    for (const bad of [
      { items: Array.from({ length: 21 }, () => one) },
      { items: [{ ...one, phone: '+84900000000' }] },
      { items: [{ ...one, email: 'a@b.c' }] },
      { items: [{ ...one, name: '' }] },
      { items: [{ ...one, userId: 'x' }] },
      { items: [], nextCursor: null },
      {},
    ]) {
      expect(assigneeCandidateListSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('add body: userId uuid and a known kind, nothing else', () => {
    expect(addAssigneeBodySchema.parse({ userId: id, kind: 'technician' })).toEqual({
      userId: id,
      kind: 'technician',
    });
    for (const bad of [
      {},
      { userId: id },
      { kind: 'sale' },
      { userId: 'not-a-uuid', kind: 'sale' },
      { userId: id, kind: 'owner' },
      { userId: id, kind: 'sale', mode: 'auto' },
      { userId: id, kind: 'sale', assignedBy: id },
    ]) {
      expect(addAssigneeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('transfer body: toUserId only', () => {
    expect(transferAssigneeBodySchema.parse({ toUserId: id })).toEqual({ toUserId: id });
    for (const bad of [
      {},
      { toUserId: 'x' },
      { toUserId: id, kind: 'sale' },
      { toUserId: id, userId: id },
      { userId: id },
    ]) {
      expect(transferAssigneeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('is exported from the barrel', () => {
    expect(barrel.addAssigneeBodySchema).toBe(addAssigneeBodySchema);
    expect(barrel.CHAT_ASSIGN_ERROR_CODES).toBe(CHAT_ASSIGN_ERROR_CODES);
    expect(barrel.assigneeCandidatesQuerySchema).toBe(assigneeCandidatesQuerySchema);
    expect(barrel.assigneeCandidateListSchema).toBe(assigneeCandidateListSchema);
  });
});
