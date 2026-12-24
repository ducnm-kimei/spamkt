'use client';
// S33-05b; invariants 2, 11: turn the remaining sessions of a package line into balance. Only a
// package of a fully paid order converts (Q-106): the dialog says so when it can tell, and the
// server decides. The suggested value is only a suggestion.
import {
  convertCustomerPackageBodySchema,
  MAX_UNIT_PRICE_VND,
  suggestedSessionValueVnd,
} from '@spamkt/shared';
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { BranchField, SelectField, useBranchChoice } from '@/components/billing/billing-dialog';
import { ReasonBase, type DialogProps } from '@/components/packages/package-action-dialogs';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { permissionCovers, type Me } from '@/lib/auth/use-me';
import { parseVnd } from '@/lib/billing/mutations';
import { useCustomerOrders, useCustomerPayments } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';
import { packageOrderState } from '@/lib/packages/model';
import { useConvertSessions } from '@/lib/packages/mutations';

/** The state of the order that sold the package; reads further order pages until it is found. */
function usePackageOrder(customerId: string, packageId: string) {
  const orders = useCustomerOrders(customerId);
  const payments = useCustomerPayments(customerId);
  const state = packageOrderState(
    packageId,
    orders.data?.pages.flatMap((page) => page.items) ?? [],
    payments.data?.pages.flatMap((page) => page.items) ?? [],
    { orders: orders.isSuccess && !orders.hasNextPage, payments: payments.complete },
  );
  const { hasNextPage, isFetching, isError, fetchNextPage } = orders;
  const readMore =
    state === 'unknown' && payments.complete && hasNextPage && !isFetching && !isError;
  useEffect(() => {
    if (readMore) void fetchNextPage();
  }, [readMore, fetchNextPage]);
  // A failed read does not lock the form: the server refuses an unpaid order anyway.
  const loading = state === 'unknown' && !isError && !payments.isError;
  return { state, locked: loading || state === 'unpaid' || state === 'unsold' };
}

/** The branches customer.refund reaches; the package's own one first. */
function useRefundBranch(me: Me, preferred: string | null) {
  const choice = useBranchChoice(preferred ?? undefined);
  const branches = choice.branches.filter((b) => permissionCovers(me, 'customer.refund', b.id));
  const branch = branches.find((b) => b.id === choice.branchId) ?? branches[0];
  return { branches, branchId: branch?.id, setBranchId: choice.setBranchId };
}

export function ConvertSessionsDialog({
  customerId,
  pkg,
  me,
  onClose,
}: Readonly<DialogProps & { me: Me }>) {
  const t = useTranslations('customers.packages');
  const id = useId();
  const order = usePackageOrder(customerId, pkg.id);
  const branch = useRefundBranch(me, pkg.branchId);
  const lines = pkg.items.flatMap((item) =>
    item.remaining !== null && item.remaining > 0 ? [{ ...item, remaining: item.remaining }] : [],
  );
  const [picked, setPicked] = useState('');
  const [sessionsText, setSessionsText] = useState('1');
  /** Null until the user types: the field then follows the suggestion of the picked line. */
  const [typedValue, setTypedValue] = useState<string | null>(null);

  const line = lines.find((item) => item.id === picked) ?? lines[0];
  const suggested = line ? suggestedSessionValueVnd(pkg, line.id) : null;
  const valueText = typedValue ?? (suggested === null ? '' : String(suggested));

  const count = /^\d+$/.test(sessionsText.trim()) ? Number(sessionsText.trim()) : 0;
  const sessions = line && count >= 1 && count <= line.remaining ? count : null;
  const parsedValue = parseVnd(valueText);
  const value = parsedValue !== null && parsedValue <= MAX_UNIT_PRICE_VND ? parsedValue : null;

  let outcome: string | null = null;
  if (sessions !== null && value !== null) {
    outcome =
      value === 0 ? t('convert.zero') : t('convert.total', { amount: formatVnd(sessions * value) });
  }

  return (
    <ReasonBase
      title={t('convert.title')}
      confirmLabel={t('convert.confirm')}
      savedTitle={t('convert.saved')}
      disabled={order.locked || !line || !branch.branchId}
      mutation={useConvertSessions(customerId)}
      buildBody={(reason) => {
        if (!line || sessions === null || value === null) return null;
        const parsed = convertCustomerPackageBodySchema.safeParse({
          branchId: branch.branchId,
          itemId: line.id,
          sessions,
          valuePerSessionVnd: value,
          reason,
          version: pkg.version,
        });
        return parsed.success ? { packageId: pkg.id, body: parsed.data } : null;
      }}
      onClose={onClose}
    >
      {order.state === 'unpaid' || order.state === 'unsold' ? (
        <Notice tone="warning" live>
          {t(`convert.${order.state}`)}
        </Notice>
      ) : null}
      <SelectField
        label={t('convert.line')}
        value={line?.id ?? ''}
        onChange={(e) => setPicked(e.target.value)}
      >
        {lines.map((item) => (
          <option key={item.id} value={item.id}>
            {t('use.lineOption', { service: item.serviceName, remaining: item.remaining })}
          </option>
        ))}
      </SelectField>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-sessions`} className="text-sm font-medium">
          {t('convert.sessions')}
        </label>
        <Input
          id={`${id}-sessions`}
          inputMode="numeric"
          required
          value={sessionsText}
          aria-invalid={sessionsText.trim() !== '' && sessions === null}
          onChange={(e) => setSessionsText(e.target.value)}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-value`} className="text-sm font-medium">
          {t('convert.value')}
        </label>
        <Input
          id={`${id}-value`}
          inputMode="numeric"
          required
          value={valueText}
          aria-invalid={valueText.trim() !== '' && value === null}
          aria-describedby={suggested === null ? undefined : `${id}-suggested`}
          onChange={(e) => setTypedValue(e.target.value)}
        />
        {suggested === null ? null : (
          <p id={`${id}-suggested`} className="text-sm text-ink-muted">
            {t('convert.suggested', { amount: formatVnd(suggested) })}
          </p>
        )}
      </div>
      <BranchField choice={branch} />
      <Notice tone="info">
        <p>{t('convert.noCash')}</p>
        <p className="mt-1">{t('convert.locksOrder')}</p>
      </Notice>
      <div aria-live="polite" className="font-semibold">
        {outcome === null ? null : <p>{outcome}</p>}
      </div>
    </ReasonBase>
  );
}
