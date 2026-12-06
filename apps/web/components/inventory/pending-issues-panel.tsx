'use client';

import { useQueryClient, type InfiniteData } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '@/lib/auth/use-me';
import {
  ALERTS_KEY,
  inventoryQuantity,
  inventoryReaderContext,
  protectedInventoryError,
} from '@/lib/inventory/alerts';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import {
  canManageIssue,
  PENDING_ISSUES_KEY,
  usePendingIssueAction,
  usePendingIssues,
  type PendingIssue,
  type PendingPage,
} from '@/lib/inventory/pending-issues';
import { INVENTORY_AVAILABILITY_QUERY_KEY } from '@/lib/inventory/queries';
import type { Warehouse } from '@/lib/inventory/warehouses';

type Props = {
  me: Me;
  generation: number;
  warehouseId?: string;
  warehouses: Warehouse[];
  count: number;
  focus: boolean;
};
export function PendingIssuesPanel({
  me,
  generation,
  warehouseId,
  warehouses,
  count,
  focus,
}: Readonly<Props>) {
  const t = useTranslations('inventory.pendingIssues');
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const panel = useRef<HTMLElement>(null);
  const active = useRef(false);
  const [notice, setNotice] = useState<unknown>(null);
  const list = usePendingIssues(generation, inventoryReaderContext(me), warehouseId);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (focus) panel.current?.focus();
  }, [focus]);
  useEffect(() => {
    if (
      list.error instanceof ApiError &&
      list.error.status === 403 &&
      session.identityGeneration() === generation
    ) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [list.error, session, generation, client]);
  const current = () => active.current && session.identityGeneration() === generation;
  const refresh = () => {
    if (!current()) return;
    void client.invalidateQueries({ queryKey: PENDING_ISSUES_KEY });
    void client.invalidateQueries({ queryKey: ALERTS_KEY });
    void client.invalidateQueries({ queryKey: ['inventory', 'stock'] });
  };
  const rows = protectedInventoryError(list.error)
    ? []
    : [
        ...new Map(
          (list.data?.pages.flatMap((p) => p.items) ?? []).map((r) => [r.id.toLowerCase(), r]),
        ).values(),
      ];
  return (
    <section
      ref={panel}
      tabIndex={-1}
      aria-label={t('heading', { count })}
      className="flex min-w-0 flex-col gap-4 focus-visible:outline-3 focus-visible:outline-brand"
    >
      <h2 className="text-lg font-semibold">{t('heading', { count })}</h2>
      {notice ? <p role="status">{errorText(notice)}</p> : null}
      {list.isPending ? <p role="status">{t('loading')}</p> : null}
      {list.isError ? (
        <div role="alert">
          <p>{t('loadError')}</p>
          <p>{errorText(list.error)}</p>
          <Button
            variant="outline"
            onClick={() =>
              void (list.isFetchNextPageError
                ? list.fetchNextPage({ cancelRefetch: false })
                : list.refetch())
            }
          >
            {t('retry')}
          </Button>
        </div>
      ) : null}
      <ul className="flex min-w-0 flex-col gap-3">
        {rows.map((issue) => (
          <PendingRow
            key={issue.id.toLowerCase()}
            issue={issue}
            me={me}
            generation={generation}
            warehouseId={warehouseId}
            warehouses={warehouses}
            onRefresh={refresh}
            onNotice={(error) => {
              if (current()) setNotice(error);
            }}
          />
        ))}
      </ul>
      {!list.isPending && !list.isError && !rows.length ? <p>{t('empty')}</p> : null}
      {list.hasNextPage && !protectedInventoryError(list.error) ? (
        <Button
          variant="outline"
          aria-disabled={list.isFetching}
          onClick={() => {
            if (!list.isFetching) void list.fetchNextPage({ cancelRefetch: false });
          }}
        >
          {t('more')}
        </Button>
      ) : null}
    </section>
  );
}

function PendingRow({
  issue,
  me,
  generation,
  warehouseId,
  warehouses,
  onRefresh,
  onNotice,
}: Readonly<{
  issue: PendingIssue;
  me: Me;
  generation: number;
  warehouseId?: string;
  warehouses: Warehouse[];
  onRefresh: () => void;
  onNotice: (error: unknown) => void;
}>) {
  const t = useTranslations('inventory.pendingIssues');
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const id = useId();
  const sending = useRef(false);
  const active = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [finished, setFinished] = useState(false);
  const mutation = usePendingIssueAction(generation);
  const busy = mutation.isPending;
  const allowed = canManageIssue(me, issue, warehouses);
  const warehouse = warehouses.find((w) => w.id.toLowerCase() === issue.warehouseId?.toLowerCase());
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const current = () => active.current && session.identityGeneration() === generation;
  const authorized = () => {
    const latestMe = client.getQueryData<Me>(ME_QUERY_KEY);
    if (!latestMe || client.getQueryState(INVENTORY_AVAILABILITY_QUERY_KEY)?.status === 'error')
      return false;
    const data = client.getQueryData<InfiniteData<PendingPage>>([
      ...PENDING_ISSUES_KEY,
      generation,
      inventoryReaderContext(latestMe),
      { warehouseId },
    ]);
    const latestIssue = data?.pages
      .flatMap((p) => p.items)
      .find((r) => r.id.toLowerCase() === issue.id.toLowerCase());
    return (
      current() &&
      latestMe.user.id.toLowerCase() === me.user.id.toLowerCase() &&
      latestIssue !== undefined &&
      latestIssue.warehouseId === issue.warehouseId &&
      canManageIssue(latestMe, latestIssue, warehouses)
    );
  };
  useEffect(() => {
    const dialog = form.current?.closest('dialog');
    const cancel = (event: Event) => {
      if (sending.current || busy) event.preventDefault();
    };
    dialog?.addEventListener('cancel', cancel);
    return () => dialog?.removeEventListener('cancel', cancel);
  }, [open, busy]);
  useEffect(() => {
    if (invalid) reasonInput.current?.focus();
    else if (open && error) alert.current?.focus();
  }, [invalid, error, open]);
  const close = () => {
    if (!sending.current && !busy) {
      setOpen(false);
      opener.current?.focus();
    }
  };
  async function submit(dismiss: boolean) {
    if (sending.current || busy || finished || !authorized()) return;
    if (dismiss && (!reason.trim() || [...reason].length > 500 || reason.includes('\0'))) {
      setInvalid(true);
      reasonInput.current?.focus();
      return;
    }
    sending.current = true;
    setError(null);
    try {
      await mutation.mutateAsync({ id: issue.id, ...(dismiss ? { reason } : {}) });
      if (!current()) return;
      setFinished(true);
      setOpen(false);
      toast({ title: t(dismiss ? 'dismissed' : 'retried') });
      onRefresh();
    } catch (cause) {
      if (!current()) return;
      if (cause instanceof ApiError && cause.code === 'PENDING_ISSUE_RESOLVED') {
        setOpen(false);
        setFinished(true);
        onNotice(cause);
        onRefresh();
      } else if (cause instanceof ApiError && cause.status === 403) {
        onNotice(cause);
      } else setError(cause);
      if (cause instanceof ApiError && cause.status === 403) {
        void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
        void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
      }
    } finally {
      sending.current = false;
    }
  }
  const failure = error ? (
    <div
      ref={alert}
      role="alert"
      tabIndex={-1}
      className="rounded-control border border-danger bg-danger-soft p-3 text-danger"
    >
      <p>{errorText(error)}</p>
      {error instanceof ApiError && error.code === 'DEFAULT_WAREHOUSE_REQUIRED' ? (
        <Link href="/kho/cai-dat" className="underline">
          {t('settings')}
        </Link>
      ) : null}
    </div>
  ) : null;
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface-raised p-4">
      <h3 className="break-words font-semibold">
        {issue.productCode} · {issue.productName}
      </h3>
      <p className="break-all text-sm">{t('appointment', { id: issue.appointmentId })}</p>
      <p>
        {inventoryQuantity(issue.shortageQuantity)} {issue.baseUnit}
      </p>
      <p>{warehouse?.name ?? issue.warehouseId ?? t('noWarehouse')}</p>
      <p>{t(issue.reasonCode)}</p>
      {issue.resolution ? (
        <p>
          {t(issue.resolution.outcome)}
          {issue.resolution.reason ? ` · ${issue.resolution.reason}` : ''}
        </p>
      ) : null}
      {!open || !allowed ? failure : null}
      {allowed ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            aria-disabled={busy || finished}
            onClick={() => void submit(false)}
          >
            {t('retryAction')}
          </Button>
          <Button
            ref={opener}
            variant="outline"
            aria-disabled={busy || finished}
            onClick={() => {
              if (sending.current || busy || finished || !authorized()) return;
              setReason('');
              setInvalid(false);
              setError(null);
              setOpen(true);
            }}
          >
            {t('dismissAction')}
          </Button>
        </div>
      ) : null}
      {open && allowed ? (
        <Dialog
          open
          title={t('dismissTitle')}
          onOpenChange={(next) => {
            if (!next) close();
          }}
          dismissOnBackdrop={false}
          footer={
            <>
              <Button variant="outline" aria-disabled={busy} onClick={close}>
                {t('cancel')}
              </Button>
              <Button type="submit" form={`${id}-form`} aria-disabled={busy || finished}>
                {t('confirm')}
              </Button>
            </>
          }
        >
          <form
            ref={form}
            id={`${id}-form`}
            noValidate
            className="flex min-w-0 flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(true);
            }}
          >
            <label htmlFor={`${id}-reason`}>{t('reason')}</label>
            <textarea
              ref={reasonInput}
              id={`${id}-reason`}
              rows={4}
              value={reason}
              disabled={busy}
              aria-invalid={invalid}
              aria-describedby={invalid ? `${id}-invalid` : undefined}
              className="min-h-28 w-full min-w-0 rounded-control border border-line bg-surface-raised p-3 focus-visible:outline-3 focus-visible:outline-brand aria-invalid:border-danger"
              onChange={(event) => {
                if (!sending.current) {
                  setReason(event.target.value);
                  setInvalid(false);
                }
              }}
            />
            {invalid ? (
              <p id={`${id}-invalid`} role="alert">
                {t('invalidReason')}
              </p>
            ) : null}
            {failure}
          </form>
        </Dialog>
      ) : null}
    </li>
  );
}
