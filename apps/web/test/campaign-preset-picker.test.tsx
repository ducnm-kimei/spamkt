// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CampaignPresetPicker } from '../components/campaign/campaign-preset-picker';
import { renderScreen } from './helpers/api-harness';

afterEach(cleanup);
const view = (onPick = vi.fn()) => {
  renderScreen(<CampaignPresetPicker onPick={onPick} />);
  return onPick;
};

describe('campaign preset picker', () => {
  it('lists the five templates and picks one', async () => {
    const onPick = view();
    expect(screen.getAllByRole('button', { name: /^Dùng mẫu / })).toHaveLength(5);
    await userEvent.click(screen.getByRole('button', { name: 'Dùng mẫu Chúc mừng sinh nhật' }));
    expect(onPick).toHaveBeenCalledWith('birthday');
  });
  it('lets the user start from scratch', async () => {
    const onPick = view();
    await userEvent.click(screen.getByRole('button', { name: 'Tự tạo từ đầu' }));
    expect(onPick).toHaveBeenCalledWith('custom');
  });
});
