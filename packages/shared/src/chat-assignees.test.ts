// S3-06b: the assignee API contracts are strict (no extra field, closed kinds, uuids only).
import { describe, expect, it } from 'vitest';
import {
  addAssigneeBodySchema,
  ASSIGNEE_KINDS,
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
    expect(assigneeListSchema.parse({ items: [assignee] })).toEqual({ items: [assignee] });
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
    expect(assigneeListSchema.safeParse({ items: [], nextCursor: null }).success).toBe(false);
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
  });
});
