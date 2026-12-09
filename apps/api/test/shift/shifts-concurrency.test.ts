// S5-05b: exercise the real tenant-wide branch_performers lock via concurrent HTTP requests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixture, sql, uuid, withTenant, json } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let templates: string[];
const path = (branch: string) => `/branches/${branch}/shifts`;
const user = () => f.actors.staff.userId;
const overlaps = () =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute(sql`
  SELECT a.id, b.id FROM shifts a JOIN shifts b ON a.tenant_id = b.tenant_id
    AND a.user_id = b.user_id AND a.id < b.id AND a.starts_at < b.ends_at AND a.ends_at > b.starts_at
  WHERE a.user_id = ${user()}::uuid`)
      ).rows,
  );
beforeAll(async () => {
  f = await fixture();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (${f.tenant}::uuid, ${f.other}::uuid, ${user()}::uuid)`,
    );
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, branch_id, user_id, role_id)
      SELECT ${uuid()}::uuid, tenant_id, ${f.other}::uuid, user_id, role_id FROM user_branch_roles
      WHERE user_id = ${user()}::uuid AND branch_id = ${f.branch}::uuid`);
  });
  templates = [];
  for (const branch of [f.branch, f.other]) {
    const r = await f.call('owner', 'POST', `/branches/${branch}/shift-templates`, {
      name: 'Race',
      segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
    });
    expect(r.status, r.text).toBe(201);
    templates.push(json(r.text).id as string);
  }
}, 60_000);
afterAll(async () => {
  await f?.close();
});

describe('shift roster concurrency', () => {
  it('serializes twenty same-person cross-branch writers without overlap or deadlock', async () => {
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const b = i % 2;
        return f.call(
          'owner',
          'PUT',
          `${path(b === 0 ? f.branch : f.other)}/${user()}/2026-11-23`,
          { version: 0, templateIds: [templates[b]] },
        );
      }),
    );
    expect(replies.some((r) => r.status === 200)).toBe(true);
    for (const r of replies) {
      expect([200, 409], r.text).toContain(r.status);
      if (r.status === 409)
        expect(['SHIFT_OVERLAP', 'VERSION_CONFLICT']).toContain(json(r.text).code);
    }
    expect(await overlaps()).toEqual([]);
  }, 60_000);

  it('serializes two copy-week requests and preserves the first copied row', async () => {
    const source = await f.call('owner', 'PUT', `${path(f.branch)}/${user()}/2026-12-07`, {
      version: 0,
      templateIds: [templates[0]],
    });
    expect(source.status, source.text).toBe(200);
    const copies = await Promise.all(
      Array.from({ length: 2 }, () =>
        f.call('owner', 'POST', `${path(f.branch)}/copy-week`, {
          sourceWeekStart: '2026-12-07',
          repeatWeeks: 1,
          userId: user(),
        }),
      ),
    );
    for (const r of copies) expect(r.status, r.text).toBe(200);
    expect(copies.map((r) => json(r.text).created).sort()).toEqual([0, 1]);
    const skipped = copies.find((r) => json(r.text).created === 0)!;
    expect(json(skipped.text).skipped).toEqual([
      { userId: user(), workDate: '2026-12-14', reason: 'already_has_shift' },
    ]);
    const read = () =>
      withTenant(
        f.tenant,
        async (tx) =>
          (
            await tx.execute(sql`
      SELECT id::text, starts_at::text, ends_at::text FROM shifts WHERE user_id = ${user()}::uuid AND work_date = '2026-12-14'`)
          ).rows,
      );
    const before = await read();
    expect(before).toHaveLength(1);
    await f.call('owner', 'POST', `${path(f.branch)}/copy-week`, {
      sourceWeekStart: '2026-12-07',
      repeatWeeks: 1,
      userId: user(),
    });
    expect(await read()).toEqual(before);
    expect(await overlaps()).toEqual([]);
  }, 60_000);
});
