// S6-08d; Q-55 (a), CLAUDE.md invariants 1, 6, 8. Tenant campaign settings: a tenant may only
// tighten the platform bounds (campaignSettingsSchema). tenant.settings and plan rechecked in
// withTenant; a real change is audited with setting codes only, in the same transaction.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { effectiveOf, requireAny } from '../booking/booking-access.js';
import { lockTenantProfile } from '../tenant/tenant.repository.js';
import { requireCampaignEnabled } from './campaign-scope.js';
import { saveCampaignSettings } from './campaign.repository.js';
import { tenantCampaignSettings } from './segment-preview.repository.js';

type Actor = { tenantId: string; userId: string };
type Key = keyof shared.CampaignSettings;
const SETTING_CODES: Record<Key, string> = {
  sendWindowStart: 'campaign_send_window_start',
  sendWindowEnd: 'campaign_send_window_end',
  maxPerCustomer7d: 'campaign_max_per_customer_7d',
  autoPauseErrorPct: 'campaign_auto_pause_error_pct',
  approvalRequired: 'campaign_approval_required',
};
const invalid = () => new AppException(422, shared.CAMPAIGN_ERROR_CODES.CAMPAIGN_SETTINGS_INVALID);
const view = (s: shared.CampaignSettings) => ({
  ...s,
  unfriendedLimit: {
    perHour: shared.UNFRIENDED_LIMIT.perHour,
    perDay: shared.UNFRIENDED_LIMIT.perDay,
  },
});
const objectOf = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

@Injectable()
export class CampaignSettingsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  get(actor: Actor) {
    return withTenant(actor.tenantId, async (tx) => {
      requireAny(await effectiveOf(tx, actor.userId), ['tenant.settings']);
      await requireCampaignEnabled(tx);
      return view(shared.effectiveCampaignSettings(await tenantCampaignSettings(tx)));
    });
  }

  patch(actor: Actor, raw: unknown, context?: AuditContext) {
    return withTenant(actor.tenantId, async (tx) => {
      requireAny(await effectiveOf(tx, actor.userId), ['tenant.settings']);
      await requireCampaignEnabled(tx);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const row = await lockTenantProfile(tx, actor.tenantId);
      if (!row) throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
      const settings = objectOf(row.settings);
      const base = shared.effectiveCampaignSettings(settings.campaign);
      const change = shared.campaignSettingsSchema.safeParse(raw);
      if (!change.success) throw invalid();
      // Q-55 open: turning approval off loosens the default, so only `true` is accepted for now.
      if (change.data.approvalRequired === false) throw invalid();
      const merged: shared.CampaignSettings = { ...base, ...change.data };
      if (!shared.campaignSettingsSchema.safeParse(merged).success) throw invalid();
      const settingKeys = (Object.keys(SETTING_CODES) as Key[])
        .filter((k) => merged[k] !== base[k])
        .map((k) => SETTING_CODES[k]);
      if (settingKeys.length === 0) return view(base);
      await saveCampaignSettings(tx, actor.tenantId, settings, merged);
      await this.audit.record(tx, {
        action: 'tenant.settings_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: actor.tenantId,
        after: { settingKeys },
        ...(context === undefined ? {} : { context }),
      });
      return view(merged);
    });
  }
}
