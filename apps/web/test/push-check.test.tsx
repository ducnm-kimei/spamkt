// S0-11f: the /push-check page (server gate) and its view. The view renders given states; the
// actions it triggers are tested in dev-push-actions.test.ts. Nothing reaches a push service.
import { createECDH, randomBytes } from 'node:crypto';
import { isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../messages/vi.json';
import PushCheckPage from '../app/push-check/page';
import { I18nProvider } from '../lib/i18n-provider';
import { PushCheckView, type PushCheckViewProps } from '../app/push-check/push-check-client';
import type { Registration } from '../lib/use-dev-push';

const t = messages.pushCheck;
const VAPID = createECDH('prime256v1').generateKeys('base64url');
const REGISTRATION: Registration = {
  handle: randomBytes(32).toString('base64url'),
  expiresAt: '2099-01-01T00:00:00.000Z',
  endpoint: 'https://fcm.googleapis.com/fcm/send/demo',
};

afterEach(() => {
  vi.unstubAllEnvs();
});

// --- page and view -------------------------------------------------------------------------------

const view = (props: Partial<PushCheckViewProps> = {}) =>
  renderToStaticMarkup(
    <I18nProvider now={new Date()}>
      <PushCheckView
        state={{ support: { ok: true }, existing: false }}
        configured
        opened={false}
        onRegister={() => undefined}
        onTest={() => undefined}
        {...props}
      />
    </I18nProvider>,
  );
const escaped = (text: string) => renderToStaticMarkup(<>{text}</>);

describe('PushCheckView', () => {
  it('renders a polite live status and the three install guides', () => {
    const html = view();
    expect(html).toContain('role="status" aria-live="polite"');
    expect(html).toContain(escaped(t.support.ok));
    for (const guide of [t.guide.android, t.guide.ios, t.guide.desktop]) {
      expect(html).toContain(escaped(guide.title));
    }
    expect(html).toContain(escaped(t.warning));
  });

  it('shows no action before the browser is checked, nor without a VAPID key', () => {
    const checking = view({ state: { support: null, existing: false } });
    expect(checking).toContain(escaped(t.checking));
    expect(checking).not.toContain('<button');
    const off = view({ configured: false });
    expect(off).toContain(escaped(t.notConfigured));
    expect(off).not.toContain('<button');
  });

  it.each(['ios_needs_install', 'denied'] as const)(
    'keeps both buttons mounted but inactive when push is unavailable (%s)',
    (reason) => {
      // A refused prompt turns support into 'denied' right after the tap: the pressed button must
      // stay in the DOM so keyboard focus does not fall back to <body>.
      const html = view({ state: { support: { ok: false, reason }, existing: false } });
      expect(html).toContain(escaped(t.support[reason]));
      expect(html.match(/<button[^>]*aria-disabled="true"/g)).toHaveLength(2);
    },
  );

  it('announces that registering comes first when "send test" has no registration', () => {
    const html = view({
      needsRegistration: true,
      state: { support: { ok: true }, existing: true, outcome: 'sent' },
    });
    expect(html).toMatch(
      new RegExp(
        `aria-live="polite"[^>]*>${escaped(t.needsRegistration).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<`,
      ),
    );
  });

  it('hides the "notification opened" banner once the page says it should', () => {
    expect(view({ opened: true })).toContain(escaped(t.opened));
    expect(view({ opened: false })).not.toContain(escaped(t.opened));
  });

  it('keeps the test button inactive until registered, and both while pending', () => {
    const idle = view({ state: { support: { ok: true }, existing: true } });
    expect(idle).toContain(escaped(t.existing));
    expect(idle.match(/aria-disabled="true"/g)).toHaveLength(1);
    const pending = view({
      state: {
        support: { ok: true },
        existing: true,
        registration: REGISTRATION,
        pending: 'register',
      },
    });
    expect(pending).toContain(escaped(t.actions.registering));
    expect(pending.match(/aria-disabled="true"/g)).toHaveLength(2);
    expect(pending).not.toContain(' disabled=""'); // focus stays on the pressed button
  });

  it('shows the outcome, the registration expiry and the opened notification', () => {
    const html = view({
      opened: true,
      state: { support: { ok: true }, existing: true, registration: REGISTRATION, outcome: 'sent' },
    });
    expect(html).toContain(escaped(t.outcome.sent));
    expect(html).toContain(escaped(t.opened));
    expect(html).toMatch(/07:00 1\/1\/2099/); // UTC midnight shown in Asia/Ho_Chi_Minh
  });
});

describe('/push-check page', () => {
  const render = (id?: string) =>
    PushCheckPage({ searchParams: Promise.resolve(id === undefined ? {} : { id }) } as never);

  it.each(['production', 'test'])('is a 404 when NODE_ENV is %s', async (nodeEnv) => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('PUSH_VAPID_PUBLIC_KEY', VAPID);
    await expect(render()).rejects.toMatchObject({ digest: expect.stringMatching(/404/) });
  });

  it('passes only the public key and whether a test notification was opened', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PUSH_VAPID_PUBLIC_KEY', VAPID);
    vi.stubEnv('PUSH_VAPID_SUBJECT', 'mailto:dev@spa.vn');
    vi.stubEnv('PUSH_VAPID_PRIVATE_KEY_FILE', '/run/secrets/push_vapid_private_key');
    const opened = (await render('0199F1C2-7A4B-7C3D-8E9F-A0B1C2D3E4F5')) as ReactElement;
    expect(isValidElement(opened)).toBe(true);
    expect(opened.props).toEqual({ publicKey: VAPID, opened: true });
    const plain = (await render('javascript:alert(1)')) as ReactElement;
    expect(plain.props).toEqual({ publicKey: VAPID, opened: false });
  });

  it('reports push as unconfigured without a usable key', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PUSH_VAPID_PUBLIC_KEY', 'garbage');
    const page = (await render()) as ReactElement;
    expect(page.props).toEqual({ publicKey: undefined, opened: false });
  });
});
