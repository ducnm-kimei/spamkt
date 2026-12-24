// @vitest-environment jsdom
import { brandPalette, contrastRatio, PORTAL_DEFAULT_BRAND } from '@spamkt/shared';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { PortalPreview } from '../components/settings/portal/portal-preview';
import { brandColors } from '../lib/generated/brand-colors';
import { json, mockApi, ownerMe, renderScreen } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const cssBackground = (colour: string) => {
  const element = document.createElement('div');
  element.style.background = colour;
  return element.style.background;
};
const computedHex = (colour: string) => {
  const channels = colour.match(/\d+/g) ?? [];
  expect(channels).toHaveLength(3);
  return `#${channels.map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;
};

describe('portal preview', () => {
  const defaultTones = brandPalette(PORTAL_DEFAULT_BRAND).light;
  it.each(
    [defaultTones.deep, defaultTones.onBrand].flatMap((staffInk) =>
      [PORTAL_DEFAULT_BRAND, brandColors.light.surface, defaultTones.deep].map((primaryColor) => ({
        staffInk,
        primaryColor,
      })),
    ),
  )(
    'keeps title contrast AA with brand $primaryColor and inherited ink $staffInk',
    ({ staffInk, primaryColor }) => {
      // Model staff theme inheritance without depending on Tailwind in jsdom.
      renderScreen(
        <div style={{ color: staffInk }}>
          <PortalPreview
            displayName="Contrast spa"
            intro=""
            primaryColor={primaryColor}
            logoUrl={null}
            coverUrl={null}
          />
        </div>,
      );
      const preview = screen.getByRole('region', { name: 'Xem trước app khách' });
      const title = within(preview).getByText('Contrast spa');
      const foreground = computedHex(getComputedStyle(title).color);
      const background = computedHex(getComputedStyle(title.closest('header')!).backgroundColor);
      expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('uses the current draft and saved colour fallback without calling customer APIs', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/me')
        return json({
          ...ownerMe,
          permissions: {
            'portal.settings': { all: true, branchIds: [], assigned: false, own: false },
            'tenant.settings': { all: true, branchIds: [], assigned: false, own: false },
          },
        });
      if (c.path === '/portal-settings')
        return json({
          settings: {
            version: 3,
            enabled: false,
            displayName: 'Saved spa',
            intro: null,
            primaryColor: brandColors.light.brand,
            showPrices: false,
            visitReminderText: null,
            senderChannelAccountId: null,
            consentTextVersion: null,
            termsVersion: null,
            clinicalDefaultPhotosVisible: true,
            clinicalDefaultNotesVisible: false,
            logoUrl: null,
            coverUrl: null,
          },
          branches: [],
          services: [],
          packages: [],
          products: [],
          warnings: [],
        });
      return undefined;
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Draft spa' },
    });
    fireEvent.change(screen.getByLabelText('Giới thiệu'), {
      target: { value: 'Draft introduction' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
    expect(screen.getByRole('button', { name: 'Xem trước' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    const preview = screen.getByRole('region', { name: 'Xem trước app khách' });
    expect(within(preview).getByText('Draft spa')).toBeTruthy();
    expect(within(preview).getByText('Draft introduction')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Mã màu'), {
      target: { value: brandColors.dark.brand },
    });
    const header = within(preview).getByText('Draft spa').closest('header')!;
    expect(header.style.background).toBe(
      cssBackground(brandPalette(brandColors.dark.brand).light.soft),
    );
    fireEvent.change(screen.getByLabelText('Mã màu'), { target: { value: 'invalid' } });
    expect(header.style.background).toBe(
      cssBackground(brandPalette(brandColors.light.brand).light.soft),
    );
    expect(within(preview).queryByRole('button')).toBeNull();
    expect(within(preview).queryByRole('link')).toBeNull();
    expect(calls.some((c) => c.path.includes('/portal/'))).toBe(false);
  });

  it('renders supplied assets and safely falls back for an invalid colour', () => {
    renderScreen(
      <PortalPreview
        displayName="Spa"
        intro="Welcome"
        primaryColor="invalid"
        logoUrl="https://storage.test/logo"
        coverUrl="https://storage.test/cover"
      />,
    );
    const preview = screen.getByRole('region', { name: 'Xem trước app khách' });
    expect(within(preview).getByRole('img', { name: 'Logo' }).getAttribute('src')).toBe(
      'https://storage.test/logo',
    );
    expect(within(preview).getByRole('img', { name: 'Ảnh bìa' }).getAttribute('src')).toBe(
      'https://storage.test/cover',
    );
    for (const name of ['Đặt lịch', 'Gọi spa', 'Zalo spa'])
      expect(within(preview).getByText(name).tagName).toBe('SPAN');
  });
});
