'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { InventoryFrame } from '@/components/inventory/inventory-frame';
import { InventoryGate } from '@/components/inventory/inventory-gate';
import { NormFormDialog, type NormFormCloseHandle } from '@/components/inventory/norm-form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, ME_QUERY_KEY, useMe, type Me } from '@/lib/auth/use-me';
import { canManageAll } from '@/lib/inventory/access';
import { useInventoryErrorText } from '@/lib/inventory/errors';
import { INVENTORY_AVAILABILITY_QUERY_KEY, runInventoryRequest } from '@/lib/inventory/queries';
import {
  serviceNormsKey,
  useCurrentInventoryContext,
  useInventoryServices,
  useServiceNorms,
  type CurrentContextGuard,
  type InventoryService,
  type NormSet,
} from '@/lib/inventory/norms';

type Service = InventoryService;
type Editor = {
  key: number;
  service: Service;
  initialNorms: NormSet;
  guard: CurrentContextGuard;
};

const isAccessError = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

function Recipes({ me, generation }: { me: Me; generation: number }) {
  const t = useTranslations('inventory.norms');
  const formatter = useFormatter();
  const errorText = useInventoryErrorText();
  const client = useQueryClient();
  const session = useAuthSession();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Service | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editorError, setEditorError] = useState<unknown>(null);
  const [opening, setOpening] = useState(false);
  const openingAttempt = useRef<object | null>(null);
  const nextEditorKey = useRef(0);
  const activeEditorKey = useRef<number | null>(null);
  const closeRequestRef = useRef<NormFormCloseHandle>(null);
  const initialized = useRef(false);
  const q = search.trim();
  const list = useInventoryServices(generation, q);
  const context = useCurrentInventoryContext(generation, selected?.id ?? null);
  const recipe = useServiceNorms(context);
  const hasCurrentManageAll = () => {
    const latest = client.getQueryData<Me>(ME_QUERY_KEY);
    return !!latest && canManageAll(latest);
  };
  const closeEditor = () => {
    activeEditorKey.current = null;
    setEditor(null);
  };
  const cancelOpening = () => {
    openingAttempt.current = null;
    setOpening(false);
  };
  const onAccessError = (origin: CurrentContextGuard, error: unknown) => {
    origin.runIfCurrent(() => {
      closeEditor();
      cancelOpening();
      setEditorError(error);
      if (error instanceof ApiError && error.status === 403) {
        void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
        void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
      }
    });
  };
  const authorize = async (origin: CurrentContextGuard, isActive = () => true) => {
    try {
      origin.assertCurrent();
      if (!isActive()) return false;
      const fresh = await runInventoryRequest(session, () => unwrap(session.api().GET('/me')));
      if (!origin.isCurrent() || !isActive()) return false;
      client.setQueryData(ME_QUERY_KEY, fresh);
      if (!canManageAll(fresh)) {
        closeEditor();
        return false;
      }
      return true;
    } catch (error) {
      if (!origin.isCurrent() || !isActive()) return false;
      throw error;
    }
  };
  const openEditor = async () => {
    if (
      openingAttempt.current ||
      editor ||
      !canManageAll(me) ||
      !selected ||
      !recipe.isSuccess ||
      recipe.data.serviceId !== selected.id ||
      !context.isCurrent()
    ) {
      return;
    }
    // Lock synchronously, before requesting Me. Selecting another service cancels this attempt.
    const attempt = {};
    openingAttempt.current = attempt;
    const origin = context;
    const service = selected;
    const initialNorms = recipe.data;
    const isActive = () => openingAttempt.current === attempt && hasCurrentManageAll();
    setOpening(true);
    setEditorError(null);
    try {
      const allowed = await authorize(origin, isActive);
      if (!origin.isCurrent() || !isActive()) return;
      if (!allowed) return;
      const loaded = client.getQueryState<NormSet>(serviceNormsKey(origin.context));
      if (loaded?.status !== 'success' || loaded.data?.serviceId !== service.id) return;
      const key = ++nextEditorKey.current;
      activeEditorKey.current = key;
      // The reader and dialog share a norms query; its guard follows identity/service lifetime.
      setEditor({ key, service, initialNorms, guard: origin });
    } catch (error) {
      if (!origin.isCurrent() || !isActive()) return;
      if (isAccessError(error)) onAccessError(origin, error);
      else setEditorError(error);
    } finally {
      if (origin.isCurrent() && isActive()) cancelOpening();
    }
  };
  const selectService = (service: Service) => {
    if (session.identityGeneration() !== generation || selected?.id === service.id) return;
    if (editor) {
      editor.guard.runIfCurrent(() => closeRequestRef.current?.requestClose(service));
      return;
    }
    cancelOpening();
    setEditorError(null);
    initialized.current = true;
    setSelected(service);
  };
  useEffect(() => {
    const first = list.data?.pages[0]?.items[0];
    if (list.isError) return;
    const services = list.data?.pages.flatMap((page) => page.items) ?? [];
    setSelected((current) => {
      if (!current) {
        if (!initialized.current && first) {
          initialized.current = true;
          return first;
        }
        return current;
      }
      return (
        services.find((service) => service.id.toLowerCase() === current.id.toLowerCase()) ?? current
      );
    });
  }, [list.data, list.isError]);
  const denied = [list.error, recipe.error].find(
    (error) => error instanceof ApiError && error.status === 403,
  );
  const inaccessible = [list.error, recipe.error].find(isAccessError);
  useEffect(() => {
    if (session.identityGeneration() !== generation) return;
    if (!canManageAll(me) || inaccessible) {
      activeEditorKey.current = null;
      openingAttempt.current = null;
      setEditor(null);
      setOpening(false);
    }
  }, [generation, inaccessible, me, session]);
  useEffect(() => {
    if (denied && session.identityGeneration() === generation) {
      void client.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void client.invalidateQueries({ queryKey: INVENTORY_AVAILABILITY_QUERY_KEY });
    }
  }, [client, denied, generation, session]);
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
  const error =
    denied ??
    (isAccessError(editorError) ? editorError : null) ??
    list.error ??
    recipe.error ??
    editorError;
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
    return (
      <InventoryFrame me={me}>
        {failure(
          error,
          error === list.error
            ? list.refetch
            : () =>
                context.runIfCurrent(() => {
                  setEditorError(null);
                  return recipe.refetch();
                }),
        )}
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
      {editorError ? failure(editorError, openEditor) : null}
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
                  onClick={() => selectService(service)}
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
                {canManageAll(me) && recipe.isSuccess && recipe.data.serviceId === selected.id ? (
                  <Button
                    className="min-h-11 min-w-11"
                    disabled={opening || editor !== null}
                    onClick={() => void openEditor()}
                  >
                    {t('edit')}
                  </Button>
                ) : null}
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
      {editor && canManageAll(me) && editor.guard.isCurrent() ? (
        <NormFormDialog
          key={editor.key}
          open
          service={selected?.id === editor.service.id ? selected : editor.service}
          initialNorms={editor.initialNorms}
          guard={editor.guard}
          authorizeWrite={() =>
            authorize(editor.guard, () => {
              return activeEditorKey.current === editor.key && hasCurrentManageAll();
            })
          }
          onAccessError={(error) => {
            if (activeEditorKey.current === editor.key) onAccessError(editor.guard, error);
          }}
          onSaved={() =>
            editor.guard.runIfCurrent(() => {
              if (activeEditorKey.current === editor.key) setEditorError(null);
            })
          }
          onOpenChange={(open) => {
            if (!open && activeEditorKey.current === editor.key) {
              editor.guard.runIfCurrent(closeEditor);
            }
          }}
          closeRequestRef={closeRequestRef}
          onServiceChange={(service) =>
            editor.guard.runIfCurrent(() => {
              if (activeEditorKey.current !== editor.key) return;
              closeEditor();
              initialized.current = true;
              setSelected(service);
            })
          }
        />
      ) : null}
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
