// S6-15a; permissions.md §7.6 item 3 and §8. Written by hand, independent of route metadata
// and permission-specs.ts. Customer opt-in/opt-out stays in the customer permission matrix.
import type { Permission } from '@spamkt/shared';

export interface CampaignRouteRow {
  readonly permission: Permission[];
  readonly needs: 'any';
  readonly kind: 'campaign' | 'segment' | 'settings';
}

const campaignRead: CampaignRouteRow = {
  permission: ['campaign.create', 'campaign.approve'],
  needs: 'any',
  kind: 'campaign',
};
const campaignCreate: CampaignRouteRow = {
  permission: ['campaign.create'],
  needs: 'any',
  kind: 'campaign',
};
const campaignApprove: CampaignRouteRow = {
  permission: ['campaign.approve'],
  needs: 'any',
  kind: 'campaign',
};
const segment: CampaignRouteRow = {
  permission: ['campaign.create'],
  needs: 'any',
  kind: 'segment',
};
const settings: CampaignRouteRow = {
  permission: ['tenant.settings'],
  needs: 'any',
  kind: 'settings',
};

export const CAMPAIGN_ROUTE_TABLE: Record<string, CampaignRouteRow> = {
  'GET /campaigns': campaignRead,
  'GET /campaigns/:id': campaignRead,
  'GET /campaigns/:id/report': campaignRead,
  'GET /campaigns/:id/recipients': campaignRead,
  'GET /campaigns/:id/replies': campaignRead,
  'GET /campaigns/:id/enrollments': campaignRead,
  'GET /campaigns/:id/history': campaignRead,
  'GET /campaigns/:id/image': campaignRead,
  'POST /campaigns/images': campaignCreate,
  'POST /campaigns/:id/pause': campaignRead,
  'POST /campaigns/:id/cancel': campaignRead,
  'POST /campaigns': campaignCreate,
  'POST /campaigns/eligibility-preview': campaignCreate,
  'PATCH /campaigns/:id': campaignCreate,
  'POST /campaigns/:id/submit': campaignCreate,
  'POST /campaigns/:id/approve': campaignApprove,
  'POST /campaigns/:id/reject': campaignApprove,
  'POST /campaigns/:id/schedule': campaignApprove,
  // The service additionally requires the person who paused it or campaign.approve in scope.
  'POST /campaigns/:id/resume': campaignRead,
  'GET /segments': segment,
  'POST /segments': segment,
  'POST /segments/preview': segment,
  'GET /segments/:id': segment,
  'PATCH /segments/:id': segment,
  'GET /tenant/campaign': settings,
  'PATCH /tenant/campaign': settings,
};

export const isCampaignRoute = ({ route }: { readonly route: string }): boolean =>
  /^\S+ \/(campaigns|segments|tenant\/campaign)(\/|$)/.test(route);

export function missingRows(
  rows: readonly { readonly route: string; readonly access?: string }[],
  table: Readonly<Record<string, unknown>> = CAMPAIGN_ROUTE_TABLE,
): string[] {
  return rows
    .filter(isCampaignRoute)
    .map((r) => r.route)
    .filter((r) => !(r in table))
    .sort();
}

export function staleRows(
  rows: readonly { readonly route: string }[],
  table: Readonly<Record<string, unknown>> = CAMPAIGN_ROUTE_TABLE,
): string[] {
  const mounted = new Set(rows.map((r) => r.route));
  return Object.keys(table)
    .filter((r) => !mounted.has(r))
    .sort();
}
