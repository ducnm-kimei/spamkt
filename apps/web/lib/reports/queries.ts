'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  customerBalanceReportSchema,
  customerDebtReportSchema,
  returnsConversionsReportSchema,
  revenueReportSchema,
} from '@spamkt/shared';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { campaignTotalsParams, validateRange, type ReportFilters } from './model';

export function useAppointmentReport(filters: ReportFilters, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['reports', 'appointments', filters],
    enabled: enabled && validateRange(filters.from, filters.to) === 'ok',
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: () =>
      unwrap(
        session.api().GET('/reports/appointments', {
          params: {
            query: {
              ...(filters.from ? { from: filters.from } : {}),
              ...(filters.to ? { to: filters.to } : {}),
              ...(filters.branch ? { branchIds: filters.branch } : {}),
              ...(filters.performer ? { performerUserId: filters.performer } : {}),
            },
          },
        }),
      ),
  });
}

export function useCampaignTotals(filters: ReportFilters, enabled: boolean) {
  const session = useAuthSession();
  const params = campaignTotalsParams(filters);
  return useQuery({
    queryKey: ['reports', 'campaigns', params],
    enabled,
    staleTime: 30_000,
    retry: false,
    queryFn: () => unwrap(session.api().GET('/reports/campaigns', { params: { query: params } })),
  });
}

export function useRevenueReport(filters: ReportFilters, enabled: boolean, permissionsKey: string) {
  const session = useAuthSession();
  const { from, to, branch } = filters;
  return useQuery({
    queryKey: ['reports', 'revenue', from ?? null, to ?? null, branch ?? null, permissionsKey],
    enabled: enabled && validateRange(from, to) === 'ok',
    staleTime: 30_000,
    retry: false,
    queryFn: async () =>
      revenueReportSchema.parse(
        await unwrap(
          session.api().GET('/reports/revenue', {
            params: {
              query: {
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
                ...(branch ? { branchIds: branch } : {}),
              },
            },
          }),
        ),
      ),
  });
}

export function useCustomerBalanceReport(
  filters: ReportFilters,
  enabled: boolean,
  permissionsKey: string,
) {
  const session = useAuthSession();
  const { from, to, branch } = filters;
  return useQuery({
    queryKey: [
      'reports',
      'customer-balance',
      from ?? null,
      to ?? null,
      branch ?? null,
      permissionsKey,
    ],
    enabled: enabled && validateRange(from, to) === 'ok',
    staleTime: 30_000,
    retry: false,
    queryFn: async () =>
      customerBalanceReportSchema.parse(
        await unwrap(
          session.api().GET('/reports/customer-balance', {
            params: {
              query: {
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
                ...(branch ? { branchIds: branch } : {}),
              },
            },
          }),
        ),
      ),
  });
}

export function useReturnsConversionsReport(
  filters: ReportFilters,
  enabled: boolean,
  permissionsKey: string,
) {
  const session = useAuthSession();
  const { from, to, branch } = filters;
  return useQuery({
    queryKey: [
      'reports',
      'returns-conversions',
      from ?? null,
      to ?? null,
      branch ?? null,
      permissionsKey,
    ],
    enabled: enabled && validateRange(from, to) === 'ok',
    staleTime: 30_000,
    retry: false,
    queryFn: async () =>
      returnsConversionsReportSchema.parse(
        await unwrap(
          session.api().GET('/reports/returns-conversions', {
            params: {
              query: {
                ...(from ? { from } : {}),
                ...(to ? { to } : {}),
                ...(branch ? { branchIds: branch } : {}),
              },
            },
          }),
        ),
      ),
  });
}

/** Totals only: one row is requested and the screen never reads it. */
export function useCustomerDebt(filters: ReportFilters, enabled: boolean, permissionsKey: string) {
  const session = useAuthSession();
  const { from, to, branch } = filters;
  return useQuery({
    queryKey: ['reports', 'debt', to ?? null, branch ?? null, permissionsKey],
    enabled: enabled && validateRange(from, to) === 'ok',
    staleTime: 30_000,
    retry: false,
    queryFn: async () =>
      customerDebtReportSchema.parse(
        await unwrap(
          session.api().GET('/reports/customer-debt', {
            params: {
              query: {
                limit: 1,
                ...(to ? { asOf: to } : {}),
                ...(branch ? { branchIds: branch } : {}),
              },
            },
          }),
        ),
      ),
  });
}
