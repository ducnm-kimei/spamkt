'use client';
// S15-11a: "Zalo phục vụ cơ sở …": the channel.connect holder picks, per branch, which active Zalo
// accounts serve it and which one is the default (PUT /channel-accounts/branch-links/{branchId}).
// Display only: the API checks channel.connect and its scope (invariant 3).
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { channelErrorKey } from '@/lib/channel/errors';
import {
  useUpdateBranchLinks,
  type ChannelAccount,
  type ChannelBranchLinks,
} from '@/lib/channel/queries';

export interface PickerState {
  checked: string[];
  defaultId: string | null;
}

/** The accounts serving a branch now: its links entry, or the home branch for an account without one. */
export const initialPickerState = (
  branchId: string,
  accounts: readonly ChannelAccount[],
  links: readonly ChannelBranchLinks[],
): PickerState => {
  const linksOf = new Map(links.map((item) => [item.channelAccountId, item.branches]));
  const checked: string[] = [];
  let defaultId: string | null = null;
  for (const account of accounts) {
    const list = linksOf.get(account.id);
    const link =
      list === undefined
        ? account.branchId === branchId
          ? { isDefault: false }
          : null
        : (list.find((item) => item.branchId === branchId) ?? null);
    if (link === null) continue;
    checked.push(account.id);
    if (link.isDefault) defaultId = account.id;
  }
  return fixDefault({ checked, defaultId });
};

/** The default must be one of the checked accounts; with none checked it is null, with one it is that one. */
export const fixDefault = ({ checked, defaultId }: PickerState): PickerState => {
  if (checked.length === 0) return { checked, defaultId: null };
  if (defaultId !== null && checked.includes(defaultId)) return { checked, defaultId };
  return { checked, defaultId: checked[0] ?? null };
};

export const toggleAccount = (state: PickerState, id: string): PickerState =>
  fixDefault({
    checked: state.checked.includes(id)
      ? state.checked.filter((item) => item !== id)
      : [...state.checked, id],
    defaultId: state.defaultId,
  });

export function BranchZaloPicker({
  branch,
  accounts,
  links,
  open,
  onClose,
}: Readonly<{
  branch: { id: string; name: string };
  accounts: readonly ChannelAccount[];
  links: readonly ChannelBranchLinks[];
  open: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('channel');
  const errorId = useId();
  const update = useUpdateBranchLinks();
  const [state, setState] = useState(() => initialPickerState(branch.id, accounts, links));
  const nameOf = (account: ChannelAccount) => account.displayName ?? t('branchPicker.unnamed');
  const save = () => {
    if (update.isPending) return;
    update.mutate(
      {
        branchId: branch.id,
        channelAccountIds: state.checked,
        defaultChannelAccountId: state.defaultId,
      },
      { onSuccess: onClose },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t('branchPicker.title', { branch: branch.name })}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('branchPicker.cancel')}
          </Button>
          <Button disabled={update.isPending} onClick={save}>
            {t('branchPicker.save')}
          </Button>
        </>
      }
    >
      <p className="text-sm">{t('branchPicker.intro')}</p>
      {accounts.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('branchPicker.empty')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <fieldset className="flex flex-col gap-1">
            <legend className="text-sm font-medium">{t('branchPicker.accounts')}</legend>
            {accounts.map((account) => (
              <label key={account.id} className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-5"
                  checked={state.checked.includes(account.id)}
                  disabled={update.isPending}
                  onChange={() => setState((prev) => toggleAccount(prev, account.id))}
                />
                <span className="flex flex-wrap gap-x-2">
                  <span>{nameOf(account)}</span>
                  <span className="text-ink-muted">
                    {t(`state.${account.sessionState}` as const)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="flex flex-col gap-1" disabled={state.checked.length === 0}>
            <legend className="text-sm font-medium">{t('branchPicker.defaultLegend')}</legend>
            {accounts
              .filter((account) => state.checked.includes(account.id))
              .map((account) => (
                <label key={account.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="branch-zalo-default"
                    className="size-5"
                    aria-label={t('branchPicker.defaultLabel', { account: nameOf(account) })}
                    checked={state.defaultId === account.id}
                    disabled={update.isPending}
                    onChange={() => setState({ checked: state.checked, defaultId: account.id })}
                  />
                  <span>{nameOf(account)}</span>
                </label>
              ))}
          </fieldset>
        </div>
      )}
      {update.isError ? (
        <FormError id={errorId}>{t(`errors.${channelErrorKey(update.error)}` as const)}</FormError>
      ) : null}
    </Dialog>
  );
}
