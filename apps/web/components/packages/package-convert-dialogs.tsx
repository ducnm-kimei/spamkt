'use client';
// S33-05b, S33-05e; invariants 2, 11: turn the remaining sessions of a package line into balance,
// and undo one conversion. Only a package of a fully paid order converts (Q-106): the dialog says so
// when it can tell, and the server decides. The suggested value is only a suggestion.
import {
  convertCustomerPackageBodySchema,
  MAX_UNIT_PRICE_VND,
  suggestedSessionValueVnd,
} from '@spamkt/shared';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { BranchField, SelectField, useBranchChoice } from '@/components/billing/billing-dialog';
import { ReasonBase, type DialogProps } from '@/components/packages/package-action-dialogs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { permissionCovers, type Me } from '@/lib/auth/use-me';
import { billingDate } from '@/lib/billing/model';
import { parseVnd } from '@/lib/billing/mutations';
import { useCustomerOrders, useCustomerPayments } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';
import { packageOrderState, undoableConversions } from '@/lib/packages/model';
import { useConvertSessions, useReverseConversion } from '@/lib/packages/mutations';
import { usePackageUsages } from '@/lib/packages/queries';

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

export function UndoConversionDialog({ customerId, pkg, onClose }: Readonly<DialogProps>) {
  const t = useTranslations('customers.packages.undoConversion');
  const tRoot = useTranslations('customers.packages');
  const name = useId();
  const usages = usePackageUsages(customerId, pkg.id, true);
  const [usageId, setUsageId] = useState('');
  const rows = undoableConversions(usages.data?.pages.flatMap((page) => page.items) ?? []);
  const pick = rows.some((row) => row.id === usageId) ? usageId : '';

  let body: ReactNode;
  if (usages.isError) {
    body = (
      <Notice tone="danger" live>
        <p>{tRoot('usages.loadError')}</p>
        <Button variant="outline" className="mt-2" onClick={() => void usages.refetch()}>
          {tRoot('retry')}
        </Button>
      </Notice>
    );
  } else if (!usages.data) {
    body = (
      <div role="status">
        <span className="sr-only">{tRoot('usages.loading')}</span>
        <Skeleton className="h-16" />
      </div>
    );
  } else {
    body = (
      <>
        {rows.length === 0 ? (
          usages.hasNextPage ? null : (
            <p className="text-sm text-ink-muted">{t('none')}</p>
          )
        ) : (
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="text-sm font-medium">{t('pick')}</legend>
            {rows.map((row) => (
              <label key={row.id} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name={name}
                  value={row.id}
                  checked={pick === row.id}
                  onChange={() => setUsageId(row.id)}
                  className="mt-1"
                />
                <span className="min-w-0 break-words">
                  {t('row', {
                    date: billingDate(row.createdAt),
                    service: row.serviceName,
                    count: row.sessions ?? 0,
                    amount: formatVnd(row.balanceVnd),
                  })}
                  {row.reason ? (
                    <span className="block text-ink-muted">
                      {tRoot('usages.reason', { reason: row.reason })}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {usages.hasNextPage ? (
          <Button
            variant="outline"
            aria-disabled={usages.isFetchingNextPage}
            onClick={() => {
              if (!usages.isFetchingNextPage) void usages.fetchNextPage();
            }}
          >
            {tRoot('usages.more')}
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <ReasonBase
      title={t('title')}
      confirmLabel={t('confirm')}
      savedTitle={t('saved')}
      disabled={!usages.data || usages.isError}
      mutation={useReverseConversion(customerId)}
      buildBody={(reason) => (pick ? { packageId: pkg.id, usageId: pick, reason } : null)}
      onClose={onClose}
    >
      {body}
      <Notice tone="info">{t('hint')}</Notice>
    </ReasonBase>
  );
}
