// S6-13d: campaign creation wizard model. Pure; mirrors CampaignService.create and the
// transition rules, but the server still decides (400/409/422).
import {
  CAMPAIGN_SETTINGS_DEFAULTS,
  type CAMPAIGN_TEMPLATE_VARIABLES,
  campaignCustomerName,
  isInSendWindow,
  localDateTimeToUtcMs,
  parseHm,
  renderCampaignTemplate,
  utcMsToLocal,
  validateCampaignTemplate,
} from '@spamkt/shared';
import type { Me } from '@/lib/auth/use-me';
import type { Campaign } from './model';

export const WIZARD_STEPS = [
  'loai',
  'doi-tuong',
  'noi-dung',
  'lich',
  'hang-rao',
  'xac-nhan',
] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const STEP_LABEL: Record<
  WizardStep,
  'type' | 'audience' | 'content' | 'schedule' | 'guardrails' | 'confirm'
> = {
  loai: 'type',
  'doi-tuong': 'audience',
  'noi-dung': 'content',
  lich: 'schedule',
  'hang-rao': 'guardrails',
  'xac-nhan': 'confirm',
};

/** Every field is a string; '' = unset. */
export interface WizardDraft {
  name: string;
  branchId: string;
  channelAccountId: string;
  segmentId: string;
  template: string;
  startDate: string;
  startTime: string;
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
    'name' | 'branchId' | 'channelAccountId' | 'segmentId' | 'template' | 'startsAt'
  >,
): WizardDraft {
  return { branchId: c.branchId, channelAccountId: c.channelAccountId, ...savedFields(c) };
}

export function campaignBranches(me: Pick<Me, 'permissions' | 'branches'>): Me['branches'] {
  const scope = me.permissions['campaign.create'];
  if (!scope) return [];
  if (scope.all) return me.branches;
  return me.branches.filter((branch) => scope.branchIds.includes(branch.id));
}

export type WizardAction =
  | { type: 'set'; patch: Partial<Omit<WizardDraft, 'branchId'>> }
  | { type: 'branch'; branchId: string }
  | { type: 'reset'; draft: WizardDraft }
  /** Replace the editable fields with the server copy (after a 409); branch and account stay. */
  | { type: 'load'; saved: SavedCampaign };

export function wizardReducer(state: WizardDraft, action: WizardAction): WizardDraft {
  switch (action.type) {
    case 'set':
      return { ...state, ...action.patch };
    case 'branch':
      if (action.branchId === state.branchId) return state;
      return { ...state, branchId: action.branchId, channelAccountId: '', segmentId: '' };
    case 'reset':
      return action.draft;
    case 'load':
      return { ...state, ...savedFields(action.saved) };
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
      return errors;
    }
    case 'doi-tuong':
      return d.segmentId === '' ? ['segment'] : [];
    case 'noi-dung': {
      const result = validateCampaignTemplate(d.template);
      return result.ok ? [] : [TEMPLATE_ERROR[result.code]];
    }
    case 'lich': {
      const iso = d.startDate && d.startTime ? startsAtIso(d.startDate, d.startTime) : null;
      if (iso === null) return ['startMissing'];
      const ms = Date.parse(iso);
      if (ms <= ctx.nowMs) return ['startPast'];
      if (!isInSendWindow(ms, ctx.window.start, ctx.window.end)) return ['startOutsideWindow'];
      return [];
    }
    case 'hang-rao':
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
  return (['loai', 'doi-tuong', 'noi-dung'] as const).every(
    (step) => stepErrors(step, d, ctx).length === 0,
  );
}

export interface SavedCampaign {
  id: string;
  version: number;
  name: string;
  segmentId: string;
  template: string;
  startsAt: string | null;
}

type CampaignFormFields = Pick<SavedCampaign, 'name' | 'startsAt'> & {
  segmentId: string | null;
  template: string | null;
};

export function savedFromCampaign(
  c: Pick<SavedCampaign, 'id' | 'version'> & CampaignFormFields,
): SavedCampaign {
  return {
    id: c.id,
    version: c.version,
    name: c.name,
    segmentId: c.segmentId ?? '',
    template: c.template ?? '',
    startsAt: c.startsAt,
  };
}

/** Draft fields of a saved campaign; the start time in Asia/Ho_Chi_Minh. */
export function savedFields(
  saved: CampaignFormFields,
): Pick<WizardDraft, 'name' | 'segmentId' | 'template' | 'startDate' | 'startTime'> {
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
  };
}

export function createBody(d: WizardDraft, startsAt: string | null | undefined) {
  return {
    name: d.name.trim(),
    branchId: d.branchId,
    channelAccountId: d.channelAccountId,
    segmentId: d.segmentId,
    template: d.template,
    // Nothing is stored yet, so a not-yet-valid start time creates the draft without one.
    startsAt: startsAt ?? null,
    kind: 'broadcast' as const,
  };
}

const sameInstant = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : Date.parse(a) === Date.parse(b);

export function patchBody(
  saved: SavedCampaign,
  d: WizardDraft,
  startsAt: string | null | undefined,
): {
  version: number;
  name?: string;
  segmentId?: string;
  template?: string;
  startsAt?: string | null;
} | null {
  const body: NonNullable<ReturnType<typeof patchBody>> = { version: saved.version };
  const name = d.name.trim();
  if (name !== saved.name.trim()) body.name = name;
  if (d.segmentId !== saved.segmentId) body.segmentId = d.segmentId;
  if (d.template !== saved.template) body.template = d.template;
  if (startsAt !== undefined && !sameInstant(saved.startsAt, startsAt)) body.startsAt = startsAt;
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
