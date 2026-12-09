// S4-06a; erd §14 decisions 34/36/39. Read-only; every query uses the caller's tenant tx.
// Callers resolve authorization before entering here. Phase b reuses this loader under locks.
import { type SQL, sql } from 'drizzle-orm';
import {
  API_ERROR_CODES,
  BOOKING_CONFIG_ERROR_CODES as C,
  OCCUPYING_STATUSES,
  localDayUtcRange,
  type AvailabilityInput,
} from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { isUuid } from './booking-access.js';
import { DEFAULT_SCALARS } from './branch-settings.repository.js';

export interface AvailabilityParams {
  branchId: string;
  serviceId: string;
  date: string;
  preferredPerformerId?: string;
  excludeAppointmentId?: string;
}
const rowsOf = async <T>(tx: Tx, query: SQL) =>
  (await tx.execute<T & Record<string, unknown>>(query)).rows;
const TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** Active performers of the branch who may do the service; the caller has validated both ids. */
export function loadEligiblePerformers(
  tx: Tx,
  branchId: string,
  serviceId: string,
  requiresDoctor: boolean,
) {
  return rowsOf<AvailabilityInput['performers'][number]>(
    tx,
    sql`SELECT
    p.user_id::text AS "userId", p.is_doctor AS "isDoctor"
    FROM branch_performers p JOIN users u ON u.id = p.user_id
    WHERE p.branch_id = ${branchId}::uuid AND p.status = 'active' AND u.status = 'active'
      AND (NOT ${requiresDoctor}::boolean OR p.is_doctor)
      AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.user_id = p.user_id
        AND (r.branch_id = p.branch_id OR r.branch_id IS NULL))
      AND EXISTS (SELECT 1 FROM staff_skills k WHERE k.branch_id = p.branch_id
        AND k.user_id = p.user_id AND k.service_id = ${serviceId}::uuid)
    ORDER BY p.user_id`,
  );
}

/** Six queries, nine when the branch uses shifts; independent of candidate count. DB clock sampled once per load, never Node time. */
// After lockFrame, shifts/leave share branch_performers locks with shift.repository.ts:lockPerformers; no new lock needed.
// Weekly rows are read after the same performer locks.
export async function loadAvailabilityInput(
  tx: Tx,
  params: AvailabilityParams,
): Promise<AvailabilityInput> {
  const { branchId, serviceId, date } = params;
  let dayRange: [number, number];
  try {
    dayRange = localDayUtcRange(date, TIME_ZONE);
  } catch (error) {
    if (error instanceof RangeError) throw new AppException(422, API_ERROR_CODES.BAD_REQUEST);
    throw error;
  }
  // PostgreSQL emits canonical lowercase UUID text; preserve invalid-id behavior unchanged.
  const canonicalUuid = (id: string) => (isUuid(id.trim()) ? id.trim().toLowerCase() : id);
  const normalized = {
    ...params,
    ...(params.preferredPerformerId === undefined
      ? {}
      : {
          preferredPerformerId: canonicalUuid(params.preferredPerformerId),
        }),
    ...(params.excludeAppointmentId === undefined
      ? {}
      : {
          excludeAppointmentId: canonicalUuid(params.excludeAppointmentId),
        }),
  };
  if (!isUuid(branchId)) throw scopedNotFound();
  const config = (
    await rowsOf<{
      now: number;
      minLeadMinutes: number;
      maxAdvanceDays: number;
      slotStepMinutes: number;
      useShifts: boolean;
      openingHours: AvailabilityInput['openingHours'];
      closureDates: string[];
    }>(
      tx,
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS "now",
      coalesce(s.min_lead_minutes, ${DEFAULT_SCALARS.minLeadMinutes}) AS "minLeadMinutes",
      coalesce(s.max_advance_days, ${DEFAULT_SCALARS.maxAdvanceDays}) AS "maxAdvanceDays",
      coalesce(s.slot_step_minutes, ${DEFAULT_SCALARS.slotStepMinutes}) AS "slotStepMinutes",
      coalesce(s.use_shifts, false) AS "useShifts",
      coalesce((SELECT jsonb_agg(jsonb_build_object('weekday', h.weekday,
        'opensAt', to_char(h.opens_at, 'HH24:MI'), 'closesAt', to_char(h.closes_at, 'HH24:MI'))
        ORDER BY h.weekday, h.opens_at) FROM branch_opening_hours h
        WHERE h.branch_id = b.id), '[]'::jsonb) AS "openingHours",
      coalesce((SELECT jsonb_agg(to_char(c.closed_on, 'YYYY-MM-DD')) FROM branch_closures c
        WHERE c.branch_id = b.id AND c.closed_on = ${date}::date), '[]'::jsonb) AS "closureDates"
      FROM branches b LEFT JOIN branch_booking_settings s ON s.branch_id = b.id
      WHERE b.id = ${branchId}::uuid AND b.status = 'active'`,
    )
  )[0];
  if (!config) throw scopedNotFound();
  const { useShifts, ...cfg } = config;
  if (!isUuid(serviceId)) throw new AppException(422, C.SERVICE_NOT_FOUND);
  const service = (
    await rowsOf<AvailabilityInput['service']>(
      tx,
      sql`SELECT
      coalesce(bs.duration_minutes, s.duration_minutes) AS "durationMinutes",
      coalesce(bs.cleanup_minutes, s.cleanup_minutes) AS "cleanupMinutes",
      s.requires_doctor AS "requiresDoctor", s.resource_kind AS "resourceKind"
      FROM branch_services bs JOIN services s ON s.id = bs.service_id
      WHERE bs.branch_id = ${branchId}::uuid AND bs.service_id = ${serviceId}::uuid
        AND bs.enabled AND s.status = 'active'`,
    )
  )[0];
  if (!service) throw new AppException(422, C.SERVICE_NOT_FOUND);
  const resources =
    service.resourceKind === null
      ? []
      : await rowsOf<AvailabilityInput['resources'][number]>(
          tx,
          sql`SELECT
    id::text AS id, kind, capacity FROM resources WHERE branch_id = ${branchId}::uuid
    AND status = 'active' AND kind = ${service.resourceKind} ORDER BY id`,
        );
  const empty = (performers: AvailabilityInput['performers']): AvailabilityInput => ({
    ...normalized,
    ...cfg,
    timeZone: TIME_ZONE,
    service,
    resources,
    performers,
    appointments: [],
    holds: [],
  });
  if (service.resourceKind !== null && resources.length === 0) return empty([]);
  const performers = await loadEligiblePerformers(tx, branchId, serviceId, service.requiresDoctor);
  if (performers.length === 0) return empty(performers);
  const performerIds = sql.param(performers.map((p) => p.userId));
  const resourceIds = sql.param(resources.map((r) => r.id));
  const start = new Date(dayRange[0]);
  const end = new Date(dayRange[1]);
  // No lower bound on starts_at: historical durations/cleanup may have changed. The upper
  // starts_at bound uses the candidate indexes; blocked_until catches all midnight spillover.
  const candidate = sql`(performer_user_id = ANY(${performerIds}::uuid[])
    OR resource_id = ANY(${resourceIds}::uuid[])) AND starts_at < ${end}
    AND blocked_until > ${start}`;
  const appointments = await rowsOf<AvailabilityInput['appointments'][number]>(
    tx,
    sql`SELECT
    id::text AS id, status, performer_user_id::text AS "performerUserId",
    resource_id::text AS "resourceId", (extract(epoch FROM starts_at)*1000)::float8 AS "startsAt",
    (extract(epoch FROM blocked_until)*1000)::float8 AS "blockedUntil"
    FROM appointments WHERE ${candidate}
      AND status = ANY(${sql.param([...OCCUPYING_STATUSES])}::text[])`,
  );
  const holds = await rowsOf<AvailabilityInput['holds'][number] & { appointmentId: string | null }>(
    tx,
    sql`SELECT
    appointment_id::text AS "appointmentId",
    performer_user_id::text AS "performerUserId", resource_id::text AS "resourceId",
    (extract(epoch FROM starts_at)*1000)::float8 AS "startsAt",
    (extract(epoch FROM blocked_until)*1000)::float8 AS "blockedUntil",
    (extract(epoch FROM expires_at)*1000)::float8 AS "expiresAt", NULL AS "releasedAt"
    FROM appointment_holds WHERE ${candidate} AND released_at IS NULL
      AND expires_at > clock_timestamp()`,
  );
  let presence: Pick<
    AvailabilityInput,
    'useShifts' | 'branchId' | 'shifts' | 'timeOff' | 'weeklySchedule'
  > = {};
  if (useShifts) {
    const shifts = await rowsOf<NonNullable<AvailabilityInput['shifts']>[number]>(
      tx,
      sql`SELECT user_id::text AS "userId", branch_id::text AS "branchId",
      (extract(epoch FROM starts_at)*1000)::float8 AS "startMs",
      (extract(epoch FROM ends_at)*1000)::float8 AS "endMs"
      FROM shifts WHERE user_id = ANY(${performerIds}::uuid[])
        AND starts_at < ${end} AND ends_at > ${start}
      ORDER BY user_id, starts_at`,
    );
    const timeOff = await rowsOf<NonNullable<AvailabilityInput['timeOff']>[number]>(
      tx,
      sql`SELECT user_id::text AS "userId", status,
      (extract(epoch FROM starts_at)*1000)::float8 AS "startMs",
      (extract(epoch FROM ends_at)*1000)::float8 AS "endMs"
      FROM time_off_requests WHERE user_id = ANY(${performerIds}::uuid[]) AND status = 'approved'
        AND starts_at < ${end} AND ends_at > ${start}
      ORDER BY user_id, starts_at`,
    );
    const weeklySchedule = await rowsOf<NonNullable<AvailabilityInput['weeklySchedule']>[number]>(
      tx,
      sql`SELECT w.user_id::text AS "userId", w.branch_id::text AS "branchId", w.weekday::int AS "weekday",
        to_char(g.starts_local, 'HH24:MI') AS "startsLocal", to_char(g.ends_local, 'HH24:MI') AS "endsLocal"
      FROM staff_weekly_schedules w
      JOIN shift_template_segments g ON g.tenant_id = w.tenant_id AND g.template_id = w.template_id
        AND g.branch_id = w.branch_id
      WHERE w.branch_id = ${branchId}::uuid AND w.user_id = ANY(${performerIds}::uuid[])
        AND w.weekday = extract(isodow FROM ${date}::date)::int
      ORDER BY w.user_id, g.starts_local`,
    );
    presence = {
      useShifts: true,
      branchId: branchId.toLowerCase(),
      shifts,
      timeOff,
      weeklySchedule,
    };
  }
  return {
    ...normalized,
    ...cfg,
    ...presence,
    timeZone: TIME_ZONE,
    service,
    resources,
    performers,
    appointments,
    holds: holds
      .filter(
        (h) => h.appointmentId === null || h.appointmentId !== normalized.excludeAppointmentId,
      )
      .map((h) => ({
        performerUserId: h.performerUserId,
        resourceId: h.resourceId,
        startsAt: h.startsAt,
        blockedUntil: h.blockedUntil,
        expiresAt: h.expiresAt,
        releasedAt: h.releasedAt,
      })),
  };
}
