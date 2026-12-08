// S4-05d; US-BKG-02; permissions.md §7.2 item 3; CLAUDE.md invariants 1, 2, 8. booking.settings
// over the branch (403; a branch outside the scope: 404). One `version` guards the settings, the
// opening hours and the closures; PUT replaces all three in one transaction and audits ids and
// group codes only (never a closure reason or date). An unchanged PUT is not audited.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext, BRANCH_BOOKING_SETTING_FIELDS } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './booking-access.js';
import * as setupRepo from './branch-setup.repository.js';
import * as repo from './branch-settings.repository.js';

type Actor = { tenantId: string; userId: string };
type Code = (typeof BRANCH_BOOKING_SETTING_FIELDS)[number];
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const conflict = () => new AppException(409, C.VERSION_CONFLICT);
const SCALAR_CODES: [keyof repo.Scalars, Code][] = [
  ['minLeadMinutes', 'min_lead_minutes'],
  ['maxAdvanceDays', 'max_advance_days'],
  ['slotStepMinutes', 'slot_step_minutes'],
];
const sortedHours = (list: repo.Interval[]) =>
  JSON.stringify(
    [...list].sort(
      (a, b) =>
        a.weekday - b.weekday || (a.opensAt < b.opensAt ? -1 : a.opensAt > b.opensAt ? 1 : 0),
    ),
  );

@Injectable()
export class BranchSettingsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inBranch<T>(actor: Actor, branchId: string, fn: (tx: Tx) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) => {
      const p = await access.effectiveOf(tx, actor.userId);
      access.requireAny(p, ['booking.settings']);
      if (!(await access.branchCovered(tx, actor.userId, p, branchId, false)))
        throw scopedNotFound();
      return fn(tx);
    });
  }

  private async read(
    tx: Tx,
    branchId: string,
    lock: boolean,
  ): Promise<shared.BranchBookingSettings> {
    const row = await repo.findSettings(tx, branchId, lock);
    return shared.branchBookingSettingsSchema.parse({
      branchId,
      ...(row ?? { ...repo.DEFAULT_SCALARS, version: 0 }),
      openingHours: await repo.listHours(tx, branchId),
      closures: await repo.listClosures(tx, branchId),
    });
  }

  get(actor: Actor, branchId: string) {
    return this.inBranch(actor, branchId, (tx) => this.read(tx, branchId, false));
  }

  coverage(actor: Actor, branchId: string) {
    return this.inBranch(actor, branchId, async (tx) =>
      shared.shiftCoverageSchema.parse(await repo.shiftCoverage(tx, branchId)),
    );
  }

  checklist(actor: Actor, branchId: string) {
    return this.inBranch(actor, branchId, async (tx) =>
      shared.bookingSetupChecklistSchema.parse({
        branchId: branchId.toLowerCase(),
        items: shared.findBookingSetupGaps(await setupRepo.loadSetupInput(tx, branchId)),
      }),
    );
  }

  async put(actor: Actor, branchId: string, raw: unknown, c?: AuditContext) {
    const parsed = shared.branchBookingSettingsPutSchema.safeParse(raw);
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const b = parsed.data;
    const scalars = {
      minLeadMinutes: b.minLeadMinutes,
      maxAdvanceDays: b.maxAdvanceDays,
      slotStepMinutes: b.slotStepMinutes,
    };
    return this.inBranch(actor, branchId, async (tx) => {
      const first = b.version === 0;
      // version 0: insert (a concurrent first write wins: 409). Else lock the row, check version.
      const cur = first
        ? await repo.insertSettings(tx, branchId, {
            ...scalars,
            useShifts: b.useShifts ?? repo.DEFAULT_SCALARS.useShifts,
          })
        : await repo.findSettings(tx, branchId, true);
      if (cur === undefined || (!first && cur.version !== b.version)) throw conflict();
      const next: repo.Scalars = { ...scalars, useShifts: b.useShifts ?? cur.useShifts };
      const was = first ? undefined : await this.read(tx, branchId, false);
      const codes: Code[] = SCALAR_CODES.filter(([k]) => first || cur[k] !== next[k]).map(
        ([, code]) => code,
      );
      const hoursChanged = sortedHours(was?.openingHours ?? []) !== sortedHours(b.openingHours);
      const oldClosures = new Map((was?.closures ?? []).map((x) => [x.date, x.reason]));
      const newClosures = new Map(b.closures.map((x) => [x.date, x.reason]));
      const remove = [...oldClosures.keys()].filter((d) => !newClosures.has(d));
      const add = b.closures.filter((x) => !oldClosures.has(x.date));
      const reasons = b.closures.filter(
        (x) => oldClosures.has(x.date) && oldClosures.get(x.date) !== x.reason,
      );
      if (hoursChanged) codes.push('opening_hours');
      if (remove.length + add.length + reasons.length > 0) codes.push('closures');
      if (next.useShifts !== (first ? repo.DEFAULT_SCALARS.useShifts : cur.useShifts)) {
        codes.push('use_shifts');
      }
      if (codes.length === 0) return was!; // unchanged: no version bump, no audit
      try {
        if (!first) await repo.bumpSettings(tx, branchId, next);
        if (hoursChanged) await repo.replaceHours(tx, branchId, b.openingHours);
        await repo.applyClosures(tx, branchId, { remove, add, reasons });
      } catch (e) {
        if (repo.isOverlap(e)) throw new AppException(422, C.OPENING_HOURS_OVERLAP);
        throw e;
      }
      await this.audit.record(tx, {
        action: 'branch.booking_settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: branchId,
        after: { fieldCodes: codes, closuresAdded: add.length, closuresRemoved: remove.length },
        ...(c === undefined ? {} : { context: c }),
      });
      return this.read(tx, branchId, false);
    });
  }
}
