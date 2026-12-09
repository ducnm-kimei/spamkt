'use client';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Notice } from '@/components/ui/notice';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { bookingBranches, bookingScope, isBookingAll } from '@/lib/booking/access';
import { BranchServicesPanel } from './branch-services-panel';
import { HoursPanel } from './hours-panel';
import { PublicToggleCard } from './public-toggle-card';
import { ResourceCountsCard } from './resource-counts-card';
import { ResourcesPanel } from './resources-panel';
import { ServicesPanel } from './services-panel';
import { SetupChecklist } from './setup-checklist';
import { SkillsPanel } from './skills-panel';
import { TemplatesCard } from './templates-card';

export function BookingSettingsPage() {
  const me = useMe();
  if (me.isPending) return null;
  // An explicitly empty scope gets the no-branch notice on direct navigation; the tab stays hidden.
  if (!me.data || (!can(me.data, 'booking.settings') && !bookingScope(me.data))) {
    return <ForbiddenPage />;
  }
  return (
    <SettingsFrame me={me.data} current="/cai-dat/dat-lich">
      <BookingSettings me={me.data} />
    </SettingsFrame>
  );
}

function BookingSettings({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('settings.booking');
  const isAll = isBookingAll(me);
  const branches = bookingBranches(me);
  const [selectedBranchId, setSelectedBranchId] = useState(() => branches[0]?.id ?? '');
  const branchId = branches.some((branch) => branch.id === selectedBranchId)
    ? selectedBranchId
    : (branches[0]?.id ?? '');
  const selectId = useId();
  const titleId = useId();

  if (branches.length === 0) return <Notice>{t('noBranch')}</Notice>;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {isAll ? <PublicToggleCard /> : null}
      {isAll ? <ServicesPanel /> : null}
      <div className="flex min-w-0 flex-col gap-2 sm:max-w-sm">
        <label htmlFor={selectId} className="text-sm font-medium">
          {t('branch')}
        </label>
        <select
          id={selectId}
          value={branchId}
          onChange={(event) => setSelectedBranchId(event.target.value)}
          className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
        >
          {branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </select>
      </div>
      <SetupChecklist key={`setup-${branchId}`} branchId={branchId} me={me} />
      <section
        id="booking-setup-services"
        tabIndex={-1}
        aria-labelledby={titleId}
        className="flex flex-col gap-2 scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
      >
        <h2 id={titleId} className="text-lg font-semibold text-ink">
          {t('title')}
        </h2>
        <p className="text-sm text-ink-muted">{t('description')}</p>
        <BranchServicesPanel key={branchId} branchId={branchId} />
      </section>
      <div
        id="booking-setup-resources"
        tabIndex={-1}
        className="scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
      >
        <ResourceCountsCard key={`counts-${branchId}`} branchId={branchId} />
        <details key={`resource-details-${branchId}`} className="mt-4 min-w-0">
          <summary className="min-h-11 cursor-pointer rounded-control py-3 text-sm font-medium text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand">
            {t('resources.advanced')}
          </summary>
          <ResourcesPanel key={branchId} branchId={branchId} />
        </details>
      </div>
      <div
        id="booking-setup-hours"
        tabIndex={-1}
        className="scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
      >
        <HoursPanel key={`hours-${branchId}`} branchId={branchId} />
      </div>
      <div
        id="booking-setup-skills"
        tabIndex={-1}
        className="scroll-mt-24 phone:scroll-mt-[calc(80px+env(safe-area-inset-top))]"
      >
        <SkillsPanel key={`skills-${branchId}`} branchId={branchId} />
      </div>
      {isAll ? <TemplatesCard /> : null}
    </div>
  );
}
