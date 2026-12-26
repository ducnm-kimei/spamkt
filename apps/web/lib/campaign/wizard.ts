// S6-13d: campaign creation wizard model. Pure; mirrors CampaignService.create and the
// transition rules, but the server still decides (400/409/422).
import {
  CAMPAIGN_AUDIENCE_DEFAULTS,
  CAMPAIGN_SETTINGS_DEFAULTS,
  type CampaignAudienceOptions,
  type CAMPAIGN_TEMPLATE_VARIABLES,
  type CampaignContinuousPatchBody,
  campaignCustomerName,
  isInSendWindow,
  localDateTimeToUtcMs,
  parseHm,
  renderCampaignTemplate,
  utcMsToLocal,
  validateCampaignTemplate,
} from '@spamkt/shared';
import type { Me } from '@/lib/auth/use-me';
import {
  continuousConfig,
  continuousFromConfig,
  emptyContinuous,
  endDateError,
  sameJson,
  stepDelay,
  triggerErrors,
  type CampaignKind,
  type ContinuousDraft,
  type ContinuousError,
  type EndDateError,
  type SavedContinuousConfig,
} from './continuous';
import type { Campaign } from './model';

export const WIZARD_STEPS = ['loai', 'doi-tuong', 'noi-dung', 'lich', 'xac-nhan'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const STEP_LABEL: Record<
  WizardStep,
  'type' | 'audience' | 'content' | 'schedule' | 'confirm'
> = {
  loai: 'type',
  'doi-tuong': 'audience',
  'noi-dung': 'content',
  lich: 'schedule',
  'xac-nhan': 'confirm',
};

/** Text inputs use strings; '' = unset. Broadcast drafts omit continuous. */
export interface WizardDraft {
  name: string;
  branchId: string;
  channelAccountId: string;
  segmentId: string;
  template: string;
  startDate: string;
  startTime: string;
  /** Broadcast only: unset keeps every protection. */
  audienceOptions?: CampaignAudienceOptions;
  /** Broadcast only (US-CMP-26): unset keeps the stored image, null removes it, a file replaces it. */
  image?: File | null;
  continuous?: ContinuousDraft;
}

export function emptyWizardDraft(branchId: string): WizardDraft {
  return {
    name: '',
    branchId,
    channelAccountId: '',
    segmentId: '',
    template: '',
    startDate: '',
    startTime: '',
  };
}

export function draftFromCampaign(
  c: Pick<
    Campaign,
    | 'name'
    | 'branchId'
    | 'channelAccountId'
    | 'segmentId'
    | 'template'
    | 'startsAt'
    | 'audienceOptions'
    | 'kind'
    | 'trigger'
    | 'endsAt'
  > & { steps?: unknown },
): WizardDraft {
  const draft: WizardDraft = {
    branchId: c.branchId,
    channelAccountId: c.channelAccountId,
    ...savedFields(c),
  };
  if (c.kind !== 'broadcast')
    draft.continuous = {
      ...emptyContinuous(c.kind),
      ...continuousFromConfig(
        { trigger: c.trigger, steps: c.steps, endsAt: c.endsAt ?? null },
        c.kind,
      ),
    };
  return draft;
}

export function campaignBranches(me: Pick<Me, 'permissions' | 'branches'>): Me['branches'] {
  const scope = me.permissions['campaign.create'];
  if (!scope) return [];
  if (scope.all) return me.branches;
  return me.branches.filter((branch) => scope.branchIds.includes(branch.id));
}

export type WizardAction =
  | { type: 'set'; patch: Partial<Omit<WizardDraft, 'branchId'>> }
  | { type: 'kind'; kind: CampaignKind }
  | { type: 'continuous'; patch: Partial<ContinuousDraft> }
  | { type: 'branch'; branchId: string }
  /** The image change that was just saved; a newer pick stays. */
  | { type: 'imageSaved'; image: File | null | undefined }
  | { type: 'reset'; draft: WizardDraft }
  /** Replace the editable fields with the server copy (after a 409); branch and account stay. */
  | { type: 'load'; saved: SavedCampaign };

export function wizardReducer(state: WizardDraft, action: WizardAction): WizardDraft {
  switch (action.type) {
    case 'set':
      return { ...state, ...action.patch };
    case 'kind': {
      if (action.kind === (state.continuous?.kind ?? 'broadcast')) return state;
      if (action.kind !== 'broadcast')
        return { ...state, continuous: emptyContinuous(action.kind) };
      const broadcast = { ...state };
      delete broadcast.continuous;
      return broadcast;
    }
    case 'continuous':
      return state.continuous
        ? { ...state, continuous: { ...state.continuous, ...action.patch } }
        : state;
    case 'branch':
      if (action.branchId === state.branchId) return state;
      return {
        ...state,
        branchId: action.branchId,
        channelAccountId: '',
        segmentId: '',
        ...(state.continuous ? { continuous: { ...state.continuous, serviceIds: [] } } : {}),
      };
    case 'reset':
      return action.draft;
    case 'imageSaved': {
      if (state.image !== action.image) return state;
      const kept = { ...state };
      delete kept.image;
      return kept;
    }
    case 'load': {
      // The server's image stays: a pick or removal made over the older copy is dropped.
      const kept = { ...state };
      delete kept.image;
      return {
        ...kept,
        ...savedFields(action.saved),
        ...(state.continuous && action.saved.config
          ? {
              continuous: {
                ...state.continuous,
                ...continuousFromConfig(action.saved.config, state.continuous.kind),
              },
            }
          : {}),
      };
    }
  }
}

export interface SendWindow {
  start: string;
  end: string;
}

export function sendWindowOf(
  s?: { sendWindowStart: string; sendWindowEnd: string } | null,
): SendWindow {
  const source = s ?? CAMPAIGN_SETTINGS_DEFAULTS;
  return { start: source.sendWindowStart, end: source.sendWindowEnd };
}

export type WizardError =
  | ContinuousError
  | EndDateError
  | 'stepDelay'
  | 'name'
  | 'branch'
  | 'account'
  | 'segment'
  | 'templateEmpty'
  | 'templateTooLong'
  | 'templateVariable'
  | 'templatePhone'
  | 'templateRenderedTooLong'
  | 'templateCharacter'
  | 'startMissing'
  | 'startPast'
  | 'startOutsideWindow';

export interface WizardContext {
  nowMs: number;
  window: SendWindow;
}

const TEMPLATE_ERROR = {
  TEMPLATE_EMPTY: 'templateEmpty',
  TEMPLATE_TOO_LONG: 'templateTooLong',
  TEMPLATE_VARIABLE_INVALID: 'templateVariable',
  TEMPLATE_CONTAINS_PHONE: 'templatePhone',
  TEMPLATE_RENDERED_TOO_LONG: 'templateRenderedTooLong',
  TEMPLATE_INVALID_CHARACTER: 'templateCharacter',
} as const satisfies Record<string, WizardError>;

export function stepErrors(step: WizardStep, d: WizardDraft, ctx: WizardContext): WizardError[] {
  switch (step) {
    case 'loai': {
      const errors: WizardError[] = [];
      const nameLength = [...d.name.trim()].length;
      if (nameLength < 1 || nameLength > 120) errors.push('name');
      if (d.branchId === '') errors.push('branch');
      if (d.channelAccountId === '') errors.push('account');
      if (d.continuous) errors.push(...triggerErrors(d.continuous));
      return errors;
    }
    case 'doi-tuong':
      if (d.continuous && d.continuous.triggerType !== 'segment_entry') return [];
      return d.segmentId === '' ? ['segment'] : [];
    case 'noi-dung': {
      const c = d.continuous;
      if (
        c?.kind === 'drip' &&
        (c.steps.length < 2 ||
          c.steps.length > 5 ||
          c.steps.some((s) => stepDelay(s.delayDays) === null))
      )
        return ['stepDelay'];
      const templates = c
        ? c.kind === 'drip'
          ? c.steps.map((s) => s.template)
          : [c.steps[0]?.template ?? '']
        : [d.template];
      for (const template of templates) {
        const result = validateCampaignTemplate(template);
        if (!result.ok) return [TEMPLATE_ERROR[result.code]];
      }
      return [];
    }
    case 'lich': {
      if (d.continuous) {
        const error = endDateError(d.continuous.endDate, ctx.nowMs);
        return error === null ? [] : [error];
      }
      const iso = d.startDate && d.startTime ? startsAtIso(d.startDate, d.startTime) : null;
      if (iso === null) return ['startMissing'];
      const ms = Date.parse(iso);
      if (ms <= ctx.nowMs) return ['startPast'];
      if (!isInSendWindow(ms, ctx.window.start, ctx.window.end)) return ['startOutsideWindow'];
      return [];
    }
    case 'xac-nhan':
      return [];
  }
}

export function firstInvalidStep(
  d: WizardDraft,
  ctx: WizardContext,
  upTo: WizardStep,
): WizardStep | null {
  const last = WIZARD_STEPS.indexOf(upTo);
  for (const step of WIZARD_STEPS.slice(0, last + 1)) {
    if (stepErrors(step, d, ctx).length > 0) return step;
  }
  return null;
}

function neighbour(
  step: WizardStep,
  active: readonly WizardStep[],
  direction: 1 | -1,
): WizardStep | null {
  for (
    let i = WIZARD_STEPS.indexOf(step) + direction;
    i >= 0 && i < WIZARD_STEPS.length;
    i += direction
  ) {
    const candidate = WIZARD_STEPS[i]!;
    if (active.includes(candidate)) return candidate;
  }
  return null;
}

export function nextStep(step: WizardStep, active: readonly WizardStep[]): WizardStep | null {
  return neighbour(step, active, 1);
}

export function prevStep(step: WizardStep, active: readonly WizardStep[]): WizardStep | null {
  return neighbour(step, active, -1);
}

export function insertVariable(
  text: string,
  start: number,
  end: number,
  variable: keyof typeof CAMPAIGN_TEMPLATE_VARIABLES,
): { text: string; caret: number } {
  const clamp = (n: number) => Math.min(Math.max(n, 0), text.length);
  let from = clamp(start);
  let to = clamp(end);
  if (from > to) [from, to] = [to, from];
  const token = `{${variable}}`;
  return { text: text.slice(0, from) + token + text.slice(to), caret: from + token.length };
}

export function previewMessage(
  template: string,
  vars: { customerName: string | null; branchName: string; linkLabel: string },
): string | null {
  if (!validateCampaignTemplate(template).ok) return null;
  const rendered = renderCampaignTemplate(template, {
    customerName: campaignCustomerName(vars.customerName, null),
    branchName: vars.branchName,
    bookingLink: vars.linkLabel,
  });
  return rendered.ok ? rendered.text : null;
}

const toHm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export function timeOptions(w: SendWindow, stepMin = 30): string[] {
  const start = parseHm(w.start);
  const end = parseHm(w.end);
  const options: string[] = [];
  for (let m = Math.ceil(start / stepMin) * stepMin; m < end; m += stepMin) options.push(toHm(m));
  return options;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function startsAtIso(date: string, time: string): string | null {
  if (!DATE_RE.test(date) || !TIME_RE.test(time)) return null;
  try {
    return new Date(localDateTimeToUtcMs(date, parseHm(time))).toISOString();
  } catch {
    return null;
  }
}

export function localToday(nowMs: number): string {
  return utcMsToLocal(nowMs).date;
}

/**
 * Start time to save with a draft: null when date and time are both empty, undefined when what
 * was typed is not valid yet (past, outside the window, date without time) so the save leaves
 * the stored start time as it is.
 */
export function draftStartsAt(d: WizardDraft, ctx: WizardContext): string | null | undefined {
  if (d.startDate === '' && d.startTime === '') return null;
  if (stepErrors('lich', d, ctx).length > 0) return undefined;
  return startsAtIso(d.startDate, d.startTime) ?? undefined;
}

export function canSaveDraft(d: WizardDraft, ctx: WizardContext): boolean {
  const steps: WizardStep[] = ['loai', 'doi-tuong', 'noi-dung'];
  if (d.continuous) steps.push('lich');
  return steps.every((step) => stepErrors(step, d, ctx).length === 0);
}

export interface SavedCampaign {
  id: string;
  version: number;
  name: string;
  segmentId: string;
  template: string;
  startsAt: string | null;
  audienceOptions?: CampaignAudienceOptions;
  config?: SavedContinuousConfig;
  hasImage?: boolean;
}

type CampaignFormFields = Pick<SavedCampaign, 'name' | 'startsAt' | 'audienceOptions'> & {
  segmentId: string | null;
  template: string | null;
};

export function savedFromCampaign(
  c: Pick<SavedCampaign, 'id' | 'version'> &
    CampaignFormFields & {
      trigger?: unknown;
      steps?: unknown;
      endsAt?: string | null;
      image?: unknown;
    },
): SavedCampaign {
  return {
    id: c.id,
    version: c.version,
    name: c.name,
    segmentId: c.segmentId ?? '',
    template: c.template ?? '',
    startsAt: c.startsAt,
    ...(c.image != null ? { hasImage: true } : {}),
    ...(c.audienceOptions ? { audienceOptions: c.audienceOptions } : {}),
    ...(c.trigger != null
      ? { config: { trigger: c.trigger, steps: c.steps, endsAt: c.endsAt ?? null } }
      : {}),
  };
}

/** Draft fields of a saved campaign; the start time in Asia/Ho_Chi_Minh. */
export function savedFields(
  saved: CampaignFormFields,
): Pick<
  WizardDraft,
  'name' | 'segmentId' | 'template' | 'startDate' | 'startTime' | 'audienceOptions'
> {
  const ms = saved.startsAt === null ? Number.NaN : Date.parse(saved.startsAt);
  let startDate = '';
  let startTime = '';
  if (!Number.isNaN(ms)) {
    const local = utcMsToLocal(ms);
    startDate = local.date;
    startTime = toHm(local.minutes);
  }
  return {
    name: saved.name,
    segmentId: saved.segmentId ?? '',
    template: saved.template ?? '',
    startDate,
    startTime,
    ...(saved.audienceOptions ? { audienceOptions: saved.audienceOptions } : {}),
  };
}

export const audienceOptionsOf = (d: { audienceOptions?: CampaignAudienceOptions | undefined }) =>
  d.audienceOptions ?? CAMPAIGN_AUDIENCE_DEFAULTS;

const AUDIENCE_KEYS = [
  'messageFirst',
  'includeOpenConversations',
  'includeRecentContacts',
  'lookupUnknown',
] as const satisfies readonly (keyof CampaignAudienceOptions)[];
/** The choices switched on, in display order. */
export const chosenAudienceOptions = (o: CampaignAudienceOptions) =>
  AUDIENCE_KEYS.filter((key) => o[key]);

/** What a save must do with the image: upload this file, remove the stored one, or nothing. */
export function imageChange(d: WizardDraft, saved: SavedCampaign | null): File | null | undefined {
  if (d.continuous) return undefined;
  if (d.image) return d.image;
  return d.image === null && saved?.hasImage ? null : undefined;
}

export function createBody(
  d: WizardDraft,
  startsAt: string | null | undefined,
  imageId?: string | null,
) {
  return {
    name: d.name.trim(),
    branchId: d.branchId,
    channelAccountId: d.channelAccountId,
    segmentId: d.segmentId,
    template: d.template,
    // Nothing is stored yet, so a not-yet-valid start time creates the draft without one.
    startsAt: startsAt ?? null,
    kind: 'broadcast' as const,
    ...(imageId ? { imageId } : {}),
    ...(d.audienceOptions ? { audienceOptions: d.audienceOptions } : {}),
  };
}

const sameInstant = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : Date.parse(a) === Date.parse(b);

export function patchBody(
  saved: SavedCampaign,
  d: WizardDraft,
  startsAt: string | null | undefined,
  imageId?: string | null,
): {
  version: number;
  imageId?: string | null;
  name?: string;
  segmentId?: string;
  template?: string;
  startsAt?: string | null;
  audienceOptions?: CampaignAudienceOptions;
} | null {
  const body: NonNullable<ReturnType<typeof patchBody>> = { version: saved.version };
  const name = d.name.trim();
  if (name !== saved.name.trim()) body.name = name;
  if (d.segmentId !== saved.segmentId) body.segmentId = d.segmentId;
  if (d.template !== saved.template) body.template = d.template;
  if (startsAt !== undefined && !sameInstant(saved.startsAt, startsAt)) body.startsAt = startsAt;
  if (imageId !== undefined) body.imageId = imageId;
  const options = audienceOptionsOf(d);
  if (AUDIENCE_KEYS.some((key) => options[key] !== audienceOptionsOf(saved)[key]))
    body.audienceOptions = options;
  return Object.keys(body).length === 1 ? null : body;
}

export function createCampaignBody(
  d: WizardDraft,
  startsAt: string | null | undefined,
  imageId?: string | null,
) {
  if (!d.continuous) return createBody(d, startsAt, imageId);
  const config = continuousConfig(d.continuous);
  if (config === null) throw new Error('Invalid continuous campaign draft');
  return {
    name: d.name.trim(),
    branchId: d.branchId,
    channelAccountId: d.channelAccountId,
    kind: d.continuous.kind,
    ...(d.segmentId ? { segmentId: d.segmentId } : {}),
    ...config,
  };
}

export function patchCampaignBody(
  saved: SavedCampaign,
  d: WizardDraft,
  startsAt: string | null | undefined,
  imageId?: string | null,
): ReturnType<typeof patchBody> | CampaignContinuousPatchBody {
  if (!d.continuous) return patchBody(saved, d, startsAt, imageId);
  const config = continuousConfig(d.continuous);
  if (config === null) throw new Error('Invalid continuous campaign draft');
  const body: CampaignContinuousPatchBody = { version: saved.version };
  const name = d.name.trim();
  if (name !== saved.name.trim()) body.name = name;
  if (d.segmentId !== saved.segmentId) body.segmentId = d.segmentId || null;
  if (!sameJson(config.trigger, saved.config?.trigger)) body.trigger = config.trigger;
  if (!sameJson(config.steps, saved.config?.steps)) body.steps = config.steps;
  const savedEnd = saved.config?.endsAt;
  const ms = savedEnd ? Date.parse(savedEnd) : Number.NaN;
  if (!Number.isFinite(ms) || utcMsToLocal(ms).date !== d.continuous.endDate)
    body.endsAt = config.endsAt;
  return Object.keys(body).length === 1 ? null : body;
}

export function confirmMode(
  me: Pick<Me, 'permissions'>,
  settings: { approvalRequired: boolean } | null,
  branchId: string,
): 'schedule' | 'submit' {
  const scope = me.permissions['campaign.approve'];
  if (scope?.all) return 'schedule';
  // Unknown settings: submit for approval, the safe choice.
  if (settings && settings.approvalRequired === false && scope?.branchIds.includes(branchId))
    return 'schedule';
  return 'submit';
}
