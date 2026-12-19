export const S3_SETUP_EXIT = 20;
export const S4_SETUP_EXIT = 30;
export const S5_SETUP_EXIT = 40;
export const S5B_SETUP_EXIT = 50;
export const S6_SETUP_EXIT = 60;
export const S7_SETUP_EXIT = 70;
export const S7_ADVANCE_EXIT = 79;
export const S7_VERIFY_EXIT = 80;
export const S8_SETUP_EXIT = 90;
export const S12_SETUP_EXIT = 110;
export const S24_SETUP_EXIT = 140;
export const S24_RUN_EXIT = 141;
export const S24_VERIFY_EXIT = 142;
export const S25_SETUP_EXIT = 150;
export const S25_RUN_EXIT = 151;

const SETUP_FAILURE_EXIT_CODES = {
  'e2e-setup-s3': S3_SETUP_EXIT,
  'e2e-setup-s4': S4_SETUP_EXIT,
  'e2e-setup-s5': S5_SETUP_EXIT,
  'e2e-setup-s5b': S5B_SETUP_EXIT,
  'e2e-setup-s6': S6_SETUP_EXIT,
  'e2e-setup-s7': S7_SETUP_EXIT,
  'e2e-advance-s7': S7_ADVANCE_EXIT,
  'e2e-verify-s7': S7_VERIFY_EXIT,
  'e2e-setup-s8': S8_SETUP_EXIT,
  'e2e-setup-s12': S12_SETUP_EXIT,
  'e2e-setup-s24': S24_SETUP_EXIT,
  'e2e-run-s24': S24_RUN_EXIT,
  'e2e-verify-s24': S24_VERIFY_EXIT,
  'e2e-setup-s25': S25_SETUP_EXIT,
  'e2e-run-s25': S25_RUN_EXIT,
} as const;

export type SmokeMode = '' | 'e2e-setup' | keyof typeof SETUP_FAILURE_EXIT_CODES;

export function isSmokeMode(mode: string): mode is SmokeMode {
  return mode === '' || mode === 'e2e-setup' || Object.hasOwn(SETUP_FAILURE_EXIT_CODES, mode);
}

export function setupFailureExitCode(mode: string): number | undefined {
  return Object.hasOwn(SETUP_FAILURE_EXIT_CODES, mode)
    ? SETUP_FAILURE_EXIT_CODES[mode as keyof typeof SETUP_FAILURE_EXIT_CODES]
    : undefined;
}
