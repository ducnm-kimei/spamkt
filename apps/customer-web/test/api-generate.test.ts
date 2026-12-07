import { describe, expect, it } from 'vitest';
import { portalOnly } from '../lib/api/generate.mjs';

describe('portalOnly', () => {
  it('keeps only the portal root and descendants while preserving the rest of the spec', () => {
    const portal = { get: { summary: 'Portal' } };
    const home = { get: { summary: 'Home' } };
    const spec = {
      openapi: '3.0.0',
      info: { title: 'API', version: '1' },
      components: { schemas: {} },
      paths: {
        '/portal': portal,
        '/portal/public/home': home,
        '/customers': {},
        '/auth/login': {},
        '/portalx': {},
      },
    };
    expect(portalOnly(spec)).toEqual({
      ...spec,
      paths: { '/portal': portal, '/portal/public/home': home },
    });
  });

  it('returns empty paths when the spec has none', () => {
    const spec = { openapi: '3.0.0', info: { title: 'API', version: '1' } };
    expect(portalOnly(spec)).toEqual({ ...spec, paths: {} });
  });

  it('does not mutate the input spec or its paths', () => {
    const paths = Object.freeze({ '/portal': {}, '/customers': {} });
    const spec = Object.freeze({
      openapi: '3.0.0',
      info: { title: 'API', version: '1' },
      paths,
    });
    const result = portalOnly(spec);
    expect(result).not.toBe(spec);
    expect(result.paths).not.toBe(paths);
    expect(spec.paths).toEqual({ '/portal': {}, '/customers': {} });
  });
});
