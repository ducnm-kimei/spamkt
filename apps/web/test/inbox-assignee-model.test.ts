// S3-17h; US-INB-10; brainstorm §3.8: the error of an assignee write becomes one message key.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import { assigneeErrorKey } from '../lib/inbox/assignees';

const err = (status: number, code: string) =>
  new ApiError(status, null, 'r', code as ApiError['code']);

describe('assigneeErrorKey', () => {
  it.each([
    [err(422, 'ASSIGNEE_NOT_ELIGIBLE'), 'notEligible'],
    [err(409, 'ASSIGNEE_EXISTS'), 'exists'],
    [err(409, 'CUSTOMER_MERGED'), 'merged'],
    [err(404, 'NOT_FOUND'), 'changed'],
    [err(403, 'PERMISSION_DENIED'), 'forbidden'],
    [err(500, 'INTERNAL'), 'generic'],
    [new Error('network'), 'generic'],
  ])('%#: maps to %s', (error, key) => {
    expect(assigneeErrorKey(error)).toBe(key);
  });
});
