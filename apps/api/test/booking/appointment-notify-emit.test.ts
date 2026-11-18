import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../src/modules/booking/', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /(?<!\.test)\.ts$/.test(path) ? [path] : [];
  });
}
// No exceptions: all pending/confirmed outbox producers must also enqueue the durable job.
const exceptions: string[] = [];
it('every pending/confirmed outbox producer also calls enqueueAppointmentNotify', () => {
  const producers = sources(root).filter((path) => {
    const text = readFileSync(path, 'utf8');
    return (
      /INSERT INTO outbox_events/.test(text) &&
      /'appointment\.pending'|'appointment\.'\s*\+|'appointment\.confirmed'/.test(text)
    );
  });
  expect(producers.length).toBeGreaterThan(0);
  for (const path of producers) {
    if (exceptions.includes(path.slice(root.length))) continue;
    expect(readFileSync(path, 'utf8'), path).toMatch(/await enqueueAppointmentNotify\(/);
  }
});
