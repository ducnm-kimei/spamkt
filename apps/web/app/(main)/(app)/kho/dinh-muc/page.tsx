'use client';

import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, ME_QUERY_KEY, useMe, type Me } from '@/lib/auth/use-me';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import {
  INVENTORY_AVAILABILITY_QUERY_KEY,
  INVENTORY_QUERY_KEY,
  runInventoryRequest,
} from '@/lib/inventory/queries';

type Service = components['schemas']['InventoryServiceDto'];

function Recipes({ me, generation }: { me: Me; generation: number }) {
  const t = useTranslations('inventory.norms');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const session = useAuthSession();
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Service | null>(null);
  const initialized = useRef(false);
  const q = search.trim();
  const list = useInfiniteQuery({
    queryKey: [...INVENTORY_QUERY_KEY, generation, 'services', q],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/services', {
            params: { query: { q, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } },
            signal,
          }),
        ),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const recipe = useQuery({
    queryKey: [...INVENTORY_QUERY_KEY, generation, 'norms', selected?.id],
    enabled: selected !== null,
    queryFn: ({ signal }) =>
      runInventoryRequest(session, () =>
        unwrap(
          session.api().GET('/inventory/services/{serviceId}/norms', {
            params: { path: { serviceId: selected!.id } },
            signal,
          }),
        ),
      ),
  });
  useEffect(() => {
    const first = list.data?.pages[0]?.items[0];
    if (!initialized.current && first && !list.isError) {
      initialized.current = true;
      setSelected(first);
    }
  }, [list.data, list.isError]);
  const denied = [list.error, recipe.error].find(
    (error) => error instanceof ApiError && error.status === 403,
  );
  useEffect(() => {
    if (denied) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [client, denied]);
  const failure = (error: unknown, retry: () => unknown) => (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-card border border-line p-4"
    >
      <p>{errorText(error)}</p>
      <Button variant="outline" onClick={() => void retry()}>
        {t('retry')}
      </Button>
    </div>
  );
  const error = denied ?? list.error ?? recipe.error;
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
    return (
      <InventoryFrame me={me}>
        {failure(error, error === list.error ? list.refetch : recipe.refetch)}
      </InventoryFrame>
    );
  }
  const services = list.isError ? [] : (list.data?.pages.flatMap((page) => page.items) ?? []);
  const loading = (
    <p role="status" aria-label={t('loading')} className="p-4 text-ink-muted">
      {t('loading')}
    </p>
  );
  const lines = recipe.data?.serviceId === selected?.id ? recipe.data?.lines : undefined;
  return (
    <InventoryFrame me={me}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-semibold">{t('title')}</h2>
          <p className="mt-1 text-sm text-ink-muted">{t('description')}</p>
        </div>
        {can(me, 'booking.settings') ? (
          <Button asChild variant="outline">
            <Link href="/cai-dat/dat-lich">{t('settings')}</Link>
          </Button>
        ) : null}
      </div>
      <div className="grid min-w-0 gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <section
          aria-label={t('services')}
          className="min-w-0 space-y-3 rounded-card border border-line bg-surface-raised p-4"
        >
          <h3 className="font-semibold">{t('services')}</h3>
          <label className="block space-y-2 text-sm">
            <span>{t('search')}</span>
            <Input
              type="search"
              maxLength={120}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          {list.isPending ? loading : list.isError ? failure(list.error, list.refetch) : null}
          <ul aria-label={t('catalog')} className="space-y-2">
            {services.map((service) => (
              <li key={service.id}>
                <Button
                  variant={selected?.id === service.id ? 'default' : 'outline'}
                  className="h-auto min-h-11 w-full justify-between whitespace-normal py-3 text-left"
                  aria-pressed={selected?.id === service.id}
                  aria-label={
                    service.status === 'archived'
                      ? `${service.name} ${t('archived')}`
                      : service.name
                  }
                  onClick={() => {
                    initialized.current = true;
                    setSelected(service);
                  }}
                >
                  <span className="min-w-0 break-words">{service.name}</span>
                  {service.status === 'archived' ? <Badge>{t('archived')}</Badge> : null}
                </Button>
              </li>
            ))}
          </ul>
          {list.isSuccess && !services.length ? (
            <p className="text-sm text-ink-muted">{t(q ? 'noMatches' : 'empty')}</p>
          ) : null}
          {list.hasNextPage ? (
            <Button
              variant="outline"
              aria-disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {t(list.isFetchingNextPage ? 'loading' : 'more')}
            </Button>
          ) : null}
        </section>
        <section aria-label={t('materials')} className="min-w-0 space-y-4">
          {!selected ? (
            <p className="p-4 text-ink-muted">{t('choose')}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <h3 className="break-words font-display text-lg font-semibold">{selected.name}</h3>
                {selected.status === 'archived' ? <Badge>{t('archived')}</Badge> : null}
              </div>
              {recipe.isPending ? loading : null}
              {recipe.isError ? failure(recipe.error, recipe.refetch) : null}
              {recipe.isSuccess && lines?.length === 0 ? (
                <p className="rounded-card border border-line p-5 text-ink-muted">{t('noNorms')}</p>
              ) : null}
              {recipe.isSuccess && lines?.length ? (
                <ul aria-label={t('materials')} className="space-y-3">
                  {lines.map((line) => (
                    <li
                      key={line.productId}
                      className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-line bg-surface-raised p-4"
                    >
                      <div className="min-w-0 break-words">
                        <p className="font-semibold">{line.productName}</p>
                        <p className="mt-1 font-mono text-xs text-ink-muted">{line.productCode}</p>
                        {line.productStatus === 'archived' ? <Badge>{t('archived')}</Badge> : null}
                      </div>
                      <dl>
                        <dt className="text-xs text-ink-muted">{t('quantity')}</dt>
                        <dd className="font-semibold tabular-nums">
                          {formatter.number(Number(line.quantity), { maximumFractionDigits: 3 })}{' '}
                          {line.baseUnit}
                        </dd>
                      </dl>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </section>
      </div>
    </InventoryFrame>
  );
}

export default function Page() {
  const me = useMe();
  const session = useAuthSession();
  const generation = useSyncExternalStore(
    session.subscribe,
    () => session.identityGeneration(),
    () => 0,
  );
  return (
    <InventoryGate>
      {me.data ? <Recipes key={generation} me={me.data} generation={generation} /> : null}
    </InventoryGate>
  );
}
