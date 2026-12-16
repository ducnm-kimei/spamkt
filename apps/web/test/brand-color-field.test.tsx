// @vitest-environment jsdom
// S21-05c: the one brand colour field shared by the spa form and the portal brand form.
import { brandPalette, LEGACY_BRAND_COLOR_HEX as LEGACY } from '@spamkt/shared';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrandColorField } from '../components/settings/brand-color-field';
import { renderScreen } from './helpers/api-harness';

afterEach(cleanup);

const ERROR = 'Nhập mã màu gồm # và 6 ký tự thập lục phân.';
// A colour that fails 4.5:1 against white text, so brandPalette darkens it.
const PALE = `#${'f'.repeat(6)}`;

function Harness({
  initial,
  onChange,
  disabled,
  allowEmpty,
  hint,
}: Readonly<{
  initial: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  allowEmpty?: boolean;
  hint?: string;
}>) {
  const [value, setValue] = useState(initial);
  return (
    <BrandColorField
      id="brand"
      label="Màu thương hiệu"
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
      disabled={disabled}
      allowEmpty={allowEmpty}
      hint={hint}
    />
  );
}

const colourInput = () => screen.getByLabelText('Chọn màu') as HTMLInputElement;
const codeInput = () => screen.getByLabelText('Mã màu') as HTMLInputElement;

describe('BrandColorField', () => {
  it('checks the preset matching the value ignoring case, with no error and no darkening note', () => {
    renderScreen(<Harness initial={LEGACY.teal.toUpperCase()} />);
    expect((screen.getByRole('radio', { name: 'Xanh ngọc' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(codeInput().getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.queryByText(/Màu sẽ được làm tối/)).toBeNull();
    expect(screen.getByRole('group', { name: 'Xem trước nền sáng và nền tối' })).toBeTruthy();
  });

  it('reports the preset hex when a preset is clicked', async () => {
    const onChange = vi.fn();
    renderScreen(<Harness initial={LEGACY.teal} onChange={onChange} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Tím' }));
    expect(onChange).toHaveBeenLastCalledWith(LEGACY.violet);
    expect(codeInput().value).toBe(LEGACY.violet);
  });

  it('passes typed text as is and a picked colour as lowercase hex', () => {
    const onChange = vi.fn();
    renderScreen(<Harness initial={LEGACY.teal} onChange={onChange} />);
    fireEvent.change(codeInput(), { target: { value: LEGACY.blue.toUpperCase() } });
    expect(onChange).toHaveBeenLastCalledWith(LEGACY.blue.toUpperCase());
    fireEvent.change(colourInput(), { target: { value: LEGACY.red.toUpperCase() } });
    expect(onChange).toHaveBeenLastCalledWith(LEGACY.red);
  });

  it.each([`#${'12345'}`, '', 'teal'])(
    'marks %j invalid, links the error and falls back to pink in the picker',
    (value) => {
      renderScreen(<Harness initial={value} />);
      const input = codeInput();
      expect(input.getAttribute('aria-invalid')).toBe('true');
      const error = screen.getByText(ERROR);
      expect(input.getAttribute('aria-describedby')).toBe(error.id);
      expect(colourInput().value).toBe(LEGACY.pink);
      expect(screen.queryByRole('group', { name: 'Xem trước nền sáng và nền tối' })).toBeNull();
    },
  );

  it('accepts an empty value when allowEmpty, with no error and no preview', () => {
    renderScreen(<Harness initial="" allowEmpty />);
    expect(codeInput().getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.queryByRole('group', { name: 'Xem trước nền sáng và nền tối' })).toBeNull();
    expect(colourInput().value).toBe(LEGACY.pink);
  });

  it('announces the darkened shade only for a colour that fails contrast', () => {
    const { unmount } = renderScreen(<Harness initial={PALE} />);
    const to = brandPalette(PALE).light.brand;
    expect(
      screen.getByText(`Màu sẽ được làm tối để chữ trắng đọc rõ: ${PALE} → ${to}`),
    ).toBeTruthy();
    unmount();
    renderScreen(<Harness initial={LEGACY.teal} />);
    expect(screen.queryByText(/Màu sẽ được làm tối/)).toBeNull();
  });

  it('disables every input and shows the hint', () => {
    renderScreen(<Harness initial={LEGACY.teal} disabled hint="Cần quyền" />);
    expect(screen.getByRole('group', { name: 'Màu thương hiệu' }).hasAttribute('disabled')).toBe(
      true,
    );
    for (const input of [...screen.getAllByRole('radio'), colourInput(), codeInput()]) {
      expect((input as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByText('Cần quyền')).toBeTruthy();
  });
});
