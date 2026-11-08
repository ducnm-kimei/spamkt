// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { createRef, type ComponentProps } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthFrame } from '../components/auth/auth-frame';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

function renderFrame(props: Partial<ComponentProps<typeof AuthFrame>> = {}) {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <AuthFrame title="Đăng nhập" {...props}>
        {props.children ?? <form aria-label="Authentication fields" />}
      </AuthFrame>
    </IntlProvider>,
  );
}

afterEach(cleanup);

describe('AuthFrame', () => {
  it('has one functional h1 and keeps the hero sentence out of the heading outline', () => {
    renderFrame();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Đăng nhập');
    expect(screen.getByText('Chăm sóc bằng sự thấu hiểu.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Chăm sóc bằng sự thấu hiểu.' })).toBeNull();
  });

  it('attaches titleRef to the focusable h1', () => {
    const titleRef = createRef<HTMLHeadingElement>();
    renderFrame({ title: 'Nhập mã xác thực', titleRef });
    const heading = screen.getByRole('heading', { level: 1, name: 'Nhập mã xác thực' });
    expect(titleRef.current).toBe(heading);
    titleRef.current?.focus();
    expect(document.activeElement).toBe(heading);
  });

  it('provides an accessible theme toggle and renders children in main', () => {
    renderFrame();
    expect(screen.getByRole('button', { name: /^Giao diện:/ })).toBeTruthy();
    expect(within(screen.getByRole('main')).getByRole('form')).toBeTruthy();
  });

  it('keeps sibling children in a vertical flex container with 16px spacing', () => {
    renderFrame({
      children: (
        <>
          <p role="alert">Link không còn hiệu lực</p>
          <a href="/dang-nhap">Đến trang đăng nhập</a>
        </>
      ),
    });
    const error = screen.getByRole('alert');
    const link = screen.getByRole('link', { name: 'Đến trang đăng nhập' });
    const wrapper = error.parentElement;
    expect(wrapper).toBe(link.parentElement);
    expect(wrapper?.tagName).toBe('DIV');
    expect(wrapper?.classList.contains('flex')).toBe(true);
    expect(wrapper?.classList.contains('flex-col')).toBe(true);
    expect(wrapper?.classList.contains('gap-4')).toBe(true);
    expect(screen.getByRole('main').contains(wrapper)).toBe(true);
  });

  it('shows the welcome badge and lead for the password step', () => {
    renderFrame({ welcome: true });
    expect(screen.getByText('Chào mừng trở lại')).toBeTruthy();
    expect(screen.getByText('Đăng nhập để vào không gian làm việc của spa.')).toBeTruthy();
  });

  it('omits welcome copy on other authentication steps', () => {
    renderFrame();
    expect(screen.queryByText('Chào mừng trở lại')).toBeNull();
    expect(screen.queryByText('Đăng nhập để vào không gian làm việc của spa.')).toBeNull();
  });

  it('does not include tenant names, demo controls or platform login links', () => {
    const { container } = renderFrame({ welcome: true });
    for (const text of ['Lavender', 'Super Admin', 'Dữ liệu giả']) {
      expect(container.textContent).not.toContain(text);
    }
    expect(container.querySelector('select')).toBeNull();
  });
});
