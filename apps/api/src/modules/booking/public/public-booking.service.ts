import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  PUBLIC_BOOKING_ERROR_CODES as C,
  bookingSettingsObject,
  computeAvailableSlots,
  effectiveBookingSettings,
  maskPhone,
  maskPhonesInText,
  publicBookingTokenSchema,
  publicBookingViewSchema,
  publicSlotsQuerySchema,
  publicSlotsResponseSchema,
  utcMsToLocal,
  type PublicBookingView,
  type PublicSlotsResponse,
  LOGO_CONTENT_TYPES,
} from '@spamkt/shared';
import { z } from 'zod';
import { withTenant, type Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { BrandingStorage } from '../../../platform/storage/branding-storage.js';
import { loadAvailabilityInput } from '../availability.repository.js';
import { listBookableBranchServices } from '../services.repository.js';
import { listPerformers } from '../staff-skills.repository.js';
import * as repo from './public-booking.repository.js';

// Raw tx.execute rows return timestamps as strings, not Date.
const iso = (v: Date | string | null) => new Date(v as Date).toISOString();
const invalid = () => new AppException(404, C.BOOKING_LINK_INVALID);
type Resolved = {
  link: repo.Link;
  tenant: NonNullable<Awaited<ReturnType<typeof repo.tenantStatus>>>;
  settings: ReturnType<typeof effectiveBookingSettings>;
};
@Injectable()
export class PublicBookingService {
  constructor(@Inject(BrandingStorage) private readonly storage: BrandingStorage) {}

  /** Reusable by write phases. With a callback, resolution and use share one tenant transaction. */
  resolve(tenantId: string, token: string): Promise<Resolved>;
  resolve<T>(
    tenantId: string,
    token: string,
    use: (tx: Tx, resolved: Resolved) => Promise<T>,
  ): Promise<T>;
  resolve<T>(tenantId: string, token: string, use?: (tx: Tx, resolved: Resolved) => Promise<T>) {
    return withTenant(tenantId, async (tx) => {
      const tenant = await repo.tenantStatus(tx);
      if (!tenant || tenant.status !== 'active') throw new AppException(403, C.BOOKING_DISABLED);
      if (!publicBookingTokenSchema.safeParse(token).success) throw invalid();
      const digest = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
      const link = await repo.findLinkByDigest(tx, digest);
      if (!link) throw invalid();
      const settings = effectiveBookingSettings(tenant.settings);
      if (link.kind === 'booking' && !settings.publicEnabled)
        throw new AppException(403, C.BOOKING_DISABLED);
      const resolved = { tenant, link, settings };
      return use ? use(tx, resolved) : resolved;
    });
  }

  view(tenantId: string, token: string): Promise<PublicBookingView> {
    return this.resolve(tenantId, token, async (tx, { link, tenant, settings }) => {
      const b = await repo.branchInfo(tx, link.branchId);
      const today = utcMsToLocal(b.now);
      const branch = {
        name: maskPhonesInText(b.name),
        ...(b.phone === null ? {} : { phone: b.phone }),
        openingHoursToday: b.closures.some((c) => c.date === today.date)
          ? []
          : b.hours
              .filter((h) => h.weekday === today.isoWeekday)
              .map(({ opensAt, closesAt }) => ({ opensAt, closesAt })),
      };
      const logoUrl = await this.logoUrl(tenantId, tenant.settings);
      const brand = { name: maskPhonesInText(tenant.name), ...(logoUrl ? { logoUrl } : {}) };
      if (link.kind === 'proposal')
        return publicBookingViewSchema.parse({
          kind: 'proposal',
          tenant: brand,
          branch,
          service: {
            name: maskPhonesInText(link.serviceName!),
            durationMinutes: link.durationMinutes,
          },
          originalStartsAt: iso(link.originalStartsAt),
          proposedStartsAt: iso(link.proposedStartsAt),
          confirmBefore: iso(link.expiresAt),
        });
      const services = (await listBookableBranchServices(tx, link.branchId)).filter(
        (s) => s.enabled,
      );
      const enabled = new Set(services.map((s) => s.id));
      return publicBookingViewSchema.parse({
        kind: 'booking',
        tenant: brand,
        branch,
        customer: {
          displayName: maskPhonesInText(link.displayName),
          ...(link.phone === null ? {} : { phoneMasked: maskPhone(link.phone) }),
        },
        services: services.map((s) => ({
          id: s.id,
          name: maskPhonesInText(s.name),
          durationMinutes: s.overrideDuration ?? s.durationMinutes,
          requiresDoctor: s.requiresDoctor,
          ...(s.priceVnd === null ? {} : { referencePriceVnd: s.priceVnd }),
        })),
        performers: (await listPerformers(tx, link.branchId))
          .filter((p) => p.status === 'active' && p.serviceIds.some((id) => enabled.has(id)))
          .map((p) => ({ id: p.userId, displayName: maskPhonesInText(p.displayName) })),
        consent: {
          version: settings.consentTextVersion,
          text: `Tôi đồng ý cung cấp thông tin để ${brand.name} liên hệ xác nhận lịch`,
        },
        booking: this.dateBounds(b),
        link: { expiresAt: iso(link.expiresAt) },
      });
    });
  }

  slots(tenantId: string, token: string, query: unknown): Promise<PublicSlotsResponse> {
    return this.resolve(tenantId, token, async (tx, { link, settings }) => {
      if (link.kind !== 'booking') throw invalid();
      const parsed = publicSlotsQuerySchema.safeParse(query);
      if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const { service, date, performer } = parsed.data;
      const info = await repo.branchInfo(tx, link.branchId);
      const bounds = this.dateBounds(info);
      const meta = {
        startMode: settings.startMode,
        exactStartAllowed: settings.startMode === 'exact',
        slotStepMinutes: info.slotStepMinutes,
      };
      if (date < bounds.minDate || date > bounds.maxDate) return { slots: [], ...meta };
      const offered = (await listBookableBranchServices(tx, link.branchId)).some(
        (s) => s.enabled && s.id === service.toLowerCase(),
      );
      if (!offered) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const input = await loadAvailabilityInput(tx, {
        branchId: link.branchId,
        serviceId: service,
        date,
        ...(performer === undefined ? {} : { preferredPerformerId: performer }),
      });
      return publicSlotsResponseSchema.parse({
        slots: computeAvailableSlots(input).map((s) => ({
          startsAt: new Date(s.startsAt).toISOString(),
          endsAt: new Date(s.endsAt).toISOString(),
        })),
        ...meta,
      });
    });
  }

  private dateBounds(b: { now: number; minLeadMinutes: number; maxAdvanceDays: number }) {
    const today = utcMsToLocal(b.now).date;
    return {
      minDate: utcMsToLocal(b.now + b.minLeadMinutes * 60000).date,
      maxDate: new Date(Date.parse(today) + b.maxAdvanceDays * 86400000).toISOString().slice(0, 10),
    };
  }
  private async logoUrl(tenantId: string, settings: unknown) {
    const s = bookingSettingsObject(settings);
    const type = LOGO_CONTENT_TYPES.find((t) => t === s.logoContentType);
    if (!this.storage.available || typeof s.logoKey !== 'string' || !type) return undefined;
    try {
      const url = await this.storage.createReadUrl(tenantId, s.logoKey, type);
      return z.url().safeParse(url).success ? url : undefined;
    } catch {
      return undefined;
    }
  }
}
