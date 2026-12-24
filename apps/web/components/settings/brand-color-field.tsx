'use client';
// The one brand colour field of the staff app (S21-05c, Q-87 default (a)): eight suggested swatches,
// the native colour picker and a hex code input, plus a light/dark preview of the palette the app
// will actually use. Shared by the spa form and the customer-portal brand form. `value` is the raw
// text, so a half-typed code stays visible; the caller decides what to send.
import {
  BRAND_COLORS,
  BRAND_HEX_PATTERN,
  brandPalette,
  LEGACY_BRAND_COLOR_HEX,
  type BrandTones,
} from '@spamkt/shared';
import { useTranslations } from 'use-intl';
import { Input } from '@/components/ui/input';

type Props = Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  allowEmpty?: boolean;
  hint?: string;
}>;

function PreviewChip({ tones, label }: Readonly<{ tones: BrandTones; label: string }>) {
  return (
    <span
      className="flex min-h-11 flex-1 items-center justify-center rounded-control p-2"
      style={{ backgroundColor: tones.soft }}
    >
      <span
        className="rounded-control px-3 py-1.5 text-sm font-medium"
        style={{ backgroundColor: tones.brand, color: tones.onBrand }}
      >
        {label}
      </span>
    </span>
  );
}

export function BrandColorField({ id, label, value, onChange, disabled, allowEmpty, hint }: Props) {
  const t = useTranslations('settings');
  const ok = (allowEmpty === true && value === '') || BRAND_HEX_PATTERN.test(value);
  const palette = ok && value !== '' ? brandPalette(value) : null;
  const focus =
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className="text-sm font-medium">{label}</legend>
      <div
        role="radiogroup"
        aria-label={t('brandColor.presets')}
        className="flex flex-wrap gap-x-4 gap-y-2"
      >
        {BRAND_COLORS.map((name) => {
          const hex = LEGACY_BRAND_COLOR_HEX[name];
          return (
            <label key={name} className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-preset`}
                value={hex}
                checked={value.toLowerCase() === hex}
                disabled={disabled}
                onChange={() => onChange(hex)}
                className={`size-4 accent-brand ${focus}`}
              />
              <span
                aria-hidden
                className="size-5 rounded-full border border-line"
                style={{ backgroundColor: hex }}
              />
              {t(`tenant.colors.${name}`)}
            </label>
          );
        })}
      </div>
      <div className="flex items-center gap-3">
        <input
          type="color"
          aria-label={t('brandColor.picker')}
          className={`h-11 w-14 shrink-0 rounded-control border border-line ${focus}`}
          value={ok && value !== '' ? value.toLowerCase() : LEGACY_BRAND_COLOR_HEX.pink}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
        <Input
          id={id}
          aria-label={t('brandColor.code')}
          value={value}
          disabled={disabled}
          aria-invalid={!ok}
          aria-describedby={ok ? undefined : `${id}-error`}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
      {ok ? null : (
        <p id={`${id}-error`} className="text-sm text-danger">
          {t('brandColor.invalid')}
        </p>
      )}
      {hint ? <p className="text-sm text-ink-muted">{hint}</p> : null}
      {palette ? (
        <>
          <div role="group" aria-label={t('brandColor.preview')} className="flex gap-2">
            <PreviewChip tones={palette.light} label={t('brandColor.sample')} />
            <PreviewChip tones={palette.dark} label={t('brandColor.sample')} />
          </div>
          {palette.darkened ? (
            <p className="text-sm text-ink-muted">
              {t('brandColor.willDarken', {
                from: value.toLowerCase(),
                to: palette.light.brand,
              })}
            </p>
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}
