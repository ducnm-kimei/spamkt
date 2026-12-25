// S6-13c: pure helpers of the segment preview panel. The server computes every count.
import {
  type CampaignAudienceOptions,
  SEGMENT_PREVIEW_REASONS,
  type SegmentPreviewDto,
} from '@spamkt/shared';
import type { ChannelHealthRow } from '@/lib/channel/queries';

export interface AccountOption {
  id: string;
  label: string;
  branchName: string;
  state: ChannelHealthRow['sessionState'];
}

/** Accounts of the segment's branch; every account for a tenant-wide segment (`null`). */
export function accountOptions(
  rows: readonly ChannelHealthRow[],
  branchId: string | null,
): AccountOption[] {
  return rows
    .filter((r) => branchId === null || r.branchId === branchId)
    .map((r) => ({
      id: r.id,
      label: r.displayName ?? r.branchName,
      branchName: r.branchName,
      state: r.sessionState,
    }))
    .sort((a, b) => a.branchName.localeCompare(b.branchName) || a.label.localeCompare(b.label));
}

export type PreviewSource =
  { segmentId: string } | { filter: Record<string, unknown>; filterVersion?: 1 | 2 };

export type PreviewBody = (
  | { channelAccountId: string; segmentId: string }
  | { channelAccountId: string; filterVersion: 1 | 2; filter: Record<string, unknown> }
) & { audienceOptions?: CampaignAudienceOptions };

/** Exactly one of segmentId or (filterVersion + filter), as the server requires. */
export function previewBody(
  channelAccountId: string,
  source: PreviewSource,
  audienceOptions?: CampaignAudienceOptions,
): PreviewBody {
  const options = audienceOptions ? { audienceOptions } : {};
  return 'segmentId' in source
    ? { channelAccountId, segmentId: source.segmentId, ...options }
    : {
        channelAccountId,
        filterVersion: source.filterVersion ?? 1,
        filter: source.filter,
        ...options,
      };
}

export type ExclusionRow = SegmentPreviewDto['exclusions'][number];

/** Exclusions in the shared reason order, without zero counts. */
export function exclusionRows(dto: Pick<SegmentPreviewDto, 'exclusions'>): ExclusionRow[] {
  return SEGMENT_PREVIEW_REASONS.flatMap((reason) => {
    const count = dto.exclusions.find((e) => e.reason === reason)?.count ?? 0;
    return count > 0 ? [{ reason, count }] : [];
  });
}
