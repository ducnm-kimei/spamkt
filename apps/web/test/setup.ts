// Runs before every web test file (apps/web/vitest.config.ts `setupFiles`).
// Testing Library's findBy*/waitFor give up after 1000 ms by default. A screen with a table, dialogs
// and a dozen user-event keystrokes takes longer than that when the machine is busy (local CI beside
// other stacks, issue 202), and the test then fails on a slow render rather than on a wrong one. 5 s keeps
// a real bug visible (it still fails, just later) and well inside the 30 s test timeout.
import { configure } from '@testing-library/dom';

configure({ asyncUtilTimeout: 5000 });
