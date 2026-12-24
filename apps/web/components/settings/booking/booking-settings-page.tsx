'use client';
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Notice } from '@/components/ui/notice';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { bookingBranches, bookingScope, isBookingAll } from '@/lib/booking/access';
import { useSetupChecklist } from '@/lib/booking/checklist';
import { STEP_IDS, stepFromHash, stepStatus, type StepId } from '@/lib/booking/step-status';
import { BranchServicesPanel } from './branch-services-panel';
import { HoursPanel } from './hours-panel';
import { OverlapPolicyCard } from './overlap-policy-card';
import { StartModeCard } from './start-mode-card';
import { PublicToggleCard } from './public-toggle-card';
import { ResourceCountsCard } from './resource-counts-card';
import { ResourcesPanel } from './resources-panel';
import { PackageCatalogPanel } from './package-catalog-panel';
import { ServicesPanel } from './services-panel';
import { SetupChecklist, SetupChecklistItems } from './setup-checklist';
import { SetupStep } from './setup-step';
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
  const available = useMemo(
    () => STEP_IDS.filter((id) => isAll || id !== 'booking-setup-enable'),
    [isAll],
  );
  const [selectedBranchId, setSelectedBranchId] = useState(() => branches[0]?.id ?? '');
  const [openStep, setOpenStep] = useState<StepId | null>('booking-setup-hours');
  const branchId = branches.some((branch) => branch.id === selectedBranchId)
    ? selectedBranchId
    : (branches[0]?.id ?? '');
  const selectId = useId();
  const titleId = useId();
  const checklist = useSetupChecklist(branchId);
  const missing = checklist.isSuccess ? checklist.data.items : [];
  const statusItems = checklist.isSuccess ? checklist.data.items : undefined;

  useEffect(() => {
    let frame = 0;
    const apply = () => {
      const id = stepFromHash(window.location.hash, available);
      if (id) {
        setOpenStep(id);
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const section = document.getElementById(id);
          const active = document.activeElement;
          if (!section || (active !== section && section.contains(active))) return;
          section.focus();
        });
      }
    };
    apply();
    window.addEventListener('hashchange', apply);
    return () => {
      window.removeEventListener('hashchange', apply);
      cancelAnimationFrame(frame);
    };
  }, [available]);

  const toggle = (id: StepId) => {
    setOpenStep((current) => (current === id ? null : id));
    if (window.location.hash && stepFromHash(window.location.hash, available)) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  };

  if (branches.length === 0) return <Notice>{t('noBranch')}</Notice>;
  return (
    <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-6">
      <header className="flex min-w-0 flex-col gap-2">
        <h2 id={titleId} className="text-lg font-semibold text-ink">
          {t('title')}
        </h2>
        <p className="text-sm text-ink-muted">{t('description')}</p>
      </header>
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
      <SetupChecklist key={`setup-${branchId}`} branchId={branchId} me={me} query={checklist} />
      <SetupStep
        number={1}
        title={t('steps.hours.title')}
        description={t('steps.hours.description')}
        id="booking-setup-hours"
        open={openStep === 'booking-setup-hours'}
        onToggle={() => toggle('booking-setup-hours')}
        status={stepStatus('booking-setup-hours', statusItems)}
      >
        <HoursPanel key={`hours-${branchId}`} branchId={branchId} showTitle={false} />
      </SetupStep>
      <SetupStep
        number={2}
        title={t('steps.services.title')}
        description={t('steps.services.description')}
        id="booking-setup-services"
        open={openStep === 'booking-setup-services'}
        onToggle={() => toggle('booking-setup-services')}
        status={stepStatus('booking-setup-services', statusItems)}
      >
        {isAll ? <ServicesPanel /> : null}
        {isAll ? <PackageCatalogPanel /> : null}
        <BranchServicesPanel key={branchId} branchId={branchId} />
      </SetupStep>
      <SetupStep
        number={3}
        title={t('steps.resources.title')}
        description={t('steps.resources.description')}
        id="booking-setup-resources"
        open={openStep === 'booking-setup-resources'}
        onToggle={() => toggle('booking-setup-resources')}
        status={stepStatus('booking-setup-resources', statusItems)}
      >
        <ResourceCountsCard key={`counts-${branchId}`} branchId={branchId} showTitle={false} />
        <details key={`resource-details-${branchId}`} className="min-w-0">
          <summary className="min-h-11 cursor-pointer rounded-control py-3 text-sm font-medium text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand">
            {t('resources.advanced')}
          </summary>
          <ResourcesPanel key={branchId} branchId={branchId} />
        </details>
      </SetupStep>
      <SetupStep
        number={4}
        title={t('steps.skills.title')}
        description={t('steps.skills.description')}
        id="booking-setup-skills"
        open={openStep === 'booking-setup-skills'}
        onToggle={() => toggle('booking-setup-skills')}
        status={stepStatus('booking-setup-skills', statusItems)}
      >
        <SkillsPanel key={`skills-${branchId}`} branchId={branchId} showTitle={false} />
      </SetupStep>
      {isAll ? (
        <SetupStep
          number={5}
          title={t('steps.enable.title')}
          description={t('steps.enable.description')}
          id="booking-setup-enable"
          open={openStep === 'booking-setup-enable'}
          onToggle={() => toggle('booking-setup-enable')}
          status={stepStatus('booking-setup-enable', statusItems)}
        >
          <PublicToggleCard
            showTitle={false}
            blocked={!checklist.isSuccess || checklist.isFetching || missing.length > 0}
            checking={checklist.isPending || checklist.isFetching}
            checkError={checklist.isError && !checklist.isFetching}
            onCheckRetry={() => void checklist.refetch()}
            missing={
              missing.length > 0 ? (
                <SetupChecklistItems branchId={branchId} me={me} items={missing} />
              ) : null
            }
          />
        </SetupStep>
      ) : null}
      {isAll ? (
        <details className="min-w-0">
          <summary className="min-h-11 cursor-pointer rounded-control py-3 text-sm font-medium text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand">
            {t('steps.advanced')}
          </summary>
          <div className="flex min-w-0 flex-col gap-4">
            <TemplatesCard />
            <OverlapPolicyCard />
            <StartModeCard />
          </div>
        </details>
      ) : null}
    </section>
  );
}
