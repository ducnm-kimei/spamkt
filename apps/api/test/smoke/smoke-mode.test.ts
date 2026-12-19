import { describe, expect, it } from 'vitest';
import { isSmokeMode, setupFailureExitCode } from './smoke-mode.js';

describe('smoke setup modes', () => {
  it.each([
    ['', true],
    ['e2e-setup', true],
    ['e2e-setup-s3', true],
    ['e2e-setup-s4', true],
    ['e2e-setup-s5', true],
    ['e2e-setup-s5b', true],
    ['e2e-setup-s6', true],
    ['e2e-setup-s7', true],
    ['e2e-advance-s7', true],
    ['e2e-verify-s7', true],
    ['e2e-setup-s8', true],
    ['e2e-setup-s12', true],
    ['e2e-setup-s24', true],
    ['e2e-run-s24', true],
    ['e2e-verify-s24', true],
    ['e2e-setup-s25', true],
    ['e2e-run-s25', true],
    ['e2e-setup-s13', false],
    ['unknown', false],
  ] as const)('accepts mode %j: %s', (mode, expected) => {
    expect(isSmokeMode(mode)).toBe(expected);
  });

  it.each([
    ['e2e-setup-s3', 20],
    ['e2e-setup-s4', 30],
    ['e2e-setup-s5', 40],
    ['e2e-setup-s5b', 50],
    ['e2e-setup-s6', 60],
    ['e2e-setup-s7', 70],
    ['e2e-advance-s7', 79],
    ['e2e-verify-s7', 80],
    ['e2e-setup-s8', 90],
    ['e2e-setup-s12', 110],
    ['e2e-setup-s24', 140],
    ['e2e-run-s24', 141],
    ['e2e-verify-s24', 142],
    ['e2e-setup-s25', 150],
    ['e2e-run-s25', 151],
  ] as const)('maps %s setup failures to exit %i', (mode, exitCode) => {
    expect(setupFailureExitCode(mode)).toBe(exitCode);
  });

  it('does not assign a setup exit code to other modes', () => {
    expect(setupFailureExitCode('')).toBeUndefined();
    expect(setupFailureExitCode('e2e-setup')).toBeUndefined();
    expect(setupFailureExitCode('unknown')).toBeUndefined();
  });
});
