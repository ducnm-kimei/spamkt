// @vitest-environment jsdom
// S30-03b: the package line picker of the walk-in dialog.
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WalkInPackageLines } from '../components/appointments/walk-in-package-lines';
import { todayInVietnam } from '../lib/appointments/model';
import type { WalkInLine } from '../lib/appointments/walk-in';
import { renderScreen, uid } from './helpers/api-harness';

afterEach(cleanup);

const line = (n: number, over: Partial<WalkInLine> = {}): WalkInLine => ({
  itemId: uid(n),
  packageTitle: `Gói ${n}`,
  serviceId: uid(n + 100),
  serviceName: `Dịch vụ ${n}`,
  remaining: 4,
  expiresOn: null,
  blocked: null,
  branchName: null,
  ...over,
});
const show = (lines: WalkInLine[], value: string | null = null, disabled = false) => {
  const onChange = vi.fn<(value: string) => void>();
  renderScreen(
    <WalkInPackageLines lines={lines} value={value} onChange={onChange} disabled={disabled} />,
  );
  return onChange;
};
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name });

describe('WalkInPackageLines', () => {
  it('shows the sessions left and the expiry', () => {
    show([line(1, { expiresOn: '2027-03-31' }), line(2, { remaining: null })]);
    expect(screen.getByRole('group', { name: 'Gói đã mua' })).toBeTruthy();
    expect(screen.getByText('Còn 4 buổi')).toBeTruthy();
    expect(screen.getByText('Hạn 31/03/2027')).toBeTruthy();
    expect(screen.getByText('Không giới hạn số buổi')).toBeTruthy();
    expect(screen.getByText('Không có hạn')).toBeTruthy();
    expect(screen.queryByText('Khách không có gói còn buổi.')).toBeNull();
  });

  it('warns only about a line that expires soon', () => {
    show([line(1, { expiresOn: todayInVietnam() }), line(2, { expiresOn: '2099-01-01' })]);
    expect(screen.getAllByText('Sắp hết hạn')).toHaveLength(1);
  });

  it('disables a blocked line and says why', async () => {
    const onChange = show([
      line(1, { blocked: 'branch', branchName: 'Cơ sở Q3' }),
      line(2, { blocked: 'service' }),
    ]);
    expect(radio(/Dịch vụ 1/).disabled).toBe(true);
    expect(screen.getByText('Chỉ dùng tại Cơ sở Q3')).toBeTruthy();
    expect(radio(/Dịch vụ 2/).disabled).toBe(true);
    expect(screen.getByText('Cơ sở chưa bật dịch vụ')).toBeTruthy();
    await userEvent.click(radio(/Dịch vụ 1/));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reports the chosen item, or none for the last row', async () => {
    const onChange = show([line(1), line(2)]);
    const radios = screen.getAllByRole<HTMLInputElement>('radio');
    expect(radios.map((input) => input.checked)).toEqual([false, false, false]);
    await userEvent.click(radio(/Dịch vụ 2/));
    expect(onChange).toHaveBeenLastCalledWith(uid(2));
    await userEvent.click(radios[2]!);
    expect(onChange).toHaveBeenLastCalledWith('none');
    expect(radio(/Không chọn gói/)).toBe(radios[2]);
  });

  it('checks only the row of the current value', () => {
    show([line(1), line(2)], uid(2));
    const checked = screen.getAllByRole<HTMLInputElement>('radio').map((input) => input.checked);
    expect(checked).toEqual([false, true, false]);
  });

  it('keeps the none row when there are no lines', () => {
    show([], 'none');
    expect(screen.getByText('Khách không có gói còn buổi.')).toBeTruthy();
    expect(radio(/Không chọn gói/).checked).toBe(true);
  });

  it('disables every row', () => {
    show([line(1)], null, true);
    // A disabled fieldset disables its controls without setting their own `disabled` property.
    expect(screen.getAllByRole('radio').every((input) => input.matches(':disabled'))).toBe(true);
  });
});
