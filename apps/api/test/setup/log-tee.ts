// S3-20g, decision D4 (CLAUDE.md invariant 7: no full phone, no skin/health data in a log): setup
// file of the @spamkt/api projects (apps/api/vitest.config.ts, extended by the root config for
// @spamkt/api and @spamkt/api:serial). vi.mock here applies to every module of the test file, so
// production code that imports @spamkt/logger (resolved to its source by the @spamkt/source
// condition) gets the wrapped createLogger too. log-scan.test.ts proves it on a production factory
// (createIngestLogger): risk R-3. Not covered: child processes the suites spawn (ingest-process,
// gateway children), which load @spamkt/logger outside Vitest.
//
// TEST_LOG_DIR is read when a logger is created, not when this file loads. Unset: createLogger is
// the original, called with the same arguments (a no-op). Set: the logger runs at debug (trace when
// asked for trace) and every line is appended to
// TEST_LOG_DIR/<pid>-<sha1(test file)[0..12]>.ndjson;
// the destination the caller gave still gets only the lines of the level it asked for, so what a
// test sees is unchanged. Without a destination the lines are written synchronously to fd 1, as
// the default stream does (not through process.stdout.write, which tests spy on): that buffered
// stream of @spamkt/logger is module-private, and pino / sonic-boom may only be imported in
// packages/logger, so flushLogs() on such a logger has nothing left to flush. make test then runs
// test/support/log-scan.mjs over the directory.
import type * as Logger from '@spamkt/logger';
import { vi } from 'vitest';

vi.mock('@spamkt/logger', async (importOriginal) => {
  // Everything inside the factory: vi.mock is hoisted above this file's imports and constants.
  const m = await importOriginal<typeof Logger>();
  const { appendFileSync, mkdirSync, writeSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { join } = await import('node:path');
  const { expect } = await import('vitest');

  const LEVELS: Readonly<Record<string, number>> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60,
    silent: Infinity,
  };
  const DEBUG = 20;
  const made = new Set<string>();
  const teeFile = (dir: string) => {
    let testPath: string | undefined;
    try {
      testPath = expect.getState().testPath;
    } catch {
      // outside a test file's run
    }
    if (!made.has(dir)) {
      mkdirSync(dir, { recursive: true });
      made.add(dir);
    }
    const hash = createHash('sha1')
      .update(testPath ?? 'unknown')
      .digest('hex')
      .slice(0, 12);
    return join(dir, `${process.pid}-${hash}.ndjson`);
  };
  /** A level's number; an inherited name (`constructor`, `__proto__`) is no level. */
  const levelValue = (label: unknown) =>
    typeof label === 'string' && Object.hasOwn(LEVELS, label) ? LEVELS[label] : undefined;
  /** The numeric level of one pino line (`formatters.level` writes the label), if readable. */
  const levelOf = (line: string) => {
    try {
      return levelValue((JSON.parse(line) as { level?: unknown }).level);
    } catch {
      return undefined;
    }
  };

  type Create = (
    level: Logger.LogLevel,
    destination?: Logger.DestinationStream,
    serviceOrSpec?: unknown,
  ) => unknown;
  const original = m.createLogger as unknown as Create;
  /** fd 1, unbuffered; a full pipe (EAGAIN) drops the line, as the logger drops a broken write. */
  const stdout: Logger.DestinationStream = {
    write: (line: string) => {
      try {
        writeSync(1, line);
      } catch {
        // the line is still in the tee file
      }
    },
  };
  const wrapped: Create = (level, destination, serviceOrSpec) => {
    const dir = process.env.TEST_LOG_DIR;
    const wanted = levelValue(level);
    // An unknown level is left to the original (which refuses it).
    if (!dir || wanted === undefined) return original(level, destination, serviceOrSpec);
    const target: Logger.DestinationStream = destination ?? stdout;
    const write = (line: string) => {
      appendFileSync(teeFile(dir), line);
      const got = levelOf(line);
      // An unreadable line passes unless the caller asked for silent (which writes nothing).
      if (got === undefined ? wanted !== Infinity : got >= wanted) target.write(line);
    };
    // Every other member (flushSync, _writing, once...) is the destination's own, for flushLogs.
    const tee = new Proxy(target, {
      get(t, prop) {
        if (prop === 'write') return write;
        const value: unknown = Reflect.get(t, prop, t);
        return typeof value === 'function' ? (value as () => unknown).bind(t) : value;
      },
    });
    return original(wanted < DEBUG ? level : 'debug', tee, serviceOrSpec);
  };
  return { ...m, createLogger: wrapped as unknown as typeof m.createLogger };
});
