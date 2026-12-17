// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TenantBrand, TenantLogoTile } from '../components/app/tenant-brand';

afterEach(cleanup);

describe('TenantBrand', () => {
  it('shows the logo image with an empty alt and the tenant name', () => {
    const url = 'https://x.test/l.png';
    const { container } = render(<TenantBrand name="Spa Hoa Mai" logoUrl={url} />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe(url);
    expect(img!.getAttribute('alt')).toBe('');
    expect(screen.getByText('Spa Hoa Mai')).toBeTruthy();
  });

  it('shows initials when there is no logo', () => {
    const { container } = render(<TenantBrand name="Spa Hoa Mai" />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('HM')).toBeTruthy();
  });

  it('shows a store icon and a skeleton for an empty name', () => {
    const { container } = render(<TenantBrand />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).not.toContain('?');
    expect(container.textContent).toBe('');
    expect(container.querySelector('[class*="animate-pulse"]')).not.toBeNull();
  });

  it('falls back to initials when the logo fails and retries a new URL', () => {
    const url = 'https://x.test/l.png';
    const next = 'https://x.test/new.png';
    const { container, rerender } = render(<TenantBrand name="Spa Hoa Mai" logoUrl={url} />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img!);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('HM')).toBeTruthy();
    rerender(<TenantBrand name="Spa Hoa Mai" logoUrl={next} />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(next);
  });

  it('truncates a long tenant name with the full name in the title', () => {
    const long = 'Spa Hoa Mai '.repeat(8).trim();
    render(<TenantBrand name={long} />);
    const name = screen.getByText(long);
    expect(name.className).toContain('truncate');
    expect(name.getAttribute('title')).toBe(long);
  });
});

describe('TenantLogoTile', () => {
  it('shows the logo image with an empty alt', () => {
    const url = 'https://x.test/l.png';
    const { container } = render(<TenantLogoTile name="Spa Hoa Mai" logoUrl={url} />);
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.getAttribute('src')).toBe(url);
    expect(imgs[0]!.getAttribute('alt')).toBe('');
  });

  it('shows initials without a logo', () => {
    const { container } = render(<TenantLogoTile name="Spa Hoa Mai" />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('HM')).toBeTruthy();
  });

  it('shows only an icon without a name', () => {
    const { container } = render(<TenantLogoTile />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('falls back to initials when the logo fails and retries a new URL', () => {
    const { container, rerender } = render(
      <TenantLogoTile name="Spa Hoa Mai" logoUrl="https://x.test/l.png" />,
    );
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('HM')).toBeTruthy();
    rerender(<TenantLogoTile name="Spa Hoa Mai" logoUrl="https://x.test/new.png" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://x.test/new.png');
  });
});
