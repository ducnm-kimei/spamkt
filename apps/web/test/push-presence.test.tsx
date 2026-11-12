// @vitest-environment jsdom
// S3-19b (US-PUSH-03; brainstorm 3.2; invariants 2, 7): what the web reports as "open conversation".
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { presenceValue, useDocumentVisibility, usePushPresence } from '../lib/push/presence';

const ID = '0192f3a4-7b1c-7d2e-8f3a-123456789abc';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('presenceValue', () => {
  it.each([
    ['upper-case UUID, visible', ID.toUpperCase(), 'visible', ID],
    ['lower-case UUID, visible', ID, 'visible', ID],
    ['hidden tab', ID, 'hidden', null],
    ['no conversation', null, 'visible', null],
    ['not a UUID', 'abc', 'visible', null],
    ['UUID missing a character', ID.slice(1), 'visible', null],
  ] as const)('%s', (_name, conversationId, visibility, expected) => {
    expect(presenceValue(conversationId, visibility)).toBe(expected);
  });
});

function setVisibility(value: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(value);
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useDocumentVisibility / usePushPresence', () => {
  it('follows visibilitychange', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { result } = renderHook(() => useDocumentVisibility());
    expect(result.current).toBe('visible');
    act(() => setVisibility('hidden'));
    expect(result.current).toBe('hidden');
  });

  it('is hidden on the server snapshot', async () => {
    const { renderToString } = await import('react-dom/server');
    function Probe() {
      return <p>{useDocumentVisibility()}</p>;
    }
    expect(renderToString(<Probe />)).toContain('hidden');
  });

  it('switches between the id and null with visibility', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const seen: (string | null)[] = [];
    // usePushPresence has no provider here: it must not throw; the value is checked via the pure part.
    const { result } = renderHook(() => {
      usePushPresence(ID);
      const visibility = useDocumentVisibility();
      const value = presenceValue(ID, visibility);
      seen.push(value);
      return value;
    });
    expect(result.current).toBe(ID);
    act(() => setVisibility('hidden'));
    expect(result.current).toBeNull();
    act(() => setVisibility('visible'));
    expect(result.current).toBe(ID);
  });
});
