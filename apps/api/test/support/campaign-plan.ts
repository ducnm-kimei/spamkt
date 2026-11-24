// TEST-ONLY (S6-07a): a plan (with or without the campaign feature) and a subscription for a tenant.
import { PLAN_FEATURE_CAMPAIGN } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { asOwnerTenant, insertSubscription } from './bare-tenant-fixture.js';

export async function giveCampaignPlan(tenantId: string, campaign = true): Promise<void> {
  const planId = uuidv7();
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO plans (id, code, name, max_branches, max_users, features)
       VALUES ($1, $2, 'Test plan', 10, 100, $3::text[])`,
      [
        planId,
        `t${planId.replaceAll('-', '').slice(-16)}`,
        campaign ? [PLAN_FEATURE_CAMPAIGN] : [],
      ],
    ),
  );
  await insertSubscription(tenantId, { planId, branchQuota: 10, userQuota: 100 });
}
