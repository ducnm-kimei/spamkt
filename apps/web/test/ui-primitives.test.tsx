// @vitest-environment jsdom
// S1-17c: shadcn source primitives on the theme tokens (components/ui, lib/utils.ts). Labels here
// are test fixtures; screens take theirs from the Vietnamese catalog.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

afterEach(cleanup);

describe('cn', () => {
  it('lets a later utility replace a conflicting earlier one, token names included', () => {
    expect(cn('bg-brand text-brand-ink text-sm', 'bg-surface text-ink')).toBe(
      'text-sm bg-surface text-ink',
    );
    expect(cn('px-4', false, undefined, 'px-2')).toBe('px-2');
  });
});

describe('Button', () => {
  it('is a native button that never submits a form unless asked to', async () => {
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <Button>Lưu nháp</Button>
        <Button type="submit">Gửi</Button>
      </form>,
    );
    const draft = screen.getByRole('button', { name: 'Lưu nháp' });
    expect(draft.getAttribute('type')).toBe('button');
    await userEvent.click(draft);
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('is reachable with Tab and activated with Enter and Space', async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Duyệt</Button>);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Duyệt' }));
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('skips a disabled button but keeps an aria-disabled one focusable', async () => {
    const onClick = vi.fn();
    render(
      <>
        <Button disabled onClick={onClick}>
          Tắt
        </Button>
        <Button aria-disabled>Đang gửi…</Button>
      </>,
    );
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Đang gửi…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Tắt' }));
    expect(onClick).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Đang gửi…' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
  });

  it('renders its child with asChild (a link keeps link semantics, no type)', () => {
    render(
      <Button asChild variant="outline">
        <a href="/khach-hang">Khách hàng</a>
      </Button>,
    );
    const link = screen.getByRole('link', { name: 'Khách hàng' });
    expect(link.hasAttribute('type')).toBe(false);
    expect(link.className).toContain('border-line');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('styles variants with theme tokens and a visible keyboard focus outline', () => {
    expect(buttonVariants()).toContain('bg-brand');
    expect(buttonVariants()).toContain('focus-visible:outline-brand');
    expect(buttonVariants({ variant: 'outline' })).toContain('border-line');
    // A caller's className wins over the variant default.
    render(<Button className="bg-surface">Khác</Button>);
    const button = screen.getByRole('button', { name: 'Khác' });
    expect(button.classList.contains('bg-surface')).toBe(true);
    expect(button.classList.contains('bg-brand')).toBe(false);
  });

  it('requires a name on an icon-only button', () => {
    render(
      <Button size="icon" aria-label="Đóng">
        <svg aria-hidden="true" />
      </Button>,
    );
    expect(screen.getByRole('button', { name: 'Đóng' })).toBeTruthy();
    // @ts-expect-error an icon button without aria-label / aria-labelledby does not compile
    const unnamed = <Button size="icon" />;
    expect(unnamed).toBeTruthy();
  });
});

describe('Input', () => {
  it('is named by its label and described by its error text', async () => {
    render(
      <>
        <label htmlFor="phone">Số điện thoại</label>
        <Input id="phone" inputMode="tel" aria-invalid aria-describedby="phone-error" />
        <p id="phone-error">Số điện thoại chưa đúng.</p>
      </>,
    );
    const input = screen.getByRole('textbox', {
      name: 'Số điện thoại',
      description: 'Số điện thoại chưa đúng.',
    });
    expect(input.getAttribute('type')).toBe('text');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await userEvent.type(input, '0901');
    expect((input as HTMLInputElement).value).toBe('0901');
  });

  it('keeps native disabled behaviour: not focusable, not editable', async () => {
    render(<Input aria-label="Tên" disabled defaultValue="Lan" />);
    await userEvent.tab();
    expect(document.activeElement).toBe(document.body);
    await userEvent.type(screen.getByRole('textbox', { name: 'Tên' }), 'x');
    expect((screen.getByRole('textbox', { name: 'Tên' }) as HTMLInputElement).value).toBe('Lan');
  });
});
