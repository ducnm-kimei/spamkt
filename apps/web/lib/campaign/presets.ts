// S17-01: fixed care templates. Pure; a template only prefills the wizard draft, so the user can
// still change every field and the server validates and guards the send as for any campaign.
import {
  addDaysToDate,
  emptyContinuous,
  endDateBounds,
  type ContinuousDraft,
  type StepDraft,
} from './continuous';
import { emptyWizardDraft, type WizardDraft } from './wizard';

export const CAMPAIGN_PRESET_KEYS = [
  'promo',
  'thankYou',
  'birthday',
  'welcome',
  'winBack',
] as const;
export type CampaignPresetKey = (typeof CAMPAIGN_PRESET_KEYS)[number];

interface Preset {
  name: string;
  /** Broadcast presets are one-off; the rest run until the end date. */
  continuous?: Partial<ContinuousDraft> & Pick<ContinuousDraft, 'kind'>;
  steps?: StepDraft[];
  template?: string;
}

export const CAMPAIGN_PRESETS: Readonly<Record<CampaignPresetKey, Preset>> = {
  promo: {
    name: 'Ưu đãi dành cho khách thân thiết',
    template:
      'Chào {ten_khach}, {co_so} có ưu đãi dành riêng cho chị trong thời gian này. Chị đặt lịch tại {link_dat_lich} để được giữ chỗ nhé.',
  },
  thankYou: {
    name: 'Cảm ơn sau dịch vụ',
    continuous: {
      kind: 'event',
      triggerType: 'appointment_completed',
      serviceMode: 'all',
      delayValue: '1',
      delayUnit: 'day',
    },
    steps: [
      {
        delayDays: '0',
        template:
          'Chào {ten_khach}, cảm ơn chị đã trải nghiệm dịch vụ tại {co_so}. Chị thấy thế nào sau buổi làm? Chị cứ nhắn lại để spa hỗ trợ thêm nhé.',
      },
    ],
  },
  birthday: {
    name: 'Chúc mừng sinh nhật',
    continuous: { kind: 'event', triggerType: 'birthday' },
    steps: [
      {
        delayDays: '0',
        template:
          'Chúc mừng sinh nhật {ten_khach}! {co_so} chúc chị một ngày thật vui. Chị đặt lịch tại {link_dat_lich} để spa chăm sóc chị nhé.',
      },
    ],
  },
  welcome: {
    name: 'Chào khách mới',
    continuous: {
      kind: 'drip',
      triggerType: 'new_customer',
      delayValue: '1',
      delayUnit: 'hour',
    },
    steps: [
      {
        delayDays: '0',
        template:
          'Chào {ten_khach}, cảm ơn chị đã kết nối với {co_so}. Spa luôn sẵn sàng tư vấn cho chị khi chị cần.',
      },
      {
        delayDays: '3',
        template:
          'Chào {ten_khach}, chị muốn trải nghiệm dịch vụ nào tại {co_so}? Chị đặt lịch tại {link_dat_lich} nhé.',
      },
    ],
  },
  winBack: {
    name: 'Mời quay lại sau 60 ngày',
    continuous: { kind: 'reactivation', triggerType: 'reactivation', inactiveDays: '60' },
    steps: [
      {
        delayDays: '0',
        template:
          'Chào {ten_khach}, đã lâu {co_so} chưa được gặp chị. Chị đặt lịch tại {link_dat_lich} để spa chăm sóc chị nhé.',
      },
    ],
  },
};

export function draftFromPreset(
  key: CampaignPresetKey,
  branchId: string,
  nowMs: number,
): WizardDraft {
  const preset = CAMPAIGN_PRESETS[key];
  const base = emptyWizardDraft(branchId);
  if (!preset.continuous) return { ...base, name: preset.name, template: preset.template ?? '' };
  const continuous: ContinuousDraft = {
    ...emptyContinuous(preset.continuous.kind),
    ...preset.continuous,
    endDate: addDaysToDate(endDateBounds(nowMs).min, 88),
  };
  if (preset.steps) continuous.steps = preset.steps.map((s) => ({ ...s }));
  return { ...base, name: preset.name, continuous };
}

/** Ready-made audiences for a one-off send: filters the segment API already accepts. */
export const AUDIENCE_PRESETS = [
  { key: 'all', name: 'Tất cả khách', filter: {} },
  { key: 'vip', name: 'Khách VIP', filter: { tiers: ['vip'] } },
  { key: 'loyal', name: 'Khách thân thiết', filter: { tiers: ['loyal'] } },
] as const;
export type AudiencePresetKey = (typeof AUDIENCE_PRESETS)[number]['key'];

/** The saved segment that stands for a ready-made audience in this branch, if any. */
export function findAudienceSegment<
  T extends { id: string; name: string; branchId: string | null },
>(items: readonly T[], name: string, branchId: string): T | undefined {
  return items.find((s) => s.name === name && s.branchId === branchId);
}
