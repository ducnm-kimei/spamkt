'use client';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { SettingsFrame } from '@/components/settings/settings-frame';
import { Notice } from '@/components/ui/notice';
import { can, useMe, type Me } from '@/lib/auth/use-me';
import { bookingScope, isBookingAll } from '@/lib/booking/access';
import { shiftBranches } from '@/lib/shift/templates';
import { RemindersCard } from './reminders-card';
import { UseShiftsCard } from './use-shifts-card';
import { ShiftTemplatesPanel } from './shift-templates-panel';

export function ShiftsSettingsPage() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'shift.manage')) return <ForbiddenPage />;
  return (
    <SettingsFrame me={me.data} current="/cai-dat/ca-lam">
      <ShiftsSettings me={me.data} />
    </SettingsFrame>
  );
}

function ShiftsSettings({ me }: Readonly<{ me: Me }>) {
  const t = useTranslations('settings.shifts');
  const branches = shiftBranches(me);
  const [selected, setSelected] = useState(() => branches[0]?.id ?? '');
  const branchId = branches.some((branch) => branch.id === selected)
    ? selected
    : (branches[0]?.id ?? '');
  const selectId = useId();
  const scope = bookingScope(me);
  const covers = !!scope && (scope.all || scope.branchIds.includes(branchId));
  if (branches.length === 0) return <Notice>{t('noBranch')}</Notice>;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-2 sm:max-w-sm">
        <label htmlFor={selectId} className="text-sm font-medium">
          {t('branch')}
        </label>
        <select
          id={selectId}
          value={branchId}
          onChange={(event) => setSelected(event.target.value)}
          className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
        >
          {branches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </select>
      </div>
      {covers ? <UseShiftsCard key={`use-${branchId}`} branchId={branchId} /> : null}
      {isBookingAll(me) ? <RemindersCard /> : null}
      <ShiftTemplatesPanel key={branchId} branchId={branchId} />
    </div>
  );
}
