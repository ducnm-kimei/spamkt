import { describe, expect, it } from 'vitest';
import {
  PORTAL_CODE_ANCHOR,
  PORTAL_CODE_MASK,
  redactPortalCodes,
  renderPortalCodeMessage,
} from './portal-code-message.ts';

const TPL = renderPortalCodeMessage('123456');
const MASKED = TPL.replace('123456', '******');

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

describe('renderPortalCodeMessage', () => {
  it('renders the fixed template', () => {
    expect(TPL).toBe(
      'Mã xác minh tài khoản khách hàng của bạn là 123456. Mã hết hạn sau 5 phút. Không chia sẻ mã này với bất kỳ ai.',
    );
    expect(TPL.startsWith(PORTAL_CODE_ANCHOR)).toBe(true);
    expect(PORTAL_CODE_MASK).toBe('******');
  });

  it.each(['12345', '1234567', '12345a', '123456\n', ''])(
    'rejects %j without echoing it',
    (bad) => {
      let thrown: unknown;
      try {
        renderPortalCodeMessage(bad);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TypeError);
      const message = (thrown as TypeError).message;
      expect(message).toBe('invalid portal code');
      if (bad !== '') expect(message).not.toContain(bad);
    },
  );
});

describe('redactPortalCodes: strings', () => {
  it.each([
    ['template', TPL, MASKED],
    ['NFD template', TPL.normalize('NFD'), MASKED.normalize('NFD')],
    ['quoted template', `Re: ${TPL}`, `Re: ${MASKED}`],
    ['trailing newline', `${TPL}\n`, `${MASKED}\n`],
  ])('masks the digits of the %s', (_name, input, expected) => {
    expect(redactPortalCodes(input)).toBe(expected);
  });

  it('leaves runs that are not exactly 6 digits, and masks every 6-digit run', () => {
    for (const run of ['7123456789012345678', '1234567', '12345']) {
      const text = `${PORTAL_CODE_ANCHOR} ${run}`;
      expect(redactPortalCodes(text)).toBe(text);
    }
    expect(redactPortalCodes(`${PORTAL_CODE_ANCHOR} a123456b`)).toBe(
      `${PORTAL_CODE_ANCHOR} a******b`,
    );
    expect(redactPortalCodes(`${PORTAL_CODE_ANCHOR} 123456 654321`)).toBe(
      `${PORTAL_CODE_ANCHOR} ****** ******`,
    );
  });

  it('never masks a number or a text without the anchor', () => {
    expect(redactPortalCodes(123456)).toBe(123456);
    expect(redactPortalCodes({ n: 123456 })).toEqual({ n: 123456 });
    expect(redactPortalCodes('Mã của tôi là 123456')).toBe('Mã của tôi là 123456');
  });
});

describe('redactPortalCodes: structures', () => {
  it('masks nested content and quote, keeps ids, builds a new structure', () => {
    const input = {
      data: { msgId: '7123456789012345678', content: TPL, quote: { msg: TPL } },
    };
    const out = redactPortalCodes(input);
    expect(out).toEqual({
      data: { msgId: '7123456789012345678', content: MASKED, quote: { msg: MASKED } },
    });
    expect(out).not.toBe(input);
    expect(input.data.content).toBe(TPL);
  });

  it('walks arrays and deep-frozen input without touching it', () => {
    const input = deepFreeze([{ t: TPL }, [TPL]]);
    expect(redactPortalCodes(input)).toEqual([{ t: MASKED }, [MASKED]]);
    expect(input[0]).toEqual({ t: TPL });
  });

  it('survives a cycle', () => {
    const a: Record<string, unknown> = { text: TPL };
    a.self = a;
    const out = redactPortalCodes(a);
    expect(out.text).toBe(MASKED);
    expect(out.self).toBe(out);
  });

  it('cuts at depth 32', () => {
    let deep: unknown = { text: TPL };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    expect(JSON.stringify(redactPortalCodes(deep))).toContain('"[too deep]"');
    expect(JSON.stringify(redactPortalCodes(deep))).not.toContain('123456');
  });

  it('keeps an own __proto__ key as data and keeps other objects by reference', () => {
    const out = redactPortalCodes(JSON.parse('{"__proto__":{"a":"x"}}') as Record<string, unknown>);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect((out as { a?: unknown }).a).toBeUndefined();
    const date = new Date(0);
    expect(redactPortalCodes({ date }).date).toBe(date);
  });
});
