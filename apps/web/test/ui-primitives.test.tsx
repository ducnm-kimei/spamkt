// @vitest-environment jsdom
// S1-17c: shadcn source primitives on the theme tokens (components/ui, lib/utils.ts). Labels here
// are test fixtures; screens take theirs from the Vietnamese catalog.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type React from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, buttonVariants, type ButtonSize } from '@/components/ui/button';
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
  it.each(
    (['default', 'outline', 'ghost', 'link', 'secondary'] as const).flatMap((variant) =>
      (['default', 'sm', 'lg', 'icon'] as const).map((size) => ({ variant, size })),
    ),
  )('uses demo control styles for $variant / $size', ({ variant, size }) => {
    const classes = buttonVariants({ variant, size }).split(' ');
    expect(classes).toEqual(
      expect.arrayContaining([
        'rounded-control',
        'font-semibold',
        'active:translate-y-px',
        'focus-visible:outline-3',
        'focus-visible:outline-offset-3',
        ...(size === 'icon'
          ? ['size-11']
          : size === 'lg'
            ? ['h-12']
            : size === 'sm'
              ? ['h-9', 'phone:h-11']
              : ['h-11']),
      ]),
    );
  });

  it('makes secondary an alias of outline and gives ghost the demo hover', () => {
    expect(buttonVariants({ variant: 'secondary' })).toBe(buttonVariants({ variant: 'outline' }));
    expect(buttonVariants({ variant: 'ghost' }).split(' ')).toEqual(
      expect.arrayContaining(['text-ink-muted', 'hover:bg-brand-soft', 'hover:text-brand']),
    );
  });

  it('is a native button that never submits a form unless asked to', async () => {
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    const forwarded: { type?: 'submit' | 'button' } = {};
    render(
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <Button>Lưu nháp</Button>
        {/* A wrapper forwarding an unset optional prop. */}
        <Button type={forwarded.type}>Xem trước</Button>
        <Button type="submit">Gửi</Button>
      </form>,
    );
    for (const name of ['Lưu nháp', 'Xem trước']) {
      const button = screen.getByRole('button', { name });
      expect(button.getAttribute('type')).toBe('button');
      await userEvent.click(button);
    }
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

  it('skips a disabled button with Tab and never runs its handler', async () => {
    const onClick = vi.fn();
    render(
      <>
        <Button disabled onClick={onClick}>
          Tắt
        </Button>
        <Button>Sau</Button>
      </>,
    );
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sau' }));
    await userEvent.click(screen.getByRole('button', { name: 'Tắt' }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('keeps an aria-disabled button focusable but inert: no click, key or form submission', async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <input aria-label="Ghi chú" />
        <Button type="submit" aria-disabled onClick={onClick}>
          Đang gửi…
        </Button>
      </form>,
    );
    const button = screen.getByRole('button', { name: 'Đang gửi…' });
    await userEvent.click(button);
    await userEvent.click(screen.getByRole('textbox', { name: 'Ghi chú' }));
    await userEvent.tab();
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    // Implicit submission: Enter in a field of the form.
    await userEvent.type(screen.getByRole('textbox', { name: 'Ghi chú' }), 'a{Enter}');
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-disabled')).toBe('true');
  });

  it('renders its child with asChild (a link keeps link semantics, no type)', async () => {
    const onClick = vi.fn((event: React.MouseEvent) => event.preventDefault());
    render(
      <Button asChild variant="outline" onClick={onClick}>
        <a href="/khach-hang">Khách hàng</a>
      </Button>,
    );
    const link = screen.getByRole('link', { name: 'Khách hàng' });
    expect(link.hasAttribute('type')).toBe(false);
    expect(link.hasAttribute('aria-disabled')).toBe(false);
    expect(link.className).toContain('border-line');
    expect(screen.queryByRole('button')).toBeNull();
    await userEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['disabled', { disabled: true }],
    ['aria-disabled', { 'aria-disabled': true }],
  ] as const)('with asChild and %s, marks the child inert and cancels navigation', (_, state) => {
    const onClick = vi.fn();
    render(
      <Button asChild onClick={onClick} {...state}>
        <a href="/khach-hang">Khách hàng</a>
      </Button>,
    );
    const link = screen.getByRole('link', { name: 'Khách hàng' });
    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(link.getAttribute('tabindex')).toBe('-1');
    expect(link.hasAttribute('disabled')).toBe(false);
    // fireEvent returns false when a handler called preventDefault: the browser would not navigate.
    expect(fireEvent.click(link)).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('styles variants with theme tokens, a visible focus outline and one disabled look', () => {
    expect(buttonVariants()).toContain('bg-brand');
    expect(buttonVariants()).toContain('focus-visible:outline-brand');
    expect(buttonVariants({ variant: 'outline' })).toContain('border-line');
    const base = buttonVariants().split(' ');
    for (const state of ['disabled', 'aria-disabled']) {
      expect(base).toEqual(
        expect.arrayContaining([`${state}:opacity-50`, `${state}:cursor-not-allowed`]),
      );
    }
    // No pointer-events-none on the button: it would hide the not-allowed cursor.
    expect(base).not.toContain('disabled:pointer-events-none');
    // A caller's className wins over the variant default.
    render(<Button className="bg-surface">Khác</Button>);
    const button = screen.getByRole('button', { name: 'Khác' });
    expect(button.classList.contains('bg-surface')).toBe(true);
    expect(button.classList.contains('bg-brand')).toBe(false);
  });

  it('requires a name on a native button that may be icon-only', () => {
    render(
      <Button size="icon" aria-label="Đóng">
        <svg aria-hidden="true" />
      </Button>,
    );
    expect(screen.getByRole('button', { name: 'Đóng' })).toBeTruthy();
    // Type-level checks: these elements are never rendered.
    // @ts-expect-error an icon button without aria-label / aria-labelledby does not compile
    const unnamed = <Button size="icon" />;
    const forward = (size: ButtonSize) => [
      // A forwarded ButtonSize compiles with a name, without a cast...
      <Button key="a" size={size} aria-label="Đóng" />,
      <Button key="b" size={size} aria-labelledby="title" />,
      // ...and with asChild, where the child carries the name.
      <Button key="c" asChild size={size}>
        <a href="/" aria-label="Trang chủ" />
      </Button>,
      // @ts-expect-error a forwarded ButtonSize may be 'icon', so a native button needs a name
      <Button key="d" size={size} />,
    ];
    expect([unnamed, ...forward('sm')]).toHaveLength(5);
  });
});

describe('Input', () => {
  it('uses a 44 px control with a thick danger border when invalid', () => {
    render(<Input aria-label="Tên" aria-invalid />);
    expect(screen.getByRole('textbox').className.split(' ')).toEqual(
      expect.arrayContaining([
        'h-11',
        'rounded-control',
        'focus-visible:outline-3',
        'focus-visible:outline-offset-3',
        'aria-invalid:border-2',
        'aria-invalid:border-danger',
      ]),
    );
  });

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

  it('keeps 16 px text unless the primary pointer is fine, whatever the width', () => {
    render(<Input aria-label="Tên" />);
    const classes = screen.getByRole('textbox', { name: 'Tên' }).className.split(' ');
    expect(classes).toEqual(expect.arrayContaining(['text-base', 'pointer-fine:text-sm']));
    expect(classes.some((name) => /^(sm|md|lg|xl):text-/.test(name))).toBe(false);
  });

  it('keeps native disabled behaviour: not focusable, not editable', async () => {
    render(<Input aria-label="Tên" disabled defaultValue="Lan" />);
    await userEvent.tab();
    expect(document.activeElement).toBe(document.body);
    await userEvent.type(screen.getByRole('textbox', { name: 'Tên' }), 'x');
    expect((screen.getByRole('textbox', { name: 'Tên' }) as HTMLInputElement).value).toBe('Lan');
  });
});
